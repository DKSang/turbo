"""Unit tests for Ticket 05: Layer 2 code stack adapters, profiles, and pyproject.toml."""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import tempfile
import tomllib
import types
import unittest
from dataclasses import dataclass
from pathlib import Path
from unittest.mock import patch

from harness.core.config import load_config, load_structured_file
from harness.core.layer2_static.adapters import polyglot_adapters, python_adapter
from harness.core.layer2_static.adapters.dead_code import DeadCodeVultureCheck
from harness.core.layer2_static.adapters.base import (
    SubprocessOutcome,
    ToolAdapter,
    cap_findings,
    ensure_flag,
    parse_json_output,
    resolve_binary,
    resolve_configured_command,
    split_command,
)
from harness.core.runner import discover_checks
from harness.core.schema import CheckContext, CheckResult, Finding, HarnessConfig, ProjectConfig, render_text

REPO_ROOT = Path(__file__).resolve().parents[3]  # engine root (this repo)
TARGET_REPO = REPO_ROOT / "tests" / "fixtures" / "target_repo"  # stand-in target repo owning harness.yaml


def _make_ctx(
    root: Path,
    *,
    layer2_static: dict[str, object] | None = None,
    mode: str = "fast",
    strict: bool = False,
    changed_only: bool = False,
    target_files: tuple[str, ...] = (),
    diff_files: tuple[str, ...] | None = None,
) -> CheckContext:
    cfg = HarnessConfig(
        schema_version=1,
        project=ProjectConfig(name="test-repo"),
        layer2_static=dict(layer2_static or {}),
    )
    return CheckContext(
        repo_root=root,
        config=cfg,
        mode="full" if mode == "full" else "fast",
        scope="code",
        strict=strict,
        changed_only=changed_only,
        target_files=target_files,
        diff_files=diff_files,
    )


