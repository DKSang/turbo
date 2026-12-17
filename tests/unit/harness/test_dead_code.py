"""End-to-end and unit tests for Knip and Vulture dead-code checks in Turbo's guardrail layer."""

from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from typing import Any
import unittest

ENGINE_ROOT = Path(__file__).resolve().parents[3]
if str(ENGINE_ROOT) not in sys.path:
    sys.path.insert(0, str(ENGINE_ROOT))

from harness.core.config import load_config
from harness.core.layer2_static.adapters.dead_code import (
    DeadCodeKnipCheck,
    DeadCodeVultureCheck,
    _resolve_knip_command,
)
from harness.core.runner import plugin_file_scope, run_layers
from harness.core.schema import CheckContext, CheckPlugin, FileScope, Finding
from harness.core.turbo_layers import RepoConfigRejected, load_two_layer_configs

CLI = ENGINE_ROOT / "harness" / "cli.py"
TURBO_LAYER = ENGINE_ROOT / "guardrail" / "turbo-layer.yaml"


def _write(root: Path, rel: str, text: str) -> None:
    target = root / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(text, encoding="utf-8", newline="\n")


def _run_turbo_cli(worktree: Path) -> tuple[int, dict | None, str]:
    proc = subprocess.run(
        [
            sys.executable,
            str(CLI),
            "--repo-root",
            str(worktree),
            "check",
            "--fast",
            "--format",
            "json",
            "--config",
            str(TURBO_LAYER),
            "--config-root",
            str(ENGINE_ROOT),
        ],
        capture_output=True,
        text=True,
        encoding="utf-8",
    )
    try:
        data = json.loads(proc.stdout)
    except ValueError:
        data = None
    return proc.returncode, data, proc.stderr


class _CountingPlugin:
    def __init__(self, inner: CheckPlugin, counts: dict[str, int]) -> None:
        self._inner = inner
        self._counts = counts
        self.id = inner.id
        self.layer = inner.layer
        self.scope = inner.scope
        self.fast = inner.fast
        self.file_scope: FileScope = plugin_file_scope(inner)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)

    def run(self, ctx: CheckContext) -> list[Finding]:
        self._counts[self.id] = self._counts.get(self.id, 0) + 1
        return self._inner.run(ctx)


