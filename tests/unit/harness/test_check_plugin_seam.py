"""Seam 3 tests for CheckContext scan caches and CheckPlugin hooks."""

from __future__ import annotations

import ast
import sys
import tempfile
import tokenize
import unittest
from pathlib import Path
from typing import Any, Callable
from unittest.mock import patch

ENGINE_ROOT = Path(__file__).resolve().parents[3]
if str(ENGINE_ROOT) not in sys.path:
    sys.path.insert(0, str(ENGINE_ROOT))

from harness.core.config import load_config
from harness.core.layer2_static.adapters.dead_code import (
    DeadCodeKnipCheck,
    DeadCodeVultureCheck,
)
from harness.core.layer2_static.builtins.comments_slop import CommentsSlopCheck
from harness.core.layer2_static.builtins.doc_evidence import DocEvidenceCheck
from harness.core.layer2_static.builtins.escape_hatches import EscapeHatchCheck
from harness.core.layer2_static.builtins.markdown_links import MarkdownLinksCheck
from harness.core.layer2_static.builtins.secrets_hygiene import SecretLiteralCheck
from harness.core.runner import (
    DEFAULT_PLUGIN_PACKAGES,
    discover_checks,
    run_checks,
    run_layers,
)
from harness.core.schema import (
    CheckContext,
    FileScope,
    Finding,
    HarnessConfig,
    Layer,
    ProjectConfig,
    RiskTier,
    Scope,
)

TURBO_LAYER = ENGINE_ROOT / "guardrail" / "turbo-layer.yaml"


def _minimal_config() -> HarnessConfig:
    return HarnessConfig(
        schema_version=1,
        project=ProjectConfig(name="seam-test"),
    )


class TestCheckContextScanCaches(unittest.TestCase):
    def test_check_context_caches_file_reads_and_comment_scans_across_builtins(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "src").mkdir()
            py_file = root / "src" / "sample.py"
            ts_file = root / "src" / "sample.ts"
            py_file.write_text("x = 1  # noqa\n# TODO: missing ticket\n", encoding="utf-8")
            ts_file.write_text("// @ts-ignore\n// TODO: missing ticket\nconst x = 1;\n", encoding="utf-8")

            ctx = CheckContext(repo_root=root, config=_minimal_config(), mode="full", scope="code")
            read_paths: list[str] = []
            orig_read_bytes = Path.read_bytes

            def spy_read_bytes(self_p: Path) -> bytes:
                read_paths.append(self_p.name)
                return orig_read_bytes(self_p)

            tokenize_calls = 0
            orig_generate_tokens = tokenize.generate_tokens

            def spy_generate_tokens(*args: Any, **kwargs: Any) -> Any:
                nonlocal tokenize_calls
                tokenize_calls += 1
                return orig_generate_tokens(*args, **kwargs)

            with (
                patch.object(Path, "read_bytes", spy_read_bytes),
                patch.object(tokenize, "generate_tokens", spy_generate_tokens),
            ):
                sec_findings = SecretLiteralCheck().run(ctx)
                esc_findings = EscapeHatchCheck().run(ctx)
                slop_findings = CommentsSlopCheck().run(ctx)

            self.assertEqual(sec_findings, [])
            self.assertEqual({f.rule_id for f in esc_findings}, {"L2.ESC.BLANKET_SUPPRESSION", "L2.ESC.UNAPPROVED_SUPPRESSION"})
            self.assertEqual({f.rule_id for f in slop_findings}, {"L2.SLOP.BARE_TODO"})
            self.assertEqual(read_paths.count("sample.py"), 1)
            self.assertEqual(read_paths.count("sample.ts"), 1)
            self.assertEqual(tokenize_calls, 1)

            cached_py = ctx.read_cached_text("src/sample.py", py_file)
            self.assertIsNotNone(cached_py)
            assert cached_py is not None
            py_comments, _ = ctx.extract_python_comments("src/sample.py", cached_py, need_code=False)
            self.assertEqual(len(py_comments), 2)
            ts_comments, _ = ctx.extract_jsts_comments_and_code("src/sample.ts", ts_file.read_text(encoding="utf-8"))
            self.assertEqual(len(ts_comments), 2)

    def test_check_context_reusing_same_plugin_invalidates_stale_cache(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "src").mkdir()
            py_file = root / "src" / "mutable.py"
            py_file.write_text("x = 1\n", encoding="utf-8")

            ctx = CheckContext(repo_root=root, config=_minimal_config(), mode="full", scope="code")
            self.assertEqual(CommentsSlopCheck().run(ctx), [])

            py_file.write_text("# TODO: added later\nx = 1\n", encoding="utf-8")
            findings = CommentsSlopCheck().run(ctx)
            self.assertEqual([f.rule_id for f in findings], ["L2.SLOP.BARE_TODO"])

    def test_builtin_checks_have_no_cross_module_cache_imports(self) -> None:
        builtins_dir = ENGINE_ROOT / "harness" / "core" / "layer2_static" / "builtins"
        for filename, forbidden in (
            ("comments_slop.py", {"secrets_hygiene", "escape_hatches"}),
            ("escape_hatches.py", {"secrets_hygiene"}),
        ):
            tree = ast.parse((builtins_dir / filename).read_text(encoding="utf-8"))
            imported_modules: set[str] = set()
            for node in ast.walk(tree):
                if isinstance(node, ast.ImportFrom) and node.module:
                    imported_modules.add(node.module)
                elif isinstance(node, ast.Import):
                    for alias in node.names:
                        imported_modules.add(alias.name)
            for mod in imported_modules:
                for banned in forbidden:
                    self.assertNotIn(
                        banned,
                        mod,
                        msg=f"{filename} must not import sibling module {banned!r} (got {mod!r})",
                    )