class TestBaseToolAdapter(unittest.TestCase):
    def test_binary_resolution_priority_venv_scripts_bin_path_module(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            scripts_dir = root / ".venv" / "Scripts"
            bin_dir = root / ".venv" / "bin"
            scripts_dir.mkdir(parents=True)
            bin_dir.mkdir(parents=True)

            exe_suffix = ".exe" if os.name == "nt" else ""
            scripts_bin = scripts_dir / f"mytool{exe_suffix}"
            bin_bin = bin_dir / f"mytool{exe_suffix}"
            scripts_bin.write_text("", encoding="utf-8")
            bin_bin.write_text("", encoding="utf-8")

            hit_scripts = resolve_binary(root, "mytool")
            self.assertIsNotNone(hit_scripts)
            assert hit_scripts is not None
            self.assertEqual(hit_scripts.source, ".venv/Scripts")
            self.assertEqual(Path(hit_scripts.argv[0]), scripts_bin)

            scripts_bin.unlink()
            hit_bin = resolve_binary(root, "mytool")
            self.assertIsNotNone(hit_bin)
            assert hit_bin is not None
            self.assertEqual(hit_bin.source, ".venv/bin")
            self.assertEqual(Path(hit_bin.argv[0]), bin_bin)

            bin_bin.unlink()
            with patch("shutil.which", return_value="/usr/local/bin/mytool"):
                hit_path = resolve_binary(root, "mytool")
            self.assertIsNotNone(hit_path)
            assert hit_path is not None
            self.assertEqual(hit_path.source, "path")
            self.assertEqual(hit_path.argv, ("/usr/local/bin/mytool",))

            with (
                patch("shutil.which", return_value=None),
                patch("importlib.util.find_spec", return_value=object()),
            ):
                hit_mod = resolve_binary(root, "mytool", python_module="mytool")
            self.assertIsNotNone(hit_mod)
            assert hit_mod is not None
            self.assertEqual(hit_mod.source, "python-m")
            self.assertEqual(hit_mod.argv, (sys.executable, "-m", "mytool"))

    def test_resolve_configured_python_dash_m_detects_missing_module(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            with (
                patch("shutil.which", return_value=None),
                patch("importlib.util.find_spec", return_value=None),
            ):
                cmd, args = resolve_configured_command(
                    root,
                    "python -m ruff check src tests",
                    default_binary="ruff",
                    python_module="ruff",
                )
            self.assertIsNone(cmd)
            self.assertEqual(args, ("check", "src", "tests"))

    def test_missing_tool_non_strict_warn_vs_strict_error_and_timeout(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            adapter = ToolAdapter(
                rule_id="L2.PY.RUFF",
                tool_name="ruff",
                binary="ruff",
                python_module="ruff",
                install_hint="Install ruff: python -m pip install ruff",
                invariant="Python code must pass ruff.",
            )
            with (
                patch("shutil.which", return_value=None),
                patch("importlib.util.find_spec", return_value=None),
            ):
                ctx_warn = _make_ctx(root, strict=False)
                warn_findings = adapter.run_and_parse(
                    ctx_warn,
                    parser=lambda _out, _c: [],
                )
                self.assertEqual(len(warn_findings), 1)
                self.assertEqual(warn_findings[0].severity, "warn")
                self.assertIn("python -m pip install ruff", warn_findings[0].fix_hint)

                ctx_strict = _make_ctx(root, strict=True)
                err_findings = adapter.run_and_parse(
                    ctx_strict,
                    parser=lambda _out, _c: [],
                )
                self.assertEqual(len(err_findings), 1)
                self.assertEqual(err_findings[0].severity, "error")

            with (
                patch("shutil.which", return_value="/usr/bin/ruff"),
                patch(
                    "subprocess.run",
                    side_effect=subprocess.TimeoutExpired(cmd=["ruff"], timeout=5),
                ),
            ):
                timeout_findings = adapter.run_and_parse(
                    _make_ctx(root),
                    parser=lambda _out, _c: [],
                    timeout=5.0,
                )
                self.assertEqual(len(timeout_findings), 1)
                self.assertEqual(timeout_findings[0].severity, "error")
                self.assertIn("timed out", timeout_findings[0].message)

    def test_cap_findings_limits_per_rule_and_appends_summary(self) -> None:
        raw = [
            Finding(
                rule_id="L2.PY.RUFF.F401",
                layer="L2_STATIC",
                scope="code",
                severity="warn",
                path=f"src/mod_{i}.py",
                line=i + 1,
                message=f"Unused import {i}",
                fix_hint="Remove unused import",
            )
            for i in range(8)
        ]
        capped = cap_findings(raw, max_per_rule=5)
        self.assertEqual(len(capped), 6)
        self.assertEqual(sum(1 for f in capped if f.severity == "warn"), 5)
        self.assertEqual(capped[-1].severity, "info")
        self.assertIn("3 more finding(s)", capped[-1].message)
        self.assertNotIn("--format json for the complete list", capped[-1].fix_hint)
        self.assertIn("--max-per-rule", capped[-1].fix_hint)

    def test_cap_findings_prioritizes_errors_before_warnings(self) -> None:
        mixed = [
            Finding(
                rule_id="L2.TEST.MIXED",
                layer="L2_STATIC",
                scope="code",
                severity="warn",
                path=f"src/w{i}.py",
                line=i + 1,
                message=f"warn {i}",
                fix_hint="fix warn",
            )
            for i in range(5)
        ] + [
            Finding(
                rule_id="L2.TEST.MIXED",
                layer="L2_STATIC",
                scope="code",
                severity="error",
                path="src/err.py",
                line=99,
                message="real error",
                fix_hint="fix error",
            )
        ]
        capped = cap_findings(mixed, max_per_rule=5)
        self.assertEqual(len(capped), 6)
        self.assertEqual(capped[0].severity, "error")
        self.assertEqual(capped[0].path, "src/err.py")
        self.assertEqual(sum(1 for f in capped if f.severity == "warn"), 4)
        self.assertEqual(capped[-1].severity, "info")

    def test_split_command_and_resolve_windows_paths_py_launcher_and_custom_wrapper(self) -> None:
        if os.name == "nt":
            self.assertEqual(
                split_command(r".venv\Scripts\ruff.exe check src\pkg"),
                [r".venv\Scripts\ruff.exe", "check", r"src\pkg"],
            )
            self.assertEqual(
                split_command(r'"C:\Program Files\Python312\python.exe" -m ruff check "src\my dir\a.py"'),
                [r"C:\Program Files\Python312\python.exe", "-m", "ruff", "check", r"src\my dir\a.py"],
            )

        with self.assertRaises(ValueError):
            split_command('ruff check "unclosed')

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            if os.name == "nt":
                venv_ruff = root / ".venv" / "Scripts" / "ruff.exe"
                venv_ruff.parent.mkdir(parents=True)
                venv_ruff.write_text("", encoding="utf-8")
                cmd_rel, args_rel = resolve_configured_command(
                    root,
                    r".venv\Scripts\ruff.exe check src",
                    default_binary="ruff",
                    python_module="ruff",
                )
                self.assertIsNotNone(cmd_rel)
                assert cmd_rel is not None
                self.assertEqual(cmd_rel.source, "explicit")
                self.assertEqual(args_rel, ("check", "src"))
                venv_ruff.unlink()

            with (
                patch("shutil.which", side_effect=lambda b: r"C:\Windows\py.exe" if b == "py" else None),
                patch("importlib.util.find_spec", return_value=None),
            ):
                cmd_py, args_py = resolve_configured_command(
                    root,
                    "py -m ruff check src",
                    default_binary="ruff",
                    python_module="ruff",
                )
            self.assertIsNone(cmd_py)
            self.assertEqual(args_py, ("check", "src"))

            with (
                patch("shutil.which", return_value=None),
                patch("importlib.util.find_spec", return_value=object()),
            ):
                cmd_custom, args_custom = resolve_configured_command(
                    root,
                    "my-custom-lint-wrapper --custom-flag",
                    default_binary="ruff",
                    python_module="ruff",
                )
            self.assertIsNone(cmd_custom)
            self.assertEqual(args_custom, ("--custom-flag",))

            adapter = ToolAdapter(
                rule_id="L2.PY.RUFF",
                tool_name="ruff",
                binary="ruff",
                python_module="ruff",
                install_hint="Install ruff",
                invariant="Valid command syntax",
            )
            bad_quote_findings = adapter.run_and_parse(
                _make_ctx(root),
                configured_cmd='ruff check "unclosed',
                parser=lambda _out, _c: [],
            )
            self.assertEqual(len(bad_quote_findings), 1)
            self.assertEqual(bad_quote_findings[0].rule_id, "L2.PY.RUFF.CONFIG")
            self.assertEqual(bad_quote_findings[0].severity, "error")

    def test_parse_json_output_and_fail_closed_and_utf8_child_env(self) -> None:
        self.assertEqual(
            parse_json_output('[{"code": "F401"}]\nFound 1 error.\n'),
            [{"code": "F401"}],
        )
        self.assertEqual(
            parse_json_output('[INFO] running eslint\n[{"filePath": "a.ts", "messages": []}]'),
            [{"filePath": "a.ts", "messages": []}],
        )
        self.assertEqual(
            parse_json_output('Using config foo\n[{"code": "F401"}]'),
            [{"code": "F401"}],
        )
        self.assertEqual(ensure_flag(["--format", "json"], "--format", "json"), ["--format", "json"])

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ctx = _make_ctx(root, strict=False)
            adapter = ToolAdapter(
                rule_id="L2.TEST.TOOL",
                tool_name="demo",
                binary="demo",
                install_hint="install demo",
                invariant="demo must succeed",
            )
            with (
                patch("shutil.which", return_value="/usr/bin/demo"),
                patch(
                    "subprocess.run",
                    return_value=subprocess.CompletedProcess(["demo"], 2, stdout="", stderr="invalid config"),
                ),
            ):
                crash_findings = adapter.run_and_parse(ctx, parser=lambda _out, _c: [])
            self.assertEqual(len(crash_findings), 1)
            self.assertEqual(crash_findings[0].rule_id, "L2.TEST.TOOL.EXEC")
            self.assertEqual(crash_findings[0].severity, "error")
            self.assertIn("invalid config", crash_findings[0].message)

            clean_env = {k: v for k, v in os.environ.items() if k not in ("PYTHONUTF8", "PYTHONIOENCODING")}
            with patch.dict(os.environ, clean_env, clear=True):
                outcome = adapter.execute(
                    ctx,
                    [sys.executable, "-c", "print('PS設定データ 商圏客数データ（タイプ）')"],
                )
            self.assertEqual(outcome.returncode, 0)
            self.assertIn("PS設定データ", outcome.stdout)
            self.assertIn("商圏客数データ（タイプ）", outcome.stdout)


class TestPythonAdapters(unittest.TestCase):
    def test_dormant_when_python_section_absent_or_disabled(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ctx_empty = _make_ctx(root, layer2_static={})
            ctx_disabled = _make_ctx(root, layer2_static={"python": {"enabled": False}})
            for plugin in python_adapter.CHECKS:
                self.assertEqual(plugin.run(ctx_empty), [])
                self.assertEqual(plugin.run(ctx_disabled), [])

    def test_ruff_json_parsing_and_4part_cap_and_changed_only(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "src").mkdir()
            target = root / "src" / "a.py"
            target.write_text("import pdb\n", encoding="utf-8")

            ruff_payload = [
                {
                    "code": "TID251",
                    "message": (
                        "[L2.PY.TID251] Interactive debugger 'pdb' must not be committed.\n"
                        "Invariant: Stay non-interactive.\n"
                        "Fix: Remove pdb and use pytest.\n"
                        "Policy: Do NOT silence."
                    ),
                    "filename": str(target),
                    "location": {"row": 1, "column": 8},
                    "fix": None,
                },
                *[
                    {
                        "code": "F401",
                        "message": f"unused_{i} imported but unused",
                        "filename": str(target),
                        "location": {"row": i + 2, "column": 1},
                        "fix": {"message": f"Remove unused_{i}"},
                    }
                    for i in range(7)
                ],
            ]

            recorded_cmd: list[str] = []

            def _fake_run(cmd: list[str], **_kwargs: object) -> subprocess.CompletedProcess[str]:
                recorded_cmd[:] = cmd
                return subprocess.CompletedProcess(
                    args=cmd,
                    returncode=1,
                    stdout=json.dumps(ruff_payload),
                    stderr="",
                )

            ctx = _make_ctx(
                root,
                layer2_static={"python": {"enabled": True, "paths": ["src"]}},
                changed_only=True,
                target_files=("src/a.py", "docs/notes.md"),
                strict=True,
            )
            with (
                patch("shutil.which", return_value="/usr/bin/ruff"),
                patch("subprocess.run", side_effect=_fake_run),
            ):
                findings = python_adapter.PythonRuffCheck().run(ctx)

            self.assertIn("--output-format", recorded_cmd)
            self.assertIn("json", recorded_cmd)
            self.assertIn("src/a.py", recorded_cmd)
            self.assertNotIn("docs/notes.md", recorded_cmd)

            tid = [f for f in findings if f.rule_id == "L2.PY.RUFF.TID251"]
            self.assertEqual(len(tid), 1)
            self.assertEqual(tid[0].severity, "error")
            self.assertIn("Remove pdb", tid[0].fix_hint)

            f401 = [f for f in findings if f.rule_id == "L2.PY.RUFF.F401"]
            self.assertEqual(len(f401), 7)
            self.assertTrue(all(f.severity == "error" for f in f401))

            check_result = CheckResult.from_findings(
                findings=findings,
                checks_run=["l2.python.ruff"],
                checks_skipped=[],
                risk_tier=2,
                mode="fast",
                scope="code",
                duration_ms=1.0,
                strict=True,
            )
            self.assertEqual(len(check_result.to_dict()["findings"]), 8)
            rendered = render_text(check_result, max_per_rule=5)
            self.assertIn("...and 2 more finding(s) for [L2.PY.RUFF.F401]", rendered)

    def test_tool_adapter_and_vulture_stay_uncapped_in_check_result_json(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            dead_lines = [f"def dead_{i}() -> int:\n    return {i}\n" for i in range(7)]
            (root / "dead_mod.py").write_text("\n".join(dead_lines), encoding="utf-8")

            vulture_ctx = _make_ctx(
                root,
                layer2_static={"dead_code": {"vulture": {"enabled": True}}},
            )
            vulture_findings = DeadCodeVultureCheck().run(vulture_ctx)
            self.assertEqual(len(vulture_findings), 7)
            self.assertTrue(all(f.rule_id == "L2.PY.VULTURE.UNUSED_FUNCTION" for f in vulture_findings))
            self.assertTrue(all(f.severity == "error" for f in vulture_findings))

            vulture_result = CheckResult.from_findings(
                findings=vulture_findings,
                checks_run=["l2.dead_code.vulture"],
                checks_skipped=[],
                risk_tier=2,
                mode="fast",
                scope="code",
                duration_ms=1.0,
            )
            vulture_payload = vulture_result.to_dict()
            self.assertEqual(vulture_payload["summary"]["errors"], 7)
            self.assertEqual(vulture_payload["summary"]["info"], 0)
            self.assertEqual(len(vulture_payload["findings"]), 7)
            self.assertIn("...and 2 more finding(s) for [L2.PY.VULTURE.UNUSED_FUNCTION]", render_text(vulture_result))

            adapter = ToolAdapter(
                rule_id="L2.TEST.TOOL",
                tool_name="demo",
                binary="demo",
                install_hint="install demo",
                invariant="demo must succeed",
            )
            synthetic = [
                Finding(
                    rule_id="L2.TEST.RULE",
                    layer="L2_STATIC",
                    scope="code",
                    severity="error",
                    path=f"src/m{i}.py",
                    line=i + 1,
                    message=f"err {i}",
                    fix_hint="fix err",
                )
                for i in range(7)
            ]
            with (
                patch("shutil.which", return_value="/usr/bin/demo"),
                patch(
                    "subprocess.run",
                    return_value=subprocess.CompletedProcess(["demo"], 1, stdout="err", stderr=""),
                ),
            ):
                adapter_findings = adapter.run_and_parse(vulture_ctx, parser=lambda _out, _c: synthetic)
            self.assertEqual(len(adapter_findings), 7)
            adapter_payload = CheckResult.from_findings(
                findings=adapter_findings,
                checks_run=["demo"],
                checks_skipped=[],
                risk_tier=2,
                mode="fast",
                scope="code",
                duration_ms=1.0,
            ).to_dict()
            self.assertEqual(adapter_payload["summary"]["errors"], 7)
            self.assertEqual(len(adapter_payload["findings"]), 7)

    def test_tach_issue_877_remediation_mapping(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "tach.toml").write_text("", encoding="utf-8")
            tach_stderr = (
                "src/fabric_analyzer/cleanup/ops.py:12\n"
                "Cannot use 'build_graph'. Module 'cleanup' cannot depend on 'dependency'\n"
            )
            ctx = _make_ctx(
                root,
                layer2_static={
                    "python": {
                        "enabled": True,
                        "tach_remediations": {
                            "cleanup->dependency": "Move graph helper to tmdl instead of importing dependency."
                        },
                    }
                },
                strict=True,
            )
            proc = subprocess.CompletedProcess(args=["tach"], returncode=1, stdout="", stderr=tach_stderr)
            with (
                patch("shutil.which", return_value="/usr/bin/tach"),
                patch("subprocess.run", return_value=proc),
            ):
                findings = python_adapter.PythonTachCheck().run(ctx)

            self.assertEqual(len(findings), 1)
            self.assertEqual(findings[0].rule_id, "L2.PY.TACH")
            self.assertEqual(findings[0].path, "src/fabric_analyzer/cleanup/ops.py")
            self.assertEqual(findings[0].line, 12)
            self.assertIn("Move graph helper to tmdl", findings[0].fix_hint)
            rendered = findings[0].format_4part()
            self.assertIn("Invariant:", rendered)
            self.assertIn("Fix:", rendered)
            self.assertIn("Policy:", rendered)

    def test_mypy_ty_import_linter_and_pytest_gates(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / ".importlinter").write_text("[importlinter]\n", encoding="utf-8")

            ctx_full = _make_ctx(
                root,
                mode="full",
                strict=False,
                layer2_static={
                    "python": {
                        "enabled": True,
                        "mypy_cmd": "mypy src",
                        "ty_cmd": "ty check src",
                        "import_linter_cmd": "lint-imports",
                        "unit_test_cmd": "pytest -q tests/unit",
                    }
                },
            )

            mypy_out = (
                "src/app.py:42: error: Incompatible return value type  [return-value]\n"
                "src/app.py:43: warning: Deprecated call  [misc]\n"
            )
            with (
                patch("shutil.which", return_value="/usr/bin/mypy"),
                patch(
                    "subprocess.run",
                    return_value=subprocess.CompletedProcess(["mypy"], 1, stdout=mypy_out, stderr=""),
                ),
            ):
                mypy_findings = python_adapter.PythonMypyCheck().run(ctx_full)
            self.assertEqual(len(mypy_findings), 2)
            self.assertEqual(mypy_findings[0].rule_id, "L2.PY.MYPY.return-value")
            self.assertEqual(mypy_findings[0].line, 42)
            self.assertEqual(mypy_findings[0].severity, "error")
            self.assertEqual(mypy_findings[1].severity, "warn")

            ty_out = "src/app.py:10:5: error[invalid-assignment] Expected int, got str\n"
            with (
                patch("shutil.which", return_value="/usr/bin/ty"),
                patch(
                    "subprocess.run",
                    return_value=subprocess.CompletedProcess(["ty"], 1, stdout=ty_out, stderr=""),
                ),
            ):
                ty_findings = python_adapter.PythonFastTypeCheck().run(ctx_full)
            self.assertEqual(len(ty_findings), 1)
            self.assertEqual(ty_findings[0].rule_id, "L2.PY.TY.invalid-assignment")
            self.assertEqual(ty_findings[0].severity, "error")

            il_out = "Layer contract BROKEN\n  pkg.ui -> pkg.db\n"
            with (
                patch("shutil.which", return_value="/usr/bin/lint-imports"),
                patch(
                    "subprocess.run",
                    return_value=subprocess.CompletedProcess(["lint-imports"], 1, stdout=il_out, stderr=""),
                ),
            ):
                il_findings = python_adapter.PythonImportLinterCheck().run(ctx_full)
            self.assertEqual(len(il_findings), 1)
            self.assertEqual(il_findings[0].severity, "error")
            self.assertIn("pkg.ui -> pkg.db", il_findings[0].message)

            pytest_out = (
                "FAILED tests/unit/test_demo.py::test_calc - AssertionError: 1 != 2\n"
                "FAILED tests/unit/test_demo.py::test_param[hello world] - AssertionError: 2 != 3\n"
            )
            with (
                patch("shutil.which", return_value="/usr/bin/pytest"),
                patch(
                    "subprocess.run",
                    return_value=subprocess.CompletedProcess(["pytest"], 1, stdout=pytest_out, stderr=""),
                ),
            ):
                pytest_findings = python_adapter.PythonPytestGateCheck().run(ctx_full)
            self.assertEqual(len(pytest_findings), 2)
            self.assertEqual(pytest_findings[0].rule_id, "L2.PY.PYTEST")
            self.assertEqual(pytest_findings[0].severity, "error")
            self.assertEqual(pytest_findings[0].path, "tests/unit/test_demo.py")
            self.assertIn("test_param[hello world]", pytest_findings[1].message)

    def test_mypy_fast_unscoped_diff_scoped_and_full_mode(self) -> None:
        mypy_check = python_adapter.PythonMypyCheck()
        self.assertTrue(mypy_check.fast)
        self.assertEqual(mypy_check.file_scope, "repo_wide")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "src" / "pkg").mkdir(parents=True)
            (root / "scripts").mkdir(parents=True)
            (root / "tests" / "unit").mkdir(parents=True)
            (root / "src" / "pkg" / "mod.py").write_text("x: int = 1\n", encoding="utf-8")
            (root / "src" / "pkg" / "untouched.py").write_text("y: int = 2\n", encoding="utf-8")
            (root / "scripts" / "tool.py").write_text("z = 3\n", encoding="utf-8")
            (root / "tests" / "unit" / "test_mod.py").write_text("def test_ok(): pass\n", encoding="utf-8")

            py_cfg = {
                "python": {
                    "enabled": True,
                    "mypy_strict_paths": ["src/pkg"],
                    "mypy_cmd": "mypy --strict --config-file mypy.ini src/pkg",
                }
            }

            recorded: list[list[str]] = []

            def _fake_mypy(cmd: list[str], **_kwargs: object) -> subprocess.CompletedProcess[str]:
                recorded.append(cmd)
                if "src/pkg/mod.py" in cmd:
                    return subprocess.CompletedProcess(
                        cmd,
                        1,
                        stdout="src/pkg/mod.py:1: error: Incompatible types  [assignment]\n",
                        stderr="",
                    )
                return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

            with (
                patch("shutil.which", return_value="/usr/bin/mypy"),
                patch("subprocess.run", side_effect=_fake_mypy),
            ):
                unscoped_fast = mypy_check.run(_make_ctx(root, mode="fast", layer2_static=py_cfg))
                self.assertEqual(unscoped_fast, [])
                self.assertEqual(recorded, [])

                outside_strict = mypy_check.run(
                    _make_ctx(
                        root,
                        mode="fast",
                        layer2_static=py_cfg,
                        diff_files=("scripts/tool.py", "tests/unit/test_mod.py", "docs/readme.md"),
                    )
                )
                self.assertEqual(outside_strict, [])
                self.assertEqual(recorded, [])

                diff_findings = mypy_check.run(
                    _make_ctx(
                        root,
                        mode="fast",
                        layer2_static=py_cfg,
                        diff_files=("src/pkg/mod.py", "scripts/tool.py", "tests/unit/test_mod.py"),
                    )
                )
                self.assertEqual(len(diff_findings), 1)
                self.assertEqual(diff_findings[0].rule_id, "L2.PY.MYPY.assignment")
                self.assertEqual(len(recorded), 1)
                self.assertIn("--strict", recorded[0])
                self.assertIn("--config-file", recorded[0])
                self.assertIn("mypy.ini", recorded[0])
                self.assertIn("src/pkg/mod.py", recorded[0])
                self.assertNotIn("src/pkg", recorded[0])
                self.assertNotIn("src/pkg/untouched.py", recorded[0])

                recorded.clear()
                changed_only_findings = mypy_check.run(
                    _make_ctx(
                        root,
                        mode="fast",
                        changed_only=True,
                        target_files=("src/pkg/mod.py",),
                        layer2_static=py_cfg,
                    )
                )
                self.assertEqual(len(changed_only_findings), 1)
                self.assertEqual(len(recorded), 1)
                self.assertIn("src/pkg/mod.py", recorded[0])

                recorded.clear()
                full_findings = mypy_check.run(_make_ctx(root, mode="full", layer2_static=py_cfg))
                self.assertEqual(full_findings, [])
                self.assertEqual(len(recorded), 1)
                self.assertIn("src/pkg", recorded[0])
                self.assertNotIn("src/pkg/mod.py", recorded[0])

    def test_pytest_gate_fast_unscoped_diff_scoped_and_full_mode(self) -> None:
        pytest_check = python_adapter.PythonPytestGateCheck()
        self.assertTrue(pytest_check.fast)
        self.assertEqual(pytest_check.file_scope, "repo_wide")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for rel in (
                "src/pkg/subpkg/worker.py",
                "src/pkg/other/helper.py",
                "src/pkg/env.py",
                "src/top.py",
                "tests/unit/subpkg/test_worker.py",
                "tests/unit/test_other.py",
                "tests/unit/test_env.py",
                "tests/test_top.py",
                "tests/unit/extra/test_extra.py",
                "tests/misc/test_misc.py",
                "tests/e2e/test_live.py",
            ):
                target = root / rel
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text("pass\n", encoding="utf-8")

            py_cfg = {
                "python": {
                    "enabled": True,
                    "unit_test_cmd": (
                        "pytest -q -k fast -m not_slow -c pyproject.toml --maxfail 2 -o log_cli=false tests/unit"
                    ),
                    "e2e_collect_cmd": "pytest -q --collect-only tests/e2e",
                }
            }

            recorded: list[list[str]] = []

            def _fake_pytest(cmd: list[str], **_kwargs: object) -> subprocess.CompletedProcess[str]:
                recorded.append(cmd)
                if "tests/unit/test_env.py" in cmd:
                    return subprocess.CompletedProcess(
                        cmd,
                        1,
                        stdout="FAILED tests/unit/test_env.py::test_x - AssertionError\n",
                        stderr="",
                    )
                return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

            with (
                patch("shutil.which", return_value="/usr/bin/pytest"),
                patch("subprocess.run", side_effect=_fake_pytest),
            ):
                self.assertEqual(pytest_check.run(_make_ctx(root, mode="fast", layer2_static=py_cfg)), [])
                self.assertEqual(recorded, [])

                self.assertEqual(
                    pytest_check.run(
                        _make_ctx(
                            root,
                            mode="fast",
                            layer2_static=py_cfg,
                            diff_files=("docs/guide.md", "tests/e2e/test_live.py"),
                        )
                    ),
                    [],
                )
                self.assertEqual(recorded, [])

                diff_findings = pytest_check.run(
                    _make_ctx(
                        root,
                        mode="fast",
                        layer2_static=py_cfg,
                        diff_files=(
                            "src/pkg/subpkg/worker.py",
                            "src/pkg/other/helper.py",
                            "src/pkg/env.py",
                            "src/top.py",
                            "tests/unit/extra/test_extra.py",
                            "tests/misc/test_misc.py",
                            "tests/e2e/test_live.py",
                        ),
                    )
                )
                self.assertEqual(len(diff_findings), 1)
                self.assertEqual(diff_findings[0].path, "tests/unit/test_env.py")
                self.assertEqual(len(recorded), 1)
                cmd = recorded[0]
                self.assertNotIn("--collect-only", cmd)
                self.assertNotIn("tests/unit", cmd)
                self.assertNotIn("tests/e2e/test_live.py", cmd)
                for flag_tok in ("-q", "-k", "fast", "-m", "not_slow", "-c", "pyproject.toml", "--maxfail", "2", "-o", "log_cli=false"):
                    self.assertIn(flag_tok, cmd)
                expected_targets = {
                    "tests/unit/subpkg",
                    "tests/unit/test_other.py",
                    "tests/unit/test_env.py",
                    "tests/test_top.py",
                    "tests/unit/extra/test_extra.py",
                    "tests/misc/test_misc.py",
                }
                self.assertEqual(set(cmd[-len(expected_targets) :]), expected_targets)

                recorded.clear()
                changed_only_pytest = pytest_check.run(
                    _make_ctx(
                        root,
                        mode="fast",
                        changed_only=True,
                        target_files=("src/pkg/env.py",),
                        layer2_static=py_cfg,
                    )
                )
                self.assertEqual(len(changed_only_pytest), 1)
                self.assertEqual(len(recorded), 1)
                self.assertEqual(recorded[0][-1], "tests/unit/test_env.py")

                recorded.clear()
                full_findings = pytest_check.run(_make_ctx(root, mode="full", layer2_static=py_cfg))
                self.assertEqual(full_findings, [])
                self.assertEqual(len(recorded), 2)
                self.assertIn("tests/unit", recorded[0])
                self.assertIn("--collect-only", recorded[1])
                self.assertIn("tests/e2e", recorded[1])

    def test_python_default_mode_real_errors_windows_tach_ty_multiline_and_pytest_dedup(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ctx_default = _make_ctx(root, mode="full", strict=False)

            ruff_err_json = json.dumps(
                [
                    {
                        "code": "E999",
                        "message": "SyntaxError: invalid syntax",
                        "filename": str(root / "src" / "a.py"),
                        "location": {"row": 1, "column": 1},
                        "fix": None,
                    }
                ]
            )
            ruff_findings = python_adapter._parse_ruff_json(
                SubprocessOutcome(("ruff",), 1, ruff_err_json, ""),
                ctx_default,
            )
            res = CheckResult.from_findings(
                ruff_findings,
                ["l2.python.ruff"],
                [],
                2,
                "fast",
                "code",
                1.0,
                strict=False,
            )
            self.assertEqual(ruff_findings[0].severity, "error")
            self.assertEqual(res.exit_code, 1)

            ruff_crash = python_adapter._parse_ruff_json(
                SubprocessOutcome(("ruff",), 2, "error: invalid config", ""),
                ctx_default,
            )
            self.assertEqual(len(ruff_crash), 1)
            self.assertEqual(ruff_crash[0].rule_id, "L2.PY.RUFF.EXEC")
            self.assertEqual(ruff_crash[0].severity, "error")

            bp_crash = python_adapter._parse_basedpyright_json(
                SubprocessOutcome(("basedpyright",), 1, "", "Config file invalid"),
                ctx_default,
            )
            self.assertEqual(bp_crash[0].rule_id, "L2.PY.BASEDPYRIGHT.EXEC")

            ty_multi = "error[invalid-assignment]: Expected `int`, found `str`\n  --> src/app.py:10:5\n"
            ty_findings = python_adapter._parse_ty_output(
                SubprocessOutcome(("ty",), 1, ty_multi, ""),
                ctx_default,
            )
            self.assertEqual(len(ty_findings), 1)
            self.assertEqual(ty_findings[0].path, "src/app.py")
            self.assertEqual(ty_findings[0].line, 10)
            self.assertEqual(ty_findings[0].severity, "error")

            ty_crash = python_adapter._parse_ty_output(
                SubprocessOutcome(("ty",), 1, "", "error: invalid argument '--bad'"),
                ctx_default,
            )
            self.assertEqual(ty_crash[0].rule_id, "L2.PY.TY.EXEC")

            tach_abs = f"{root}\\src\\a.py:12\nCannot use 'x'. Module 'a' cannot depend on 'b'\n"
            tach_findings = python_adapter._parse_tach_output(
                SubprocessOutcome(("tach",), 1, "", tach_abs),
                ctx_default,
                {},
            )
            self.assertEqual(tach_findings[0].severity, "error")
            if os.name == "nt":
                self.assertEqual(tach_findings[0].path, "src/a.py")
                self.assertEqual(tach_findings[0].line, 12)

            ctx_both_pytest = _make_ctx(
                root,
                mode="full",
                strict=False,
                layer2_static={
                    "python": {
                        "enabled": True,
                        "unit_test_cmd": "python -m pytest -q tests/unit",
                        "e2e_collect_cmd": "python -m pytest -q --collect-only tests/e2e",
                    }
                },
            )
            with (
                patch("shutil.which", return_value=None),
                patch("importlib.util.find_spec", return_value=None),
            ):
                missing_pytest = python_adapter.PythonPytestGateCheck().run(ctx_both_pytest)
            self.assertEqual(len(missing_pytest), 1)
            self.assertEqual(missing_pytest[0].rule_id, "L2.PY.PYTEST")
            self.assertEqual(missing_pytest[0].severity, "warn")


class TestPolyglotAdapters(unittest.TestCase):
    def test_dormant_on_fabric_model_analyzer_config(self) -> None:
        cfg = load_config(TARGET_REPO, force_stdlib_yaml=True)
        ctx = CheckContext(repo_root=REPO_ROOT, config=cfg, mode="full", scope="code")
        for plugin in polyglot_adapters.CHECKS:
            self.assertEqual(plugin.run(ctx), [], msg=f"Plugin {plugin.id} should stay dormant")

    def test_typescript_eslint_tsc_oxlint_depcruise_knip(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "tsconfig.json").write_text("{}", encoding="utf-8")
            ctx = _make_ctx(
                root,
                mode="full",
                strict=True,
                layer2_static={
                    "typescript": {
                        "enabled": True,
                        "paths": ["src"],
                        "linter": "oxlint",
                        "depcruise_enabled": True,
                        "knip_enabled": True,
                    }
                },
            )

            tsc_out = "src/index.ts(14,3): error TS2322: Type 'string' is not assignable to type 'number'.\n"
            tsc_recorded: list[str] = []

            def _fake_tsc(cmd: list[str], **_kw: object) -> subprocess.CompletedProcess[str]:
                tsc_recorded[:] = cmd
                return subprocess.CompletedProcess(cmd, 1, stdout=tsc_out, stderr="")

            with (
                patch("shutil.which", return_value="/usr/bin/tsc"),
                patch("subprocess.run", side_effect=_fake_tsc),
            ):
                tsc_findings = polyglot_adapters.TypeScriptTscCheck().run(ctx)
            self.assertIn("--pretty", tsc_recorded)
            self.assertIn("false", tsc_recorded)
            self.assertEqual(tsc_findings[0].rule_id, "L2.TS.TSC.TS2322")
            self.assertEqual(tsc_findings[0].line, 14)

            tsc_global = polyglot_adapters._parse_tsc_output(
                SubprocessOutcome(
                    ("tsc",),
                    2,
                    "error TS18003: No inputs were found in config file 'tsconfig.json'.\n",
                    "",
                ),
                ctx,
            )
            self.assertEqual(len(tsc_global), 1)
            self.assertEqual(tsc_global[0].rule_id, "L2.TS.TSC.TS18003")
            self.assertEqual(tsc_global[0].severity, "error")
            self.assertEqual(tsc_global[0].path, "tsconfig.json")

            tsc_pretty = polyglot_adapters._parse_tsc_output(
                SubprocessOutcome(
                    ("tsc",),
                    2,
                    "src/index.ts:14:3 - error TS2322: Type 'string' is not assignable to type 'number'.\n",
                    "",
                ),
                ctx,
            )
            self.assertEqual(tsc_pretty[0].rule_id, "L2.TS.TSC.TS2322")
            self.assertEqual(tsc_pretty[0].line, 14)

            eslint_json = json.dumps(
                [
                    {
                        "filePath": str(root / "src" / "ui.tsx"),
                        "messages": [
                            {
                                "ruleId": "no-restricted-imports",
                                "severity": 2,
                                "message": "Use src/data client instead of fetch.",
                                "line": 7,
                            }
                        ],
                    }
                ]
            )
            with (
                patch("shutil.which", return_value="/usr/bin/eslint"),
                patch(
                    "subprocess.run",
                    return_value=subprocess.CompletedProcess(["eslint"], 1, stdout=eslint_json, stderr=""),
                ),
            ):
                eslint_findings = polyglot_adapters.TypeScriptEslintCheck().run(ctx)
            self.assertEqual(eslint_findings[0].rule_id, "L2.TS.ESLINT.no-restricted-imports")
            self.assertEqual(eslint_findings[0].path, "src/ui.tsx")
            self.assertEqual(eslint_findings[0].severity, "error")

            dep_json = json.dumps(
                {
                    "summary": {
                        "violations": [
                            {
                                "from": "src/ui/App.tsx",
                                "to": "src/db/pool.ts",
                                "rule": {
                                    "name": "no-ui-to-db",
                                    "severity": "error",
                                    "comment": "UI must call src/data hooks.",
                                },
                            }
                        ]
                    }
                }
            )
            with (
                patch("shutil.which", return_value="/usr/bin/depcruise"),
                patch(
                    "subprocess.run",
                    return_value=subprocess.CompletedProcess(["depcruise"], 1, stdout=dep_json, stderr=""),
                ),
            ):
                dep_findings = polyglot_adapters.TypeScriptDepCruiserCheck().run(ctx)
            self.assertEqual(dep_findings[0].rule_id, "L2.TS.DEPCRUISE.no-ui-to-db")
            self.assertIn("UI must call src/data hooks", dep_findings[0].fix_hint)

            knip_json = json.dumps({"files": ["src/zombie.ts"], "issues": []})
            with (
                patch("shutil.which", return_value="/usr/bin/knip"),
                patch(
                    "subprocess.run",
                    return_value=subprocess.CompletedProcess(["knip"], 1, stdout=knip_json, stderr=""),
                ),
            ):
                knip_findings = polyglot_adapters.TypeScriptKnipCheck().run(ctx)
            self.assertEqual(knip_findings[0].rule_id, "L2.TS.KNIP.UNUSED_FILE")

    def test_sqlglot_ast_checks_and_missing_fallback_and_sqlfluff(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "queries").mkdir()
            bad_sql = root / "queries" / "bad.sql"
            bad_sql.write_text(
                "SELECT region, SUM(amount) FROM sales;\nSELECT * FROM dim_store;\nDROP TABLE sales;\n",
                encoding="utf-8",
            )
            ctx = _make_ctx(
                root,
                mode="full",
                strict=True,
                layer2_static={"sql": {"enabled": True, "dialect": "tsql"}},
            )

            with patch.object(polyglot_adapters, "_load_sqlglot", return_value=None):
                missing_findings = polyglot_adapters.SqlglotAstCheck().run(ctx)
            self.assertEqual(len(missing_findings), 1)
            self.assertEqual(missing_findings[0].severity, "error")
            self.assertIn("pip install sqlglot", missing_findings[0].fix_hint)

            fake_sqlglot = _build_fake_sqlglot()
            with patch.object(polyglot_adapters, "_load_sqlglot", return_value=fake_sqlglot):
                ast_findings = polyglot_adapters.SqlglotAstCheck().run(ctx)
            rule_ids = {f.rule_id for f in ast_findings}
            self.assertIn("L2.SQL.GROUP_BY", rule_ids)
            self.assertIn("L2.SQL.SELECT_STAR", rule_ids)
            self.assertIn("L2.SQL.FORBIDDEN_DDL", rule_ids)

            fluff_json = json.dumps(
                [
                    {
                        "filepath": str(bad_sql),
                        "violations": [
                            {"start_line_no": 2, "code": "AM04", "description": "Avoid SELECT *"}
                        ],
                    }
                ]
            )
            with (
                patch("shutil.which", return_value="/usr/bin/sqlfluff"),
                patch(
                    "subprocess.run",
                    return_value=subprocess.CompletedProcess(["sqlfluff"], 1, stdout=fluff_json, stderr=""),
                ),
            ):
                fluff_findings = polyglot_adapters.SqlfluffCheck().run(ctx)
            self.assertEqual(fluff_findings[0].rule_id, "L2.SQL.SQLFLUFF.AM04")

    def test_ast_grep_scan_json(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            rules_dir = root / "harness" / "project" / "rules"
            rules_dir.mkdir(parents=True)
            (rules_dir / "no-raw-fetch.yml").write_text("id: no-raw-fetch\n", encoding="utf-8")

            sg_json = json.dumps(
                [
                    {
                        "ruleId": "no-raw-fetch",
                        "severity": "error",
                        "file": str(root / "src" / "App.tsx"),
                        "range": {"start": {"line": 4, "column": 2}},
                        "message": "Do not call fetch() directly in UI.",
                        "note": "Use src/data/client.ts instead.",
                    }
                ]
            )
            ctx = _make_ctx(root, strict=True)
            with (
                patch("shutil.which", return_value="/usr/bin/ast-grep"),
                patch(
                    "subprocess.run",
                    return_value=subprocess.CompletedProcess(["ast-grep"], 1, stdout=sg_json, stderr=""),
                ),
            ):
                findings = polyglot_adapters.AstGrepCheck().run(ctx)

            self.assertEqual(len(findings), 1)
            self.assertEqual(findings[0].rule_id, "L2.AST_GREP.no-raw-fetch")
            self.assertEqual(findings[0].line, 5)
            self.assertIn("src/data/client.ts", findings[0].fix_hint)

            invoked_changed: list[list[str]] = []

            def _record_ag(cmd: list[str], **_kw: object) -> subprocess.CompletedProcess[str]:
                invoked_changed.append(cmd)
                return subprocess.CompletedProcess(cmd, 0, stdout="[]", stderr="")

            ctx_empty_changed = _make_ctx(root, changed_only=True, target_files=())
            with (
                patch("shutil.which", return_value="/usr/bin/ast-grep"),
                patch("subprocess.run", side_effect=_record_ag),
            ):
                empty_res = polyglot_adapters.AstGrepCheck().run(ctx_empty_changed)
            self.assertEqual(empty_res, [])
            self.assertEqual(invoked_changed, [])

    def test_polyglot_non_strict_severities_crashes_paths_and_sql_ast_edge_cases(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ctx_default = _make_ctx(root, mode="full", strict=False)

            eslint_json = json.dumps(
                [
                    {
                        "filePath": str(root / "src" / "a.ts"),
                        "messages": [
                            {"ruleId": "no-eval", "severity": 2, "message": "eval banned", "line": 3},
                            {"ruleId": "no-console", "severity": 1, "message": "avoid console", "line": 4},
                        ],
                    }
                ]
            )
            ef = polyglot_adapters._parse_eslint_json(
                SubprocessOutcome(("eslint",), 1, eslint_json, ""),
                ctx_default,
            )
            self.assertEqual([f.severity for f in ef], ["error", "warn"])

            ag_json = json.dumps(
                [
                    {
                        "ruleId": "no-fetch",
                        "severity": "error",
                        "file": str(root / "src" / "a.tsx"),
                        "range": {"start": {"line": 1}},
                        "message": "forbidden",
                    },
                    {
                        "ruleId": "prefer-const",
                        "severity": "warning",
                        "file": str(root / "src" / "a.tsx"),
                        "range": {"start": {"line": 2}},
                        "message": "warning",
                    },
                ]
            )
            af = polyglot_adapters._parse_ast_grep_json(
                SubprocessOutcome(("ast-grep",), 1, ag_json, ""),
                ctx_default,
            )
            self.assertEqual([f.severity for f in af], ["error", "warn"])

            for parser_fn, expected_rule in (
                (polyglot_adapters._parse_eslint_json, "L2.TS.ESLINT.EXEC"),
                (polyglot_adapters._parse_oxlint_json, "L2.TS.OXLINT.EXEC"),
                (polyglot_adapters._parse_biome_json, "L2.TS.BIOME.EXEC"),
                (polyglot_adapters._parse_depcruise_json, "L2.TS.DEPCRUISE.EXEC"),
                (polyglot_adapters._parse_knip_json, "L2.TS.KNIP.EXEC"),
                (polyglot_adapters._parse_sqlfluff_json, "L2.SQL.SQLFLUFF.EXEC"),
                (polyglot_adapters._parse_ast_grep_json, "L2.AST_GREP.EXEC"),
            ):
                crash = parser_fn(SubprocessOutcome(("tool",), 2, "", "config failure"), ctx_default)
                self.assertEqual(len(crash), 1)
                self.assertEqual(crash[0].rule_id, expected_rule)
                self.assertEqual(crash[0].severity, "error")

            ts_profile = load_structured_file(
                REPO_ROOT / "harness" / "profiles" / "typescript.yaml",
                force_stdlib_yaml=True,
            )
            ts_section = dict(ts_profile["layer2_static"]["typescript"])
            seen_cmds: list[list[str]] = []

            def _fake_ts_run(cmd: list[str], **_kw: object) -> subprocess.CompletedProcess[str]:
                seen_cmds.append(cmd)
                return subprocess.CompletedProcess(cmd, 0, stdout="[]", stderr="")

            with (
                patch("shutil.which", side_effect=lambda b: f"/usr/bin/{b}"),
                patch("subprocess.run", side_effect=_fake_ts_run),
            ):
                polyglot_adapters.TypeScriptFastLintCheck().run(
                    _make_ctx(root, layer2_static={"typescript": ts_section}, mode="full")
                )
                polyglot_adapters.TypeScriptEslintCheck().run(
                    _make_ctx(
                        root,
                        layer2_static={
                            "typescript": {
                                "enabled": True,
                                "paths": ["src", "tests"],
                                "eslint_cmd": "eslint --format json",
                            }
                        },
                        mode="full",
                    )
                )
            self.assertEqual(seen_cmds[0][-2:], ["src", "tests"])
            self.assertEqual(seen_cmds[1][-2:], ["src", "tests"])

            fake_sqlglot = _build_fake_sqlglot()
            sql_cases = [
                ("valid_window.sql", "SELECT region, SUM(amount) OVER (PARTITION BY region) FROM sales;\n", []),
                (
                    "valid_group_expr.sql",
                    "SELECT LOWER(region), SUM(amount) FROM sales GROUP BY LOWER(region);\n",
                    [],
                ),
                (
                    "bad_qualified.sql",
                    "SELECT a.id, b.id, SUM(a.amt) FROM a JOIN b GROUP BY a.id;\n",
                    ["L2.SQL.GROUP_BY"],
                ),
                ("bad_syntax.sql", "SELECT FROM sales;\n", ["L2.SQL.SYNTAX"]),
            ]
            for fname, sql_text, expected_rules in sql_cases:
                sql_file = root / fname
                sql_file.write_text(sql_text, encoding="utf-8")
                ctx_sql = _make_ctx(
                    root,
                    mode="full",
                    strict=False,
                    layer2_static={"sql": {"enabled": True, "paths": [fname]}},
                )
                with patch.object(polyglot_adapters, "_load_sqlglot", return_value=fake_sqlglot):
                    sql_findings = polyglot_adapters.SqlglotAstCheck().run(ctx_sql)
                self.assertEqual([f.rule_id for f in sql_findings], expected_rules, msg=fname)
                for finding in sql_findings:
                    self.assertEqual(finding.severity, "error")

            ddl_file = root / "drop_ok.sql"
            ddl_file.write_text("DROP TABLE scratch_tmp;\n", encoding="utf-8")
            ctx_allow_ddl = _make_ctx(
                root,
                mode="full",
                strict=True,
                layer2_static={"sql": {"enabled": True, "paths": ["drop_ok.sql"], "forbid_ddl": []}},
            )
            with patch.object(polyglot_adapters, "_load_sqlglot", return_value=fake_sqlglot):
                self.assertEqual(polyglot_adapters.SqlglotAstCheck().run(ctx_allow_ddl), [])


class TestProfilesDiscoveryAndPyproject(unittest.TestCase):
    def test_profiles_and_discovery_work_without_pyyaml(self) -> None:
        with patch.dict(sys.modules, {"yaml": None}):
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                profiles_dir = root / "harness" / "profiles"
                profiles_dir.mkdir(parents=True)
                for name in ("base.yaml", "python.yaml", "typescript.yaml", "sql.yaml"):
                    src = REPO_ROOT / "harness" / "profiles" / name
                    (profiles_dir / name).write_text(src.read_text(encoding="utf-8"), encoding="utf-8")

                (root / "harness.yaml").write_text(
                    "schema_version: 1\n"
                    "project:\n  name: polyglot-probe\n"
                    "extends:\n"
                    "  - harness/profiles/base.yaml\n"
                    "  - harness/profiles/python.yaml\n"
                    "  - harness/profiles/typescript.yaml\n"
                    "  - harness/profiles/sql.yaml\n",
                    encoding="utf-8",
                )
                cfg = load_config(root, force_stdlib_yaml=True)
                self.assertTrue(cfg.layer2_static["python"]["enabled"])
                self.assertTrue(cfg.layer2_static["typescript"]["enabled"])
                self.assertTrue(cfg.layer2_static["sql"]["enabled"])

                discovered = discover_checks(
                    REPO_ROOT,
                    cfg,
                    packages=("harness.core.layer2_static.adapters",),
                )
                ids = {p.id for p in discovered}
                self.assertIn("l2.python.ruff", ids)
                self.assertIn("l2.python.mypy", ids)
                self.assertIn("l2.ts.tsc", ids)
                self.assertIn("l2.sql.sqlglot", ids)
                self.assertIn("l2.ast_grep", ids)

    def test_pyproject_toml_valid_and_contains_ruff_and_mypy_rules(self) -> None:
        pyproject_path = TARGET_REPO / "pyproject.toml"
        self.assertTrue(pyproject_path.is_file())
        parsed = tomllib.loads(pyproject_path.read_text(encoding="utf-8"))

        ruff_lint = parsed["tool"]["ruff"]["lint"]
        for rule in ("PGH003", "PGH004", "RUF100", "TID251"):
            self.assertIn(rule, ruff_lint["select"])
        self.assertNotIn("I", ruff_lint["select"])
        banned = ruff_lint["flake8-tidy-imports"]["banned-api"]
        self.assertIn("os.system", banned)
        self.assertIn("Fix:", banned["os.system"]["msg"])

        mypy_cfg = parsed["tool"]["mypy"]
        self.assertTrue(mypy_cfg["warn_unused_ignores"])
        self.assertTrue(mypy_cfg["explicit_package_bases"])
        self.assertEqual(mypy_cfg["mypy_path"], "src")
        self.assertIn("ignore-without-code", mypy_cfg["enable_error_code"])
        override_modules = {
            mod
            for ov in mypy_cfg["overrides"]
            for mod in (ov["module"] if isinstance(ov["module"], list) else [ov["module"]])
        }
        for mod in ("msal", "yaml", "scipy"):
            self.assertIn(mod, override_modules)


def _split_top_level_commas(text: str) -> list[str]:
    parts: list[str] = []
    cur: list[str] = []
    depth = 0
    for ch in text:
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth = max(0, depth - 1)
        if ch == "," and depth == 0:
            parts.append("".join(cur).strip())
            cur = []
        else:
            cur.append(ch)
    tail = "".join(cur).strip()
    if tail:
        parts.append(tail)
    return parts


def _build_fake_sqlglot() -> types.ModuleType:
    """Create a structure-parsing offline sqlglot stand-in for deterministic unit tests."""
    mod = types.ModuleType("sqlglot")
    exp = types.ModuleType("sqlglot.exp")

    @dataclass
    class _Node:
        args: dict[str, object]
        children: list[object]

        def iter_expressions(self) -> list[object]:
            return list(self.children)

        def find_all(self, target_type: type[object]) -> list[object]:
            out: list[object] = []
            if isinstance(self, target_type):
                out.append(self)
            for child in self.iter_expressions():
                if isinstance(child, _Node):
                    out.extend(child.find_all(target_type))
            return out

    class Star(_Node):
        def __init__(self) -> None:
            super().__init__({}, [])

        def sql(self, dialect: str = "") -> str:
            return "*"

    class Column(_Node):
        def __init__(self, name: str, table: str = "", this: object | None = None) -> None:
            super().__init__({}, [])
            self.name = name
            self.table = table
            self.this = this

        def sql(self, dialect: str = "") -> str:
            return f"{self.table}.{self.name}" if self.table else self.name

    class Alias(_Node):
        def __init__(self, this: object) -> None:
            super().__init__({}, [this])
            self.this = this

    class AggFunc(_Node):
        def __init__(self, fn_name: str, child: object) -> None:
            super().__init__({}, [child])
            self.fn_name = fn_name
            self.child = child

        def sql(self, dialect: str = "") -> str:
            inner = self.child.sql(dialect) if hasattr(self.child, "sql") else str(self.child)
            return f"{self.fn_name}({inner})"

    class Window(_Node):
        def __init__(self, agg: object, partition: list[object]) -> None:
            super().__init__({}, [agg, *partition])

        def sql(self, dialect: str = "") -> str:
            return "WINDOW(...)"

    class FuncExpr(_Node):
        def __init__(self, fn_name: str, child: object) -> None:
            super().__init__({}, [child])
            self.fn_name = fn_name
            self.child = child

        def sql(self, dialect: str = "") -> str:
            inner = self.child.sql(dialect) if hasattr(self.child, "sql") else str(self.child)
            return f"{self.fn_name}({inner})"

    class Group(_Node):
        def __init__(self, expressions: list[object]) -> None:
            super().__init__({}, expressions)
            self.expressions = expressions

    class Drop(_Node):
        def __init__(self) -> None:
            super().__init__({}, [])

    class TruncateTable(_Node):
        def __init__(self) -> None:
            super().__init__({}, [])

    class Subquery(_Node):
        pass

    class Select(_Node):
        def __init__(self, expressions: list[object], group: object | None = None) -> None:
            super().__init__({"group": group}, expressions)
            self.expressions = expressions

    setattr(exp, "Star", Star)
    setattr(exp, "Column", Column)
    setattr(exp, "Alias", Alias)
    setattr(exp, "AggFunc", AggFunc)
    setattr(exp, "Window", Window)
    setattr(exp, "Drop", Drop)
    setattr(exp, "TruncateTable", TruncateTable)
    setattr(exp, "Subquery", Subquery)
    setattr(exp, "Select", Select)

    agg_names = {"SUM", "COUNT", "AVG", "MIN", "MAX"}

    def _parse_expr(raw: str) -> object:
        token = raw.strip()
        as_match = re.match(r"^(?P<inner>.+?)\s+AS\s+[A-Za-z_][A-Za-z0-9_]*$", token, re.IGNORECASE)
        if as_match:
            return Alias(_parse_expr(as_match.group("inner")))
        if token == "*":
            return Star()
        win_match = re.match(
            r"^(?P<agg>[A-Za-z_]+\([^)]*\))\s+OVER\s*\((?P<spec>[^)]*)\)$",
            token,
            re.IGNORECASE,
        )
        if win_match:
            agg_node = _parse_expr(win_match.group("agg"))
            part_match = re.search(r"PARTITION\s+BY\s+(?P<cols>.+)$", win_match.group("spec"), re.IGNORECASE)
            part_nodes = (
                [_parse_expr(c) for c in _split_top_level_commas(part_match.group("cols"))]
                if part_match
                else []
            )
            return Window(agg_node, part_nodes)
        fn_match = re.match(r"^(?P<fn>[A-Za-z_][A-Za-z0-9_]*)\((?P<arg>.+)\)$", token)
        if fn_match:
            fn_upper = fn_match.group("fn").upper()
            arg_node = _parse_expr(fn_match.group("arg"))
            if fn_upper in agg_names:
                return AggFunc(fn_upper, arg_node)
            return FuncExpr(fn_upper, arg_node)
        if "." in token:
            tbl, col = token.split(".", 1)
            if col == "*":
                return Column("*", table=tbl, this=Star())
            return Column(col, table=tbl)
        return Column(token)

    def _parse(sql_text: str, read: str = "tsql") -> list[object]:
        stmts: list[object] = []
        for raw_stmt in sql_text.split(";"):
            stmt = raw_stmt.strip()
            if not stmt:
                continue
            upper = stmt.upper()
            if upper.startswith("DROP "):
                stmts.append(Drop())
                continue
            if upper.startswith("TRUNCATE "):
                stmts.append(TruncateTable())
                continue
            sel_match = re.match(
                r"^SELECT\s+(?P<proj>.+?)\s+FROM\s+.+?(?:\s+GROUP\s+BY\s+(?P<group>.+))?$",
                stmt,
                re.IGNORECASE | re.DOTALL,
            )
            if not sel_match:
                raise ValueError(f"Unsupported or invalid SQL syntax near '{stmt[:40]}'")
            proj_raw = sel_match.group("proj").strip()
            if not proj_raw or proj_raw.upper().startswith("FROM "):
                raise ValueError(f"Missing SELECT projection in '{stmt[:40]}'")
            proj_nodes = [_parse_expr(p) for p in _split_top_level_commas(proj_raw)]
            group_raw = sel_match.group("group")
            group_node = (
                Group([_parse_expr(g) for g in _split_top_level_commas(group_raw)])
                if group_raw
                else None
            )
            stmts.append(Select(expressions=proj_nodes, group=group_node))
        return stmts

    setattr(mod, "exp", exp)
    setattr(mod, "parse", _parse)
    return mod


if __name__ == "__main__":
    unittest.main()
