"""Unit tests for Layer 2 markdown_links builtin checks (Ticket 02)."""

from __future__ import annotations

import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from harness.core.config import load_config
from harness.core.layer2_static.builtins.markdown_links import (
    CHECKS,
    MarkdownLinksCheck,
    github_heading_slug,
)
from harness.core.runner import discover_checks, run_checks
from harness.core.schema import CheckPlugin

REPO_ROOT = Path(__file__).resolve().parents[3]  # engine root (this repo)
TARGET_REPO = REPO_ROOT / "tests" / "fixtures" / "target_repo"  # stand-in target repo owning harness.yaml


def _write(root: Path, rel: str, content: str) -> Path:
    target = root / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8", newline="\n")
    return target


def _links_harness_yaml() -> str:
    return (
        "schema_version: 1\n"
        "project:\n"
        "  name: demo-links\n"
        "layer2_static:\n"
        "  markdown_links:\n"
        '    roots: ["docs", "README.md"]\n'
        "    require_relative_links: true\n"
        "    verify_backticked_repo_paths: true\n"
    )


class TestMarkdownLinksBuiltin(unittest.TestCase):
    def test_plugin_protocol_discovery_and_stdlib_only(self) -> None:
        self.assertEqual(len(CHECKS), 1)
        plugin = CHECKS[0]
        self.assertIsInstance(plugin, CheckPlugin)
        self.assertEqual(plugin.id, "l2.markdown_links")
        self.assertEqual(plugin.layer, "L2_STATIC")
        self.assertEqual(plugin.scope, "docs")
        self.assertTrue(plugin.fast)

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            _write(root, "harness.yaml", _links_harness_yaml())
            with patch.dict(sys.modules, {"yaml": None}):
                cfg = load_config(root)
                discovered = discover_checks(
                    root,
                    cfg,
                    packages=("harness.core.layer2_static.builtins",),
                    project_rules_dir=root / "no_rules",
                )
                self.assertIn("l2.markdown_links", [p.id for p in discovered])

    def test_unicode_heading_slug_matches_github_rules(self) -> None:
        self.assertEqual(
            github_heading_slug("Số đo ở khách (customer — không phải lab)"),
            "số-đo-ở-khách-customer--không-phải-lab",
        )
        self.assertEqual(
            github_heading_slug("Ước lượng (không phải kết quả đo)"),
            "ước-lượng-không-phải-kết-quả-đo",
        )

    def test_relative_links_and_heading_anchors_pass_and_fail(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            _write(root, "harness.yaml", _links_harness_yaml())
            _write(
                root,
                "docs/research/target.md",
                (
                    "# Research Target\n\n"
                    "## Details\n\n"
                    "First.\n\n"
                    "## Details\n\n"
                    "Second.\n\n"
                    "## Số đo ở khách (customer — không phải lab)\n\n"
                    "Notes.\n"
                ),
            )
            _write(
                root,
                "docs/design/index.md",
                (
                    "# Design Index\n\n"
                    "## Overview\n\n"
                    "- Good same-file: [ov](#overview)\n"
                    "- Good relative file: [target](../research/target.md)\n"
                    "- Good cross-file anchor: [dup](../research/target.md#details-1)\n"
                    "- Good Unicode anchor: [vn](../research/target.md#số-đo-ở-khách-customer--không-phải-lab)\n"
                    "- Good external: [web](https://example.com/missing#nope)\n"
                    "- Good inline code ignored: `[fake](../research/no.md)`\n"
                    "- Bad file: [missing](../research/missing.md)\n"
                    "- Bad same-file anchor: [nope](#missing-heading)\n"
                    "- Bad cross-file anchor: [nope2](../research/target.md#no-such-anchor)\n\n"
                    "```markdown\n"
                    "[ignored in fence](../research/does-not-exist.md#bad)\n"
                    "```\n"
                ),
            )
            cfg = load_config(root)
            res = run_checks(root, cfg, mode="full", scope="docs", tier=2, plugins=[MarkdownLinksCheck()])
            got = [(f.rule_id, f.line) for f in res.findings]
            self.assertEqual(
                got,
                [("DOC-LINK-001", 11), ("DOC-LINK-002", 12), ("DOC-LINK-002", 13)],
                [(f.rule_id, f.line, f.message) for f in res.findings],
            )

    def test_backticked_repo_paths_and_line_ranges(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            _write(root, "harness.yaml", _links_harness_yaml())
            _write(root, "src/pkg/real.py", "a = 1\nb = 2\nc = 3\n")
            _write(root, "scripts/ok.py", "print('ok')\n")
            _write(root, "verify/runs/run1/out.json", "{}\n")
            _write(
                root,
                "README.md",
                (
                    "# Readme\n\n"
                    "- Exists: `src/pkg/real.py`, `src/pkg/real.py:1-3`, `scripts/ok.py`, `verify/runs/run1/out.json`\n"
                    "- Wildcards ignored: `docs/reports/*`, `docs/assets/<doc>/…`, `verify/runs/2026-*`\n"
                    "- Missing src: `src/pkg/ghost.py`\n"
                    "- Missing docs: `docs/research/999-missing.md`\n"
                    "- Missing run: `verify/runs/ghost/report.html`\n"
                    "- Out of bounds line range: `src/pkg/real.py:1-99`\n"
                ),
            )
            cfg = load_config(root)
            res = run_checks(root, cfg, mode="full", scope="docs", tier=2, plugins=[MarkdownLinksCheck()])
            got = [(f.rule_id, f.line) for f in res.findings]
            self.assertEqual(
                got,
                [
                    ("DOC-LINK-003", 5),
                    ("DOC-LINK-003", 6),
                    ("DOC-LINK-003", 7),
                    ("DOC-LINK-003", 8),
                ],
                [(f.rule_id, f.line, f.message) for f in res.findings],
            )

    def test_absolute_local_paths_rejected_outside_fences(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            _write(root, "harness.yaml", _links_harness_yaml())
            _write(
                root,
                "docs/notes.md",
                (
                    "# Notes\n\n"
                    "- Bad file URL: [local](file:///C:/Users/alice/report.md)\n"
                    "- Bad Windows backslash: see `C:\\Users\\alice\\data.csv`\n"
                    "- Bad Windows forward slash: raw `F:/fma-wt-7238/out.json`\n"
                    "- Bad Unix home: `/Users/alice/project/foo.md`\n"
                    "- Good relative link: [self](notes.md)\n\n"
                    "```powershell\n"
                    "cd C:\\Users\\alice\\repo\n"
                    "```\n"
                ),
            )
            cfg = load_config(root)
            res = run_checks(root, cfg, mode="full", scope="docs", tier=2, plugins=[MarkdownLinksCheck()])
            got = [(f.rule_id, f.line) for f in res.findings]
            self.assertEqual(
                got,
                [
                    ("DOC-LINK-004", 3),
                    ("DOC-LINK-004", 4),
                    ("DOC-LINK-004", 5),
                    ("DOC-LINK-004", 6),
                ],
                [(f.rule_id, f.line, f.message) for f in res.findings],
            )

    def test_changed_only_limits_scanned_markdown_files(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            _write(root, "harness.yaml", _links_harness_yaml())
            _write(root, "docs/clean.md", "# Clean\n\nAll good.\n")
            _write(root, "docs/broken.md", "# Broken\n\n[missing](nope.md)\n")
            cfg = load_config(root)

            res_clean = run_checks(
                root,
                cfg,
                mode="full",
                scope="docs",
                tier=2,
                changed_only=True,
                changed_files=("docs/clean.md",),
                plugins=[MarkdownLinksCheck()],
            )
            self.assertTrue(res_clean.passed, res_clean.findings)

            res_broken = run_checks(
                root,
                cfg,
                mode="full",
                scope="docs",
                tier=2,
                changed_only=True,
                changed_files=("docs/broken.md",),
                plugins=[MarkdownLinksCheck()],
            )
            self.assertFalse(res_broken.passed)
            self.assertEqual([(f.rule_id, f.path) for f in res_broken.findings], [("DOC-LINK-001", "docs/broken.md")])

    def test_emoji_variation_selector_and_cf_chars_in_heading_slug(self) -> None:
        self.assertEqual(
            github_heading_slug("⚠️ 2026-09-17 — warning"),
            "-2026-09-17--warning",
        )
        self.assertEqual(github_heading_slug("A\u200dB\ufe0eC\ufe0f"), "abc")

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            _write(root, "harness.yaml", _links_harness_yaml())
            _write(root, "docs/target.md", "# Target\n\n## ⚠️ 2026-09-17 — warning\n")
            _write(
                root,
                "docs/index.md",
                "# Index\n\n- Valid emoji anchor: [w](target.md#-2026-09-17--warning)\n",
            )
            cfg = load_config(root)
            res = run_checks(root, cfg, mode="full", scope="docs", tier=2, plugins=[MarkdownLinksCheck()])
            self.assertEqual(res.findings, ())

    def test_inline_triple_backticks_balanced_parens_nested_images_and_abs_dedup(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            _write(root, "harness.yaml", _links_harness_yaml())
            _write(root, "docs/foo_(bar).md", "# Parens\n")
            _write(root, "docs/pic.png", "PNG")
            _write(
                root,
                "docs/index.md",
                (
                    "# Index\n\n"
                    "```inline``` starts the line.\n"
                    "Broken after inline backticks: [missing](../nope.md)\n"
                    "Valid balanced parens: [p](foo_(bar).md)\n"
                    "Broken balanced parens: [p2](missing_(bar).md)\n"
                    "Nested image valid-img broken-link: [![ok](pic.png)](missing.md)\n"
                    "Nested image both broken: [![bad](nope.png)](missing2.md)\n"
                    "Lowercase unix home: see /users/alice/secret.csv\n"
                    "Angle-bracket file URL with spaces: [doc](<file:///C:/My Folder/report.md>)\n"
                ),
            )
            cfg = load_config(root)
            res = run_checks(root, cfg, mode="full", scope="docs", tier=2, plugins=[MarkdownLinksCheck()])
            got = [(f.rule_id, f.line) for f in res.findings]
            self.assertEqual(
                got,
                [
                    ("DOC-LINK-001", 4),
                    ("DOC-LINK-001", 6),
                    ("DOC-LINK-001", 7),
                    ("DOC-LINK-001", 8),
                    ("DOC-LINK-001", 8),
                    ("DOC-LINK-004", 9),
                    ("DOC-LINK-004", 10),
                ],
                [(f.rule_id, f.line, f.message) for f in res.findings],
            )

    def test_reads_long_windows_paths_consistently_without_dropping_findings(self) -> None:
        tmp = tempfile.mkdtemp()
        try:
            root = Path(tmp)
            _write(root, "harness.yaml", _links_harness_yaml())
            deep_dir = root / "docs" / ("a" * 80) / ("b" * 80) / ("c" * 80)
            deep_md = deep_dir / "parity-stage1-report.md"
            fs_dir = f"\\\\?\\{os.path.abspath(str(deep_dir))}" if os.name == "nt" else str(deep_dir)
            fs_file = f"\\\\?\\{os.path.abspath(str(deep_md))}" if os.name == "nt" else str(deep_md)
            os.makedirs(fs_dir, exist_ok=True)
            with open(fs_file, "w", encoding="utf-8", newline="\n") as handle:
                handle.write("# Report\n\nSee F:\\130-impl-notes\\parity\\ for logs.\n")

            cfg = load_config(root)
            res = run_checks(root, cfg, mode="full", scope="docs", tier=2, plugins=[MarkdownLinksCheck()])
            self.assertEqual([(f.rule_id, f.line) for f in res.findings], [("DOC-LINK-004", 3)])
        finally:
            rm_target = f"\\\\?\\{os.path.abspath(tmp)}" if os.name == "nt" else tmp
            shutil.rmtree(rm_target, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
