"""Unit tests proving shared base rules run once across layers with exact per-layer semantics."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any

ENGINE_ROOT = Path(__file__).resolve().parents[3]
if str(ENGINE_ROOT) not in sys.path:
    sys.path.insert(0, str(ENGINE_ROOT))

from harness.core.config import load_config
from harness.core.runner import (
    DEFAULT_PLUGIN_PACKAGES,
    discover_checks,
    plugin_file_scope,
    run_checks,
    run_layers,
)
from harness.core.schema import (
    CheckContext,
    CheckPlugin,
    ExceptionRecord,
    FileScope,
    Finding,
    HarnessConfig,
    Layer,
    ProjectConfig,
    Scope,
)
from harness.core.turbo_layers import load_two_layer_configs

CLI = ENGINE_ROOT / "harness" / "cli.py"
TURBO_LAYER = ENGINE_ROOT / "guardrail" / "turbo-layer.yaml"

HEADER = "schema_version: 1\nproject:\n  name: sample-target\nextends:\n  - builtin:base\n"
BAN_FOO = """
layer1_arch:
  banned_patterns:
    - id: REPO.BAN.FOO
      paths: ["**/*.py"]
      regex: 'FORBIDDEN_FOO'
      fix_hint: "Do not use FORBIDDEN_FOO."
"""
WAIVER = """schema_version: 1
exceptions:
  - id: EXC-1
    rule_id: {rule_id}
    path_glob: "{glob}"
    owner: "sanbo"
    reason: "declared for the test"
    ticket: "TURBO-1"
    created_on: "2026-12-01"
    expires_on: "2099-01-01"
