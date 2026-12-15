"""Unit tests for explicit file_scope declarations and scope_files runner/CLI filtering."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ENGINE_ROOT = Path(__file__).resolve().parents[3]
if str(ENGINE_ROOT) not in sys.path:
    sys.path.insert(0, str(ENGINE_ROOT))

from harness.core.config import load_config
from harness.core.runner import (
    DEFAULT_PLUGIN_PACKAGES,
    HarnessRunnerError,
    discover_checks,
    plugin_file_scope,
    run_checks,
)
from harness.core.schema import (
    VALID_FILE_SCOPES,
    CheckContext,
    Finding,
    HarnessConfig,
    Layer,
    ProjectConfig,
    Scope,
)

CLI = ENGINE_ROOT / "harness" / "cli.py"
TURBO_LAYER = ENGINE_ROOT / "guardrail" / "turbo-layer.yaml"


def _write(root: Path, rel: str, text: str) -> None:
    target = root / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(text, encoding="utf-8", newline="\n")


class _LegacyCustomCheck:
    id: str = "custom.legacy"
    layer: Layer = "L2_STATIC"
    scope: Scope = "code"
    fast: bool = True

    def __init__(self) -> None:
        self.seen_scope_files: list[tuple[str, ...] | None] = []

    def run(self, ctx: CheckContext) -> list[Finding]:
        self.seen_scope_files.append(ctx.scope_files)
        return []


class _InvalidScopeCheck:
    id: str = "custom.invalid"
    layer: Layer = "L2_STATIC"
    scope: Scope = "code"
    fast: bool = True
    file_scope: str = "partial"

    def run(self, ctx: CheckContext) -> list[Finding]:
        return []


class TestCheckFileScopeDeclarations(unittest.TestCase):
    def test_every_builtin_check_explicitly_declares_valid_file_scope(self) -> None:
        cfg = load_config(ENGINE_ROOT, config_path=TURBO_LAYER, config_root=ENGINE_ROOT)
        plugins = discover_checks(
            ENGINE_ROOT,
            cfg,
            packages=DEFAULT_PLUGIN_PACKAGES,
            project_rules_dir=ENGINE_ROOT / "nonexistent-project-rules",
        )
        self.assertGreaterEqual(len(plugins), 20)

        by_id: dict[str, str] = {}
        for plugin in plugins:
            self.assertTrue(
                hasattr(plugin, "file_scope"),
                msg=f"Check plugin {plugin.id!r} ({type(plugin).__name__}) must explicitly declare file_scope",
            )
            declared = getattr(plugin, "file_scope")
            self.assertIn(
                declared,
                VALID_FILE_SCOPES,
                msg=f"Check plugin {plugin.id!r} declared invalid file_scope: {declared!r}",
            )
            self.assertEqual(plugin_file_scope(plugin), declared)
            by_id[plugin.id] = declared

        expected_file_scoped = {
            "L1.BAN.PATTERNS",
            "L1.TAX.QUARANTINE",
            "comments_slop",
            "escape_hatches",
            "secrets_hygiene_paths",
            "secrets_hygiene_literals",
            "l2.python.ruff",
            "l2.sql.sqlglot",
            "l2.sql.sqlfluff",
            "l2.ast_grep",
        }
        expected_repo_wide = {
            "L1.BAN.PROTECTED_BASELINE",
            "L1.DEP.GRAPH",
            "L1.SSOT.DRIFT",
            "L1.TAX.DOC_LAYOUT",
            "l2.doc_evidence",
            "l2.markdown_links",
            "fabric_bi",
            "fabric_bi_doc_symbols",
            "l2.python.ty",
            "l2.python.tach",
            "l2.python.mypy",
            "l2.python.import_linter",
            "l2.python.pytest",
            "l2.ts.tsc",
            "l2.ts.fast_lint",
            "l2.ts.eslint",
            "l2.ts.depcruise",
            "l2.ts.knip",
            "l2.dead_code.knip",
            "l2.dead_code.vulture",
        }
        self.assertEqual(set(by_id), expected_file_scoped | expected_repo_wide)
        for cid in expected_file_scoped:
            self.assertEqual(by_id[cid], "file_scoped", msg=f"{cid} should be file_scoped")
        for cid in expected_repo_wide:
            self.assertEqual(by_id[cid], "repo_wide", msg=f"{cid} should be repo_wide")

    def test_legacy_custom_plugin_defaults_to_repo_wide(self) -> None:
        cfg = HarnessConfig(schema_version=1, project=ProjectConfig(name="legacy"))
        legacy = _LegacyCustomCheck()
        with tempfile.TemporaryDirectory() as tmp:
            run_checks(Path(tmp), cfg, plugins=[legacy], scope_files=["a.py"])
        self.assertEqual(plugin_file_scope(legacy), "repo_wide")
        self.assertEqual(legacy.seen_scope_files, [None])

    def test_invalid_file_scope_raises_runner_error(self) -> None:
        cfg = HarnessConfig(schema_version=1, project=ProjectConfig(name="invalid"))
        bad = _InvalidScopeCheck()
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(HarnessRunnerError):
                run_checks(Path(tmp), cfg, plugins=[bad], scope_files=["a.py"])


class TestScopeFilesExecution(unittest.TestCase):
    def _git(self, cwd: Path, *args: str) -> None:
        subprocess.run(
            ["git", *args],
            cwd=str(cwd),
            capture_output=True,
            text=True,
            check=True,
        )

    def test_file_scoped_checks_skip_untouched_while_repo_wide_checks_inspect_whole_repo(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write(root, "untouched.py", "x = 1  # noqa\n# plain comment\n")
            _write(root, "edited.py", "y = 2  # noqa\n# plain comment\n")
            _write(root, "tmp_untouched.tmp", "junk\n")
            _write(root, "tmp_edited.tmp", "junk\n")
            _write(root, "docs/guide.md", "# Guide\n\nSee [missing](missing.md).\n")

            self._git(root, "init", "-q")
            self._git(root, "config", "user.email", "test@example.com")
            self._git(root, "config", "user.name", "Test")
            self._git(root, "add", "-A")
            self._git(root, "commit", "-q", "-m", "init")

            cfg = load_config(root, config_path=TURBO_LAYER, config_root=ENGINE_ROOT)
            result = run_checks(root, cfg, mode="fast", scope="all", scope_files=["edited.py", "tmp_edited.tmp"])

            keys = {(f.rule_id, f.path) for f in result.findings}
            self.assertIn(("L2.ESC.BLANKET_SUPPRESSION", "edited.py"), keys)
            self.assertIn(("L2.COMMENT.FORBIDDEN", "edited.py"), keys)
            self.assertIn(("L1.TAX.QUARANTINE", "tmp_edited.tmp"), keys)
            self.assertIn(("DOC-LINK-001", "docs/guide.md"), keys)

            self.assertNotIn(("L2.ESC.BLANKET_SUPPRESSION", "untouched.py"), keys)
            self.assertNotIn(("L2.COMMENT.FORBIDDEN", "untouched.py"), keys)
            self.assertNotIn(("L1.TAX.QUARANTINE", "tmp_untouched.tmp"), keys)

    def test_empty_scope_files_skips_file_scoped_but_runs_repo_wide(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write(root, "untouched.py", "x = 1  # noqa\n")
            _write(root, "docs/guide.md", "# Guide\n\nSee [missing](missing.md).\n")

            cfg = load_config(root, config_path=TURBO_LAYER, config_root=ENGINE_ROOT)
            result = run_checks(root, cfg, mode="fast", scope="all", scope_files=[])

            keys = {(f.rule_id, f.path) for f in result.findings}
            self.assertIn(("DOC-LINK-001", "docs/guide.md"), keys)
            self.assertNotIn(("L2.ESC.BLANKET_SUPPRESSION", "untouched.py"), keys)

    def test_cli_files_from_stdin_and_file_and_missing_path(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write(root, "untouched.py", "x = 1  # noqa\n")
            _write(root, "edited.py", "y = 2  # noqa\n")
            _write(root, "docs/guide.md", "# Guide\n\nSee [missing](missing.md).\n")

            base_cmd = [
                sys.executable,
                str(CLI),
                "--repo-root",
                str(root),
                "check",
                "--fast",
                "--format",
                "json",
                "--config",
                str(TURBO_LAYER),
                "--config-root",
                str(ENGINE_ROOT),
            ]

            stdin_proc = subprocess.run(
                [*base_cmd, "--files-from", "-"],
                input="edited.py\n",
                capture_output=True,
                text=True,
                encoding="utf-8",
            )
            self.assertEqual(stdin_proc.returncode, 1, stdin_proc.stderr)
            stdin_data = json.loads(stdin_proc.stdout)
            stdin_keys = {(f["rule_id"], f["path"]) for f in stdin_data["findings"]}
            self.assertIn(("L2.ESC.BLANKET_SUPPRESSION", "edited.py"), stdin_keys)
            self.assertIn(("DOC-LINK-001", "docs/guide.md"), stdin_keys)
            self.assertNotIn(("L2.ESC.BLANKET_SUPPRESSION", "untouched.py"), stdin_keys)

            empty_stdin_proc = subprocess.run(
                [*base_cmd, "--files-from", "-"],
                input="",
                capture_output=True,
                text=True,
                encoding="utf-8",
            )
            self.assertEqual(empty_stdin_proc.returncode, 1, empty_stdin_proc.stderr)
            empty_data = json.loads(empty_stdin_proc.stdout)
            empty_keys = {(f["rule_id"], f["path"]) for f in empty_data["findings"]}
            self.assertIn(("DOC-LINK-001", "docs/guide.md"), empty_keys)
            self.assertNotIn(("L2.ESC.BLANKET_SUPPRESSION", "edited.py"), empty_keys)
            self.assertNotIn(("L2.ESC.BLANKET_SUPPRESSION", "untouched.py"), empty_keys)

            list_file = Path(tmp) / "changed.txt"
            list_file.write_text("edited.py\n", encoding="utf-8")
            file_proc = subprocess.run(
                [*base_cmd, "--files-from", str(list_file)],
                capture_output=True,
                text=True,
                encoding="utf-8",
            )
            self.assertEqual(file_proc.returncode, 1, file_proc.stderr)
            file_data = json.loads(file_proc.stdout)
            file_keys = {(f["rule_id"], f["path"]) for f in file_data["findings"]}
            self.assertIn(("L2.ESC.BLANKET_SUPPRESSION", "edited.py"), file_keys)
            self.assertNotIn(("L2.ESC.BLANKET_SUPPRESSION", "untouched.py"), file_keys)

            missing_proc = subprocess.run(
                [*base_cmd, "--files-from", str(Path(tmp) / "no-such-list.txt")],
                capture_output=True,
                text=True,
                encoding="utf-8",
            )
            self.assertEqual(missing_proc.returncode, 2)


if __name__ == "__main__":
    unittest.main()