class _ScopedKeyCustomPlugin:
    id: str = "custom.scoped_key"
    layer: Layer = "L2_STATIC"
    scope: Scope = "code"
    fast: bool = True
    file_scope: FileScope = "file_scoped"

    def __init__(self) -> None:
        self.calls: int = 0

    def effective_config_key(self, config: HarnessConfig, risk_tier: RiskTier) -> Any:
        return config.layer2_static.get("custom_section")

    def run(self, ctx: CheckContext) -> list[Finding]:
        self.calls += 1
        return []


class _LegacyNoKeyPlugin:
    id: str = "custom.legacy_no_key"
    layer: Layer = "L2_STATIC"
    scope: Scope = "code"
    fast: bool = True
    file_scope: FileScope = "repo_wide"

    def __init__(self) -> None:
        self.calls: int = 0

    def run(self, ctx: CheckContext) -> list[Finding]:
        self.calls += 1
        return []


class _SupersetProjectingPlugin:
    id: str = "custom.superset_projecting"
    layer: Layer = "L2_STATIC"
    scope: Scope = "code"
    fast: bool = True
    file_scope: FileScope = "file_scoped"

    def __init__(self) -> None:
        self.calls: int = 0

    def effective_config_key(self, config: HarnessConfig, risk_tier: RiskTier) -> Any:
        sec = config.layer2_static.get("custom_superset", {})
        return {"strict_extra": bool(isinstance(sec, dict) and sec.get("strict_extra"))}

    def project_cached_findings(
        self,
        config: HarnessConfig,
        risk_tier: RiskTier,
        lookup: Callable[[Any], list[Finding] | None],
    ) -> list[Finding] | None:
        if self.effective_config_key(config, risk_tier)["strict_extra"]:
            return None
        superset = lookup({"strict_extra": True})
        if superset is None:
            return None
        return [f for f in superset if f.rule_id != "CUSTOM.EXTRA"]

    def run(self, ctx: CheckContext) -> list[Finding]:
        self.calls += 1
        findings = [
            Finding(
                rule_id="CUSTOM.BASE",
                layer="L2_STATIC",
                scope="code",
                severity="error",
                path="a.py",
                line=1,
                message="Base finding.",
                fix_hint="Fix base finding.",
            )
        ]
        if self.effective_config_key(ctx.config, ctx.risk_tier)["strict_extra"]:
            findings.append(
                Finding(
                    rule_id="CUSTOM.EXTRA",
                    layer="L2_STATIC",
                    scope="code",
                    severity="error",
                    path="a.py",
                    line=2,
                    message="Strict-only finding.",
                    fix_hint="Fix strict finding.",
                )
            )
        return findings