class TestDeadCodeGuardrailLayer(unittest.TestCase):
    def test_turbo_layer_enables_knip_and_vulture_while_base_leaves_them_off(self) -> None:
        turbo_cfg = load_config(ENGINE_ROOT, config_path=TURBO_LAYER, config_root=ENGINE_ROOT)
        dead_code = turbo_cfg.layer2_static.get("dead_code", {})
        self.assertTrue(dead_code.get("knip", {}).get("enabled"))
        self.assertTrue(dead_code.get("vulture", {}).get("enabled"))

        base_cfg = load_config(ENGINE_ROOT / "tests" / "fixtures" / "target_repo", force_stdlib_yaml=True)
        self.assertNotIn("dead_code", base_cfg.layer2_static)

    def test_knip_fails_on_planted_unused_ts_export_and_passes_when_removed(self) -> None:
        if _resolve_knip_command(ENGINE_ROOT, None)[0] is None:
            self.skipTest("knip is not installed")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write(
                root,
                "package.json",
                json.dumps({"name": "planted-ts", "type": "module", "main": "src/index.ts"}),
            )
            _write(
                root,
                "tsconfig.json",
                json.dumps(
                    {
                        "compilerOptions": {"module": "NodeNext", "moduleResolution": "NodeNext"},
                        "include": ["src/**/*.ts"],
                    }
                ),
            )
            _write(root, "src/index.ts", 'import { liveHelper } from "./helper.js";\nconsole.log(liveHelper());\n')
            _write(
                root,
                "src/helper.ts",
                "export function liveHelper(): number {\n  return 1;\n}\n"
                "export function plantedDeadExport(): number {\n  return 2;\n}\n",
            )

            code, data, err = _run_turbo_cli(root)
            self.assertEqual(code, 1, err)
            self.assertIsNotNone(data)
            assert data is not None
            self.assertIn("l2.dead_code.knip", data["checks_run"])
            knip_findings = [f for f in data["findings"] if f["rule_id"].startswith("L2.TS.KNIP.")]
            self.assertEqual(len(knip_findings), 1)
            self.assertEqual(knip_findings[0]["rule_id"], "L2.TS.KNIP.EXPORTS")
            self.assertEqual(knip_findings[0]["path"], "src/helper.ts")
            self.assertIn("plantedDeadExport", knip_findings[0]["message"])

            _write(root, "src/helper.ts", "export function liveHelper(): number {\n  return 1;\n}\n")
            clean_code, clean_data, clean_err = _run_turbo_cli(root)
            self.assertEqual(clean_code, 0, clean_err)
            self.assertIsNotNone(clean_data)
            assert clean_data is not None
            self.assertEqual(clean_data["findings"], [])

    def test_vulture_fails_on_planted_unused_python_function_and_passes_when_removed(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write(
                root,
                "app.py",
                "def used_fn() -> int:\n"
                "    return 1\n\n"
                "def planted_unused_fn() -> int:\n"
                "    return 2\n\n"
                "if __name__ == '__main__':\n"
                "    used_fn()\n",
            )

            code, data, err = _run_turbo_cli(root)
            self.assertEqual(code, 1, err)
            self.assertIsNotNone(data)
            assert data is not None
            self.assertIn("l2.dead_code.vulture", data["checks_run"])
            vulture_findings = [f for f in data["findings"] if f["rule_id"].startswith("L2.PY.VULTURE.")]
            self.assertEqual(len(vulture_findings), 1)
            self.assertEqual(vulture_findings[0]["rule_id"], "L2.PY.VULTURE.UNUSED_FUNCTION")
            self.assertEqual(vulture_findings[0]["path"], "app.py")
            self.assertIn("planted_unused_fn", vulture_findings[0]["message"])

            _write(
                root,
                "app.py",
                "def used_fn() -> int:\n"
                "    return 1\n\n"
                "if __name__ == '__main__':\n"
                "    used_fn()\n",
            )
            clean_code, clean_data, clean_err = _run_turbo_cli(root)
            self.assertEqual(clean_code, 0, clean_err)
            self.assertIsNotNone(clean_data)
            assert clean_data is not None
            self.assertEqual(clean_data["findings"], [])

    def test_vulture_suppresses_syntax_error_and_warning_noise_so_json_stays_valid(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write(root, "cell.py", "%pip install semantic-link-labs -q\n")
            _write(root, "warn.py", 'PATTERN = "\\s+"\n'.replace("\\\\", "\\"))
            _write(
                root,
                "app.py",
                "def used_fn() -> int:\n"
                "    return 1\n\n"
                "def dead_fn() -> int:\n"
                "    return 2\n\n"
                "if __name__ == '__main__':\n"
                "    used_fn()\n",
            )

            code, data, err = _run_turbo_cli(root)
            self.assertEqual(code, 1, err)
            self.assertEqual(err, "")
            self.assertIsNotNone(data)
            assert data is not None
            vulture_findings = [f for f in data["findings"] if f["rule_id"].startswith("L2.PY.VULTURE.")]
            self.assertTrue(any("dead_fn" in f["message"] for f in vulture_findings))

    def test_vulture_handles_long_windows_paths_without_aborting_json(self) -> None:
        tmp = tempfile.mkdtemp()
        try:
            root = Path(tmp)
            deep_dir = root / ("segment_" + "a" * 70) / ("segment_" + "b" * 70) / ("segment_" + "c" * 70)
            deep_file = deep_dir / "deep_mod.py"
            fs_dir = f"\\\\?\\{os.path.abspath(str(deep_dir))}" if os.name == "nt" else str(deep_dir)
            fs_file = f"\\\\?\\{os.path.abspath(str(deep_file))}" if os.name == "nt" else str(deep_file)
            os.makedirs(fs_dir, exist_ok=True)
            with open(fs_file, "w", encoding="utf-8", newline="\n") as handle:
                handle.write("def deep_unused_fn() -> int:\n    return 1\n")

            code, data, err = _run_turbo_cli(root)
            self.assertEqual(err, "")
            self.assertIn(code, (0, 1))
            self.assertIsNotNone(data)
            assert data is not None
            self.assertIn("l2.dead_code.vulture", data["checks_run"])
        finally:
            rm_target = f"\\\\?\\{os.path.abspath(tmp)}" if os.name == "nt" else tmp
            shutil.rmtree(rm_target, ignore_errors=True)

    def test_non_ts_repo_and_bare_python_assignments_do_not_trigger_spurious_findings(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write(root, "alpha.txt", "hello\n")
            code, data, err = _run_turbo_cli(root)
            self.assertEqual(code, 0, err)
            assert data is not None
            self.assertEqual(data["findings"], [])

            _write(root, "fixture.py", "x = 1\nFORBIDDEN_FOO = 2\n")
            py_code, py_data, py_err = _run_turbo_cli(root)
            self.assertEqual(py_code, 0, py_err)
            assert py_data is not None
            self.assertEqual(py_data["findings"], [])

    def test_turbo_own_codebase_passes_both_dead_code_checks(self) -> None:
        cfg = load_config(ENGINE_ROOT, config_path=TURBO_LAYER, config_root=ENGINE_ROOT)
        ctx = CheckContext(repo_root=ENGINE_ROOT, config=cfg, mode="fast", scope="code")
        self.assertEqual(DeadCodeVultureCheck().run(ctx), [])
        if _resolve_knip_command(ENGINE_ROOT, None)[0] is None:
            self.skipTest("knip is not installed")
        self.assertEqual(DeadCodeKnipCheck().run(ctx), [])

    def test_repo_config_cannot_disable_dead_code_sections(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            worktree = Path(tmp) / "wt"
            repo_main = Path(tmp) / "main"
            worktree.mkdir()
            repo_main.mkdir()
            for snippet in (
                "layer2_static:\n  dead_code:\n    enabled: false\n",
                "layer2_static:\n  dead_code:\n    knip:\n      enabled: false\n",
                "layer2_static:\n  dead_code:\n    vulture:\n      enabled: false\n",
            ):
                with self.subTest(snippet=snippet):
                    _write(
                        repo_main,
                        "harness.yaml",
                        "schema_version: 1\nproject:\n  name: target\nextends:\n  - builtin:base\n" + snippet,
                    )
                    with self.assertRaises(RepoConfigRejected):
                        load_two_layer_configs(
                            worktree,
                            turbo_config_path=TURBO_LAYER,
                            turbo_config_root=ENGINE_ROOT,
                            repo_config_path=repo_main / "harness.yaml",
                        )

    def test_run_layers_deduplicates_matching_dead_code_configs(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            worktree = Path(tmp) / "wt"
            repo_main = Path(tmp) / "main"
            worktree.mkdir()
            repo_main.mkdir()
            _write(worktree, "mod.py", "def dead_fn() -> int:\n    return 1\n")
            _write(
                repo_main,
                "harness.yaml",
                "schema_version: 1\n"
                "project:\n"
                "  name: target\n"
                "extends:\n"
                "  - builtin:base\n"
                "layer2_static:\n"
                "  dead_code:\n"
                "    vulture:\n"
                "      enabled: true\n",
            )
            layers = load_two_layer_configs(
                worktree,
                turbo_config_path=TURBO_LAYER,
                turbo_config_root=ENGINE_ROOT,
                repo_config_path=repo_main / "harness.yaml",
            )
            counts: dict[str, int] = {}
            plugins = [_CountingPlugin(DeadCodeVultureCheck(), counts)]
            results = run_layers(worktree, layers, plugins=plugins, changed_files=())
            self.assertEqual(counts["l2.dead_code.vulture"], 1)
            self.assertEqual(results["turbo"].exit_code, 1)
            self.assertEqual(results["repo"].exit_code, 1)

    def test_vulture_skips_docs_only_diff_and_runs_when_python_changes_or_deletes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            _write(repo, "mod.py", "def unused_fn() -> int:\n    return 1\n")
            _write(repo, "docs/note.md", "# Note\n")
            cfg = load_config(repo, config_path=TURBO_LAYER, config_root=ENGINE_ROOT)
            docs_only_ctx = CheckContext(
                repo_root=repo,
                config=cfg,
                mode="fast",
                scope="code",
                diff_files=("docs/note.md",),
                diff_modified_existing=(),
                diff_deleted=(),
            )
            self.assertEqual(DeadCodeVultureCheck().run(docs_only_ctx), [])

            py_deleted_ctx = CheckContext(
                repo_root=repo,
                config=cfg,
                mode="fast",
                scope="code",
                diff_files=(),
                diff_modified_existing=(),
                diff_deleted=("caller.py",),
            )
            self.assertTrue(any(f.rule_id == "L2.PY.VULTURE.UNUSED_FUNCTION" for f in DeadCodeVultureCheck().run(py_deleted_ctx)))


if __name__ == "__main__":
    unittest.main()