"""


def _write(root: Path, rel: str, text: str) -> None:
    target = root / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(text, encoding="utf-8", newline="\n")


class _CountingProxy:
    """Proxy wrapping any CheckPlugin to count exact run() invocations."""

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


class _StubRuleCheck:
    """Minimal counting check emitting one finding for waiver and dedup tests."""

    id: str = "custom.shared.rule"
    layer: Layer = "L2_STATIC"
    scope: Scope = "code"
    fast: bool = True
    file_scope: FileScope = "file_scoped"

    def __init__(self) -> None:
        self.calls: int = 0

    def run(self, ctx: CheckContext) -> list[Finding]:
        self.calls += 1
        return [
            Finding(
                rule_id="CUSTOM.SHARED.ERR",
                layer="L2_STATIC",
                scope="code",
                severity="error",
                path="src/app.py",
                line=1,
                message="Shared check violation.",
                fix_hint="Fix the shared violation.",
            )
        ]


def _cli(worktree: Path, *args: str, stdin_text: str | None = None) -> tuple[int, dict | None, str]:
    proc = subprocess.run(
        [sys.executable, str(CLI), "--repo-root", str(worktree), *args],
        input=stdin_text,
        capture_output=True,
        text=True,
        encoding="utf-8",
    )
    try:
        data = json.loads(proc.stdout)
    except ValueError:
        data = None
    return proc.returncode, data, proc.stderr


class TestBaseRulesOnceRunner(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.worktree = Path(self._tmp.name) / "worktree"
        self.repo_main = Path(self._tmp.name) / "main"
        self.worktree.mkdir()
        self.repo_main.mkdir()

    def _repo_cfg(self, extra: str = "", exceptions: str | None = None) -> Path:
        _write(self.repo_main, "harness.yaml", HEADER + extra)
        if exceptions is not None:
            _write(self.repo_main, "harness/project/exceptions.yaml", exceptions)
        return self.repo_main / "harness.yaml"

    def test_shared_rule_runs_once_and_per_layer_waivers_apply_independently(self) -> None:
        stub = _StubRuleCheck()
        waiver_a = ExceptionRecord(
            id="EXC-A",
            rule_id="CUSTOM.SHARED.ERR",
            path_glob="src/*.py",
            owner="sanbo",
            reason="waive only in layer A",
            ticket="TURBO-1",
            expires_on="2099-01-01",
        )
        cfg_a = HarnessConfig(
            schema_version=1,
            project=ProjectConfig(name="layer-a"),
            exceptions=(waiver_a,),
        )
        cfg_b = HarnessConfig(
            schema_version=1,
            project=ProjectConfig(name="layer-b"),
            exceptions=(),
        )

        results = run_layers(
            self.worktree,
            [("layer_a", cfg_a), ("layer_b", cfg_b)],
            plugins=[stub],
            changed_files=(),
        )

        self.assertEqual(stub.calls, 1)
        self.assertEqual(results["layer_a"].exit_code, 0)
        self.assertEqual([f.waived_by for f in results["layer_a"].findings], ["EXC-A"])
        self.assertEqual(results["layer_b"].exit_code, 1)
        self.assertEqual([f.waived_by for f in results["layer_b"].findings], [None])

    def test_reverse_waiver_on_second_layer_only_does_not_waive_first_layer(self) -> None:
        stub = _StubRuleCheck()
        waiver_b = ExceptionRecord(
            id="EXC-B",
            rule_id="CUSTOM.SHARED.ERR",
            path_glob="src/*.py",
            owner="sanbo",
            reason="waive only in layer B",
            ticket="TURBO-2",
            expires_on="2099-01-01",
        )
        cfg_a = HarnessConfig(schema_version=1, project=ProjectConfig(name="layer-a"))
        cfg_b = HarnessConfig(
            schema_version=1,
            project=ProjectConfig(name="layer-b"),
            exceptions=(waiver_b,),
        )

        results = run_layers(
            self.worktree,
            [("layer_a", cfg_a), ("layer_b", cfg_b)],
            plugins=[stub],
            changed_files=(),
        )

        self.assertEqual(stub.calls, 1)
        self.assertEqual(results["layer_a"].exit_code, 1)
        self.assertEqual([f.waived_by for f in results["layer_a"].findings], [None])
        self.assertEqual(results["layer_b"].exit_code, 0)
        self.assertEqual([f.waived_by for f in results["layer_b"].findings], ["EXC-B"])

    def test_builtin_shared_checks_run_once_while_differing_configs_run_per_layer(self) -> None:
        _write(self.worktree, "app.py", "# plain comment\nx = 1  # noqa\nFORBIDDEN_FOO = 2\n")
        _write(self.worktree, "docs/guide.md", "See [missing](nope.md).\n")
        repo_cfg = self._repo_cfg(BAN_FOO)
        layers = load_two_layer_configs(
            self.worktree,
            turbo_config_path=TURBO_LAYER,
            turbo_config_root=ENGINE_ROOT,
            repo_config_path=repo_cfg,
        )
        builtins = discover_checks(
            self.worktree,
            layers[0][1],
            packages=DEFAULT_PLUGIN_PACKAGES,
            project_rules_dir=self.worktree / "nonexistent-rules",
        )
        counts: dict[str, int] = {}
        wrapped = [_CountingProxy(plugin, counts) for plugin in builtins]

        results = run_layers(self.worktree, layers, plugins=wrapped, changed_files=())

        shared_expected_once = (
            "comments_slop",
            "escape_hatches",
            "l2.markdown_links",
            "l2.doc_evidence",
            "secrets_hygiene_paths",
            "secrets_hygiene_literals",
            "L1.TAX.QUARANTINE",
            "L1.BAN.PROTECTED_BASELINE",
            "L1.DEP.GRAPH",
            "L1.SSOT.DRIFT",
            "L1.TAX.DOC_LAYOUT",
        )
        for check_id in shared_expected_once:
            self.assertEqual(counts.get(check_id), 1, f"{check_id} should run once across both layers")

        self.assertEqual(counts.get("L1.BAN.PATTERNS"), 2)

        turbo_rules = {f.rule_id for f in results["turbo"].findings}
        repo_rules = {f.rule_id for f in results["repo"].findings}
        self.assertIn("L2.COMMENT.FORBIDDEN", turbo_rules)
        self.assertNotIn("L2.COMMENT.FORBIDDEN", repo_rules)
        self.assertNotIn("REPO.BAN.FOO", turbo_rules)
        self.assertIn("REPO.BAN.FOO", repo_rules)
        self.assertIn("L2.ESC.BLANKET_SUPPRESSION", turbo_rules)
        self.assertIn("L2.ESC.BLANKET_SUPPRESSION", repo_rules)
        self.assertIn("DOC-LINK-001", turbo_rules)
        self.assertIn("DOC-LINK-001", repo_rules)

    def test_differing_todo_setting_still_runs_comments_slop_twice(self) -> None:
        _write(self.worktree, "app.py", "# TODO: missing ticket\n")
        repo_cfg = self._repo_cfg("layer2_static:\n  comments_slop:\n    require_ticket_for_todo: false\n")
        layers = load_two_layer_configs(
            self.worktree,
            turbo_config_path=TURBO_LAYER,
            turbo_config_root=ENGINE_ROOT,
            repo_config_path=repo_cfg,
        )
        builtins = discover_checks(
            self.worktree,
            layers[0][1],
            packages=DEFAULT_PLUGIN_PACKAGES,
            project_rules_dir=self.worktree / "nonexistent-rules",
        )
        counts: dict[str, int] = {}
        wrapped = [_CountingProxy(plugin, counts) for plugin in builtins]

        results = run_layers(self.worktree, layers, plugins=wrapped, changed_files=())

        self.assertEqual(counts.get("comments_slop"), 2)
        self.assertIn("L2.SLOP.BARE_TODO", {f.rule_id for f in results["turbo"].findings})
        self.assertNotIn("L2.SLOP.BARE_TODO", {f.rule_id for f in results["repo"].findings})

    def test_identical_comments_slop_and_explicit_default_markdown_links_run_once(self) -> None:
        _write(self.worktree, "app.py", "# plain comment\n")
        _write(self.worktree, "docs/guide.md", "See [missing](nope.md).\n")
        extra = (
            "layer2_static:\n"
            "  comments_slop:\n"
            "    forbid_comments: true\n"
            "  markdown_links:\n"
            "    roots:\n"
            "      - docs\n"
            "      - README.md\n"
            "    require_relative_links: true\n"
            "    verify_backticked_repo_paths: true\n"
        )
        repo_cfg = self._repo_cfg(extra)
        layers = load_two_layer_configs(
            self.worktree,
            turbo_config_path=TURBO_LAYER,
            turbo_config_root=ENGINE_ROOT,
            repo_config_path=repo_cfg,
        )
        builtins = discover_checks(
            self.worktree,
            layers[0][1],
            packages=DEFAULT_PLUGIN_PACKAGES,
            project_rules_dir=self.worktree / "nonexistent-rules",
        )
        counts: dict[str, int] = {}
        wrapped = [_CountingProxy(plugin, counts) for plugin in builtins]

        results = run_layers(self.worktree, layers, plugins=wrapped, changed_files=())

        self.assertEqual(counts.get("comments_slop"), 1)
        self.assertEqual(counts.get("l2.markdown_links"), 1)
        self.assertEqual(counts.get("L1.BAN.PATTERNS"), 1)
        self.assertIn("L2.COMMENT.FORBIDDEN", {f.rule_id for f in results["turbo"].findings})
        self.assertIn("L2.COMMENT.FORBIDDEN", {f.rule_id for f in results["repo"].findings})

    def test_differing_code_roots_keeps_escape_hatches_separate(self) -> None:
        _write(self.worktree, "src/ok.py", "x = 1\n")
        _write(self.worktree, "other/bad.py", "x = 1  # noqa\n")
        repo_cfg = self._repo_cfg("layer2_static:\n  python:\n    enabled: true\n    paths: ['src']\n")
        layers = load_two_layer_configs(
            self.worktree,
            turbo_config_path=TURBO_LAYER,
            turbo_config_root=ENGINE_ROOT,
            repo_config_path=repo_cfg,
        )
        builtins = discover_checks(
            self.worktree,
            layers[0][1],
            packages=DEFAULT_PLUGIN_PACKAGES,
            project_rules_dir=self.worktree / "nonexistent-rules",
        )
        counts: dict[str, int] = {}
        wrapped = [_CountingProxy(plugin, counts) for plugin in builtins]

        results = run_layers(self.worktree, layers, plugins=wrapped, changed_files=())

        self.assertEqual(counts.get("escape_hatches"), 2)
        self.assertEqual({f.path for f in results["turbo"].findings if f.rule_id == "L2.ESC.BLANKET_SUPPRESSION"}, {"other/bad.py"})
        self.assertEqual({f.path for f in results["repo"].findings if f.rule_id == "L2.ESC.BLANKET_SUPPRESSION"}, set())

    def test_exact_parity_with_separate_run_checks_unscoped_and_scoped(self) -> None:
        _write(self.worktree, "a.py", "# plain comment\nx = 1  # noqa\nFORBIDDEN_FOO = 1\n")
        _write(self.worktree, "b.py", "# TODO: missing ticket\n")
        _write(self.worktree, "docs/guide.md", "See [missing](nope.md).\n")
        repo_cfg = self._repo_cfg(
            BAN_FOO + "\nlayer2_static:\n  comments_slop:\n    require_ticket_for_todo: false\n",
            exceptions=WAIVER.format(rule_id="L2.ESC.BLANKET_SUPPRESSION", glob="a.py"),
        )
        layers = load_two_layer_configs(
            self.worktree,
            turbo_config_path=TURBO_LAYER,
            turbo_config_root=ENGINE_ROOT,
            repo_config_path=repo_cfg,
        )

        for scope_files in (None, ["a.py"]):
            combined = run_layers(self.worktree, layers, scope_files=scope_files, changed_files=())
            for name, cfg in layers:
                separate = run_checks(self.worktree, cfg, scope_files=scope_files, changed_files=())
                self.assertEqual(combined[name].exit_code, separate.exit_code, f"layer={name} scope={scope_files}")
                self.assertEqual(combined[name].findings, separate.findings, f"layer={name} scope={scope_files}")
                self.assertEqual(combined[name].checks_run, separate.checks_run)
                self.assertEqual(combined[name].checks_skipped, separate.checks_skipped)


class TestCheckLayersCli(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.worktree = Path(self._tmp.name) / "worktree"
        self.repo_main = Path(self._tmp.name) / "main"
        self.worktree.mkdir()
        self.repo_main.mkdir()

    def _repo_cfg(self, extra: str = "", exceptions: str | None = None) -> Path:
        _write(self.repo_main, "harness.yaml", HEADER + extra)
        if exceptions is not None:
            _write(self.repo_main, "harness/project/exceptions.yaml", exceptions)
        return self.repo_main / "harness.yaml"

    def test_cli_check_layers_returns_both_layers_and_supports_files_from_stdin(self) -> None:
        _write(self.worktree, "a.py", "x = 1  # noqa\nFORBIDDEN_FOO = 1\n")
        _write(self.worktree, "untouched.py", "y = 1  # noqa\n")
        cfg = self._repo_cfg(BAN_FOO)

        code, data, err = _cli(
            self.worktree,
            "check-layers",
            "--fast",
            "--format",
            "json",
            "--files-from",
            "-",
            "--config",
            str(TURBO_LAYER),
            "--config-root",
            str(ENGINE_ROOT),
            "--repo-config",
            str(cfg),
            stdin_text="a.py\n",
        )

        self.assertEqual(code, 1, err)
        self.assertIsNotNone(data)
        assert data is not None
        self.assertEqual([item["layer"] for item in data["layers"]], ["turbo", "repo"])
        turbo_paths = {f["path"] for f in data["layers"][0]["findings"]}
        repo_rules = {f["rule_id"] for f in data["layers"][1]["findings"]}
        self.assertEqual(turbo_paths, {"a.py"})
        self.assertIn("REPO.BAN.FOO", repo_rules)
        self.assertIn("L2.ESC.BLANKET_SUPPRESSION", repo_rules)

    def test_cli_check_layers_rejects_wildcard_waiver_with_exit_2(self) -> None:
        _write(self.worktree, "bad.py", "x = 1  # noqa\n")
        cfg = self._repo_cfg(exceptions=WAIVER.format(rule_id='"*"', glob="bad.py"))

        code, data, err = _cli(
            self.worktree,
            "check-layers",
            "--fast",
            "--format",
            "json",
            "--config",
            str(TURBO_LAYER),
            "--config-root",
            str(ENGINE_ROOT),
            "--repo-config",
            str(cfg),
        )

        self.assertEqual(code, 2)
        self.assertIsNone(data)
        self.assertIn("wholesale", err)

    def test_cli_check_layers_without_repo_config_runs_turbo_only(self) -> None:
        _write(self.worktree, "ok.py", "x = 1\n")

        code, data, err = _cli(
            self.worktree,
            "check-layers",
            "--fast",
            "--format",
            "json",
            "--config",
            str(TURBO_LAYER),
            "--config-root",
            str(ENGINE_ROOT),
        )

        self.assertEqual(code, 0, err)
        self.assertIsNotNone(data)
        assert data is not None
        self.assertEqual([item["layer"] for item in data["layers"]], ["turbo"])
        self.assertEqual(data["layers"][0]["status"], "pass")


if __name__ == "__main__":
    unittest.main()