class TestCheckPluginEffectiveConfigSeam(unittest.TestCase):
    def test_every_builtin_plugin_declares_effective_config_key(self) -> None:
        cfg = load_config(ENGINE_ROOT, config_path=TURBO_LAYER, config_root=ENGINE_ROOT)
        plugins = discover_checks(
            ENGINE_ROOT,
            cfg,
            packages=DEFAULT_PLUGIN_PACKAGES,
            project_rules_dir=ENGINE_ROOT / "nonexistent-project-rules",
        )
        self.assertGreaterEqual(len(plugins), 20)
        for plugin in plugins:
            hook = getattr(plugin, "effective_config_key", None)
            self.assertTrue(
                callable(hook),
                msg=f"Built-in plugin {plugin.id!r} must define effective_config_key(config, risk_tier)",
            )

    def test_custom_plugin_effective_config_key_governs_run_layers_deduplication(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            plugin = _ScopedKeyCustomPlugin()
            cfg_a = HarnessConfig(
                schema_version=1,
                project=ProjectConfig(name="a"),
                layer1_arch={"banned_patterns": [{"id": "X", "regex": "FOO"}]},
                layer2_static={"custom_section": {"mode": "v1"}},
            )
            cfg_b = HarnessConfig(
                schema_version=1,
                project=ProjectConfig(name="b"),
                layer1_arch={"banned_patterns": []},
                layer2_static={"custom_section": {"mode": "v1"}},
            )
            run_layers(root, [("a", cfg_a), ("b", cfg_b)], plugins=[plugin], changed_files=())
            self.assertEqual(plugin.calls, 1)

            plugin2 = _ScopedKeyCustomPlugin()
            cfg_c = HarnessConfig(
                schema_version=1,
                project=ProjectConfig(name="c"),
                layer2_static={"custom_section": {"mode": "v2"}},
            )
            run_layers(root, [("a", cfg_a), ("c", cfg_c)], plugins=[plugin2], changed_files=())
            self.assertEqual(plugin2.calls, 2)

    def test_legacy_plugin_without_effective_config_key_falls_back_to_full_config(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            plugin = _LegacyNoKeyPlugin()
            cfg_a = HarnessConfig(
                schema_version=1,
                project=ProjectConfig(name="a"),
                layer1_arch={"banned_patterns": [{"id": "X", "regex": "FOO"}]},
            )
            cfg_b = HarnessConfig(
                schema_version=1,
                project=ProjectConfig(name="b"),
                layer1_arch={"banned_patterns": []},
            )
            run_layers(root, [("a", cfg_a), ("b", cfg_b)], plugins=[plugin], changed_files=())
            self.assertEqual(plugin.calls, 2)

    def test_custom_plugin_project_cached_findings_projects_from_superset_run(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            plugin = _SupersetProjectingPlugin()
            cfg_strict = HarnessConfig(
                schema_version=1,
                project=ProjectConfig(name="strict"),
                layer2_static={"custom_superset": {"strict_extra": True}},
            )
            cfg_relaxed = HarnessConfig(
                schema_version=1,
                project=ProjectConfig(name="relaxed"),
                layer2_static={"custom_superset": {"strict_extra": False}},
            )
            results = run_layers(
                root,
                [("strict", cfg_strict), ("relaxed", cfg_relaxed)],
                plugins=[plugin],
                changed_files=(),
            )
            self.assertEqual(plugin.calls, 1)
            self.assertEqual([f.rule_id for f in results["strict"].findings], ["CUSTOM.BASE", "CUSTOM.EXTRA"])
            self.assertEqual([f.rule_id for f in results["relaxed"].findings], ["CUSTOM.BASE"])


class _DiffPredicateCustomPlugin:
    id: str = "custom.diff_predicate"
    layer: Layer = "L2_STATIC"
    scope: Scope = "code"
    fast: bool = True
    file_scope: FileScope = "repo_wide"

    def __init__(self) -> None:
        self.calls: int = 0

    def is_diff_relevant(self, ctx: CheckContext) -> bool:
        if ctx.diff_files is None or ctx.diff_deleted is None:
            return True
        return any(p.endswith(".sql") for p in (*ctx.diff_files, *ctx.diff_deleted))

    def run(self, ctx: CheckContext) -> list[Finding]:
        self.calls += 1
        return []


class TestCheckPluginDiffRelevanceSeam(unittest.TestCase):
    def test_runner_skips_plugin_run_when_is_diff_relevant_returns_false(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cfg = _minimal_config()

            plugin_skip = _DiffPredicateCustomPlugin()
            res_skip = run_checks(
                root,
                cfg,
                plugins=[plugin_skip],
                scope_files=["docs/readme.md"],
                diff_modified_existing=[],
                diff_deleted=[],
                changed_files=(),
            )
            self.assertEqual(plugin_skip.calls, 0)
            self.assertIn(plugin_skip.id, res_skip.checks_run)

            plugin_run = _DiffPredicateCustomPlugin()
            run_layers(
                root,
                [("turbo", cfg), ("repo", cfg)],
                plugins=[plugin_run],
                scope_files=["queries/report.sql"],
                diff_modified_existing=["queries/report.sql"],
                diff_deleted=[],
                changed_files=(),
            )
            self.assertEqual(plugin_run.calls, 1)

            plugin_skip_layers = _DiffPredicateCustomPlugin()
            run_layers(
                root,
                [("turbo", cfg), ("repo", cfg)],
                plugins=[plugin_skip_layers],
                scope_files=["docs/readme.md"],
                diff_modified_existing=[],
                diff_deleted=[],
                changed_files=(),
            )
            self.assertEqual(plugin_skip_layers.calls, 0)

    def test_builtin_diff_relevant_predicates_cover_vulture_knip_doc_evidence_and_markdown_links(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "docs" / "reports").mkdir(parents=True)
            (root / "docs" / "reports" / "01-report.md").write_text("# Report\n", encoding="utf-8")
            (root / "docs" / "guide.md").write_text("# Guide\n", encoding="utf-8")
            (root / "src").mkdir()
            (root / "src" / "app.py").write_text("x = 1\n", encoding="utf-8")
            cfg = load_config(root, config_path=TURBO_LAYER, config_root=ENGINE_ROOT)

            docs_only_add = CheckContext(
                repo_root=root,
                config=cfg,
                diff_files=("docs/guide.md",),
                diff_modified_existing=(),
                diff_deleted=(),
            )
            code_only_add = CheckContext(
                repo_root=root,
                config=cfg,
                diff_files=("src/app.py",),
                diff_modified_existing=(),
                diff_deleted=(),
            )
            ts_touch = CheckContext(
                repo_root=root,
                config=cfg,
                diff_files=("src/app.ts",),
                diff_modified_existing=(),
                diff_deleted=(),
            )
            report_add = CheckContext(
                repo_root=root,
                config=cfg,
                diff_files=("docs/reports/01-report.md",),
                diff_modified_existing=(),
                diff_deleted=(),
            )
            code_deleted = CheckContext(
                repo_root=root,
                config=cfg,
                diff_files=(),
                diff_modified_existing=(),
                diff_deleted=("src/old.py",),
            )

            vulture = DeadCodeVultureCheck()
            knip = DeadCodeKnipCheck()
            doc_ev = DocEvidenceCheck()
            md_links = MarkdownLinksCheck()

            self.assertFalse(vulture.is_diff_relevant(docs_only_add))
            self.assertTrue(vulture.is_diff_relevant(code_only_add))
            self.assertTrue(vulture.is_diff_relevant(code_deleted))

            self.assertFalse(knip.is_diff_relevant(code_only_add))
            self.assertTrue(knip.is_diff_relevant(ts_touch))

            self.assertFalse(doc_ev.is_diff_relevant(code_only_add))
            self.assertTrue(doc_ev.is_diff_relevant(report_add))

            self.assertFalse(md_links.is_diff_relevant(code_only_add))
            self.assertTrue(md_links.is_diff_relevant(docs_only_add))
            self.assertTrue(md_links.is_diff_relevant(code_deleted))


if __name__ == "__main__":
    unittest.main()
