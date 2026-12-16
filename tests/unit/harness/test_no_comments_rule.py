"""The no-comments rule: `comments_slop.forbid_comments` flags comments, and Turbo's own code obeys it."""

from __future__ import annotations

import shutil
import subprocess
import sys
import tempfile
import unittest
from fnmatch import fnmatch
from pathlib import Path

ENGINE_ROOT = Path(__file__).resolve().parents[3]
if str(ENGINE_ROOT) not in sys.path:
    sys.path.insert(0, str(ENGINE_ROOT))

from harness.core.config import load_config
from harness.core.layer2_static.builtins.comments_slop import CommentsSlopCheck
from harness.core.schema import CheckContext, HarnessConfig, ProjectConfig

RULE = "L2.COMMENT.FORBIDDEN"
TURBO_LAYER = ENGINE_ROOT / "guardrail" / "turbo-layer.yaml"

TURBO_OWNED_GLOBS = (
    "src/*",
    "test/*",
    "vitest.config.ts",
    "harness/core/scan_cache.py",
    "harness/core/turbo_hook.py",
    "harness/core/turbo_layers.py",
    "harness/core/layer2_static/adapters/dead_code.py",
    "harness/validate_run_record.py",
    "tests/unit/harness/test_check_plugin_seam.py",
    "tests/unit/harness/test_turbo_hook.py",
    "tests/unit/harness/test_hook_corpus.py",
    "tests/unit/harness/hook_corpus.py",
    "tests/unit/harness/test_two_layer_guardrail.py",
    "tests/unit/harness/test_task_run_record.py",
    "tests/unit/harness/test_engine_relocation.py",
    "tests/unit/harness/test_no_comments_rule.py",
    "tests/unit/harness/test_changed_files_scope.py",
    "tests/unit/harness/test_dead_code.py",
)
CODE_SUFFIXES = {".py", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"}


def _run(files: dict[str, str], *, comments_slop: dict[str, object] | None = None) -> list[tuple[str, int, str]]:
    config = HarnessConfig(
        schema_version=1,
        project=ProjectConfig(name="no-comments"),
        layer2_static={"comments_slop": comments_slop if comments_slop is not None else {"forbid_comments": True}},
    )
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        for rel, text in files.items():
            path = root / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text, encoding="utf-8", newline="\n")
        findings = CommentsSlopCheck().run(CheckContext(repo_root=root, config=config, mode="full", scope="code"))
    return sorted((f.path, f.line, f.rule_id) for f in findings)


def _forbidden(files: dict[str, str]) -> list[tuple[str, int]]:
    return [(path, line) for path, line, rule in _run(files) if rule == RULE]


class TestPythonForbidden(unittest.TestCase):
    def test_standalone_and_trailing_comments_are_flagged_once_each(self) -> None:
        source = "x = 1  # trailing\n# standalone\ny = 2\n"
        self.assertEqual(_forbidden({"a.py": source}), [("a.py", 1), ("a.py", 2)])

    def test_finding_carries_the_fix_hint(self) -> None:
        config = HarnessConfig(
            schema_version=1,
            project=ProjectConfig(name="p"),
            layer2_static={"comments_slop": {"forbid_comments": True}},
        )
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / "a.py").write_text("# why\nx = 1\n", encoding="utf-8")
            findings = CommentsSlopCheck().run(CheckContext(repo_root=Path(tmp), config=config, mode="full", scope="code"))
        finding = next(f for f in findings if f.rule_id == RULE)
        self.assertEqual(finding.severity, "error")
        self.assertIn("delete", finding.fix_hint.lower())
        self.assertIn("name, type, test or check", finding.fix_hint)

    def test_hash_inside_strings_is_not_a_comment(self) -> None:
        source = 'a = "# not"\nb = \'# not\'\nc = """\n# inside docstring\n"""\nd = f"{a}#x"\n'
        self.assertEqual(_forbidden({"a.py": source}), [])

    def test_docstrings_are_never_flagged(self) -> None:
        source = '"""Module doc."""\n\n\ndef f() -> None:\n    """Function doc."""\n'
        self.assertEqual(_forbidden({"a.py": source}), [])

    def test_tool_directives_are_allowed(self) -> None:
        source = (
            "import os  # noqa: F401\n"
            "x: int = 'a'  # type: ignore[assignment]\n"
            "y = 1  # pragma: no cover\n"
            "# fmt: off\n"
            "# pyright: basic\n"
            "# mypy: ignore-errors\n"
            "z = 2\n"
        )
        self.assertEqual(_forbidden({"a.py": source}), [])

    def test_shebang_and_encoding_cookie_are_allowed(self) -> None:
        self.assertEqual(_forbidden({"a.py": "#!/usr/bin/env python\n# -*- coding: utf-8 -*-\nx = 1\n"}), [])
        self.assertEqual(_forbidden({"a.py": "x = 1\ny = 2\n# -*- coding: utf-8 -*-\n"}), [("a.py", 3)])
        self.assertEqual(_forbidden({"a.py": "x = 1\n#!/usr/bin/env python\n"}), [("a.py", 2)])

    def test_license_header_is_allowed_only_as_the_first_block(self) -> None:
        header = "# Copyright 2026 Someone\n# Licensed under MIT\n\nx = 1\n"
        self.assertEqual(_forbidden({"a.py": header}), [])
        self.assertEqual(_forbidden({"a.py": "x = 1\n# Copyright 2026 Someone\n"}), [("a.py", 2)])
        self.assertEqual(_forbidden({"a.py": "# just a note\n# License is mentioned later\nx = 1\n"}), [])
        self.assertEqual(_forbidden({"a.py": "# just a note\nx = 1\n"}), [("a.py", 1)])

    def test_ticketed_todo_is_allowed_and_bare_todo_is_left_to_the_existing_rule(self) -> None:
        source = "# TODO(AB#7842): tracked\n# FIXME(#12): tracked\n# TODO: bare\nx = 1\n"
        rules = _run({"a.py": source})
        self.assertEqual([r for r in rules if r[2] == RULE], [])
        self.assertEqual([r for r in rules if r[2] == "L2.SLOP.BARE_TODO"], [("a.py", 3, "L2.SLOP.BARE_TODO")])

    def test_pyi_files_are_covered_and_other_types_are_not(self) -> None:
        files = {"a.pyi": "# note\nx: int\n", "a.yaml": "# note\nk: 1\n", "a.md": "<!-- note -->\n# Heading\n", "a.sql": "-- note\nselect 1;\n"}
        self.assertEqual(_forbidden(files), [("a.pyi", 1)])


class TestJsTsForbidden(unittest.TestCase):
    def test_line_and_block_comments_are_flagged_once_each(self) -> None:
        source = "const a = 1; // trailing\n// standalone\n/* block\n   spanning */\nconst b = 2;\n"
        self.assertEqual(_forbidden({"a.ts": source}), [("a.ts", 1), ("a.ts", 2), ("a.ts", 3)])

    def test_every_js_ts_extension_is_covered(self) -> None:
        files = {f"a{ext}": "// note\n" for ext in (".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs")}
        self.assertEqual(sorted(p for p, _ in _forbidden(files)), sorted(files))

    def test_comment_markers_inside_strings_templates_and_regexes_are_not_comments(self) -> None:
        source = "\n".join(
            [
                "const a = 'http://x.test';",
                'const b = "// nope /* nope */";',
                "const c = `// nope ${a} /* nope */`;",
                "const d = `outer ${`inner // nope`} // still nope`;",
                "const e = `x ${ { k: '//' }.k } y`;",
                "const f = /\\/\\/ not/.test(a);",
                "const g = a / 2 / 3;",
                "const h = '\\'// still string';",
                "",
            ]
        )
        self.assertEqual(_forbidden({"a.ts": source}), [])

    def test_a_comment_after_a_template_is_found_on_the_right_line(self) -> None:
        source = "const a = `line1\nline2 ${1}`;\n// real\n"
        self.assertEqual(_forbidden({"a.ts": source}), [("a.ts", 3)])

    def test_tool_directives_are_allowed(self) -> None:
        source = "\n".join(
            [
                "/// <reference types=\"node\" />",
                "// eslint-disable-next-line no-console",
                "/* eslint-disable no-console */",
                "// @ts-expect-error because",
                "// @ts-ignore",
                "// prettier-ignore",
                "/* istanbul ignore next */",
                "// biome-ignore lint/style: reason",
                "const a = 1;",
                "",
            ]
        )
        self.assertEqual(_forbidden({"a.ts": source}), [])

    def test_shebang_line_is_not_a_comment(self) -> None:
        self.assertEqual(_forbidden({"a.mjs": "#!/usr/bin/env node\nconst a = 1;\n"}), [])
        self.assertEqual(_forbidden({"a.mjs": "#!/usr/bin/env node\n// note\n"}), [("a.mjs", 2)])

    def test_license_header_is_allowed_only_as_the_first_block(self) -> None:
        self.assertEqual(_forbidden({"a.ts": "/*\n * Copyright 2026\n */\nconst a = 1;\n"}), [])
        self.assertEqual(_forbidden({"a.ts": "// License: MIT\n// SPDX\nconst a = 1;\n"}), [])
        self.assertEqual(_forbidden({"a.ts": "const a = 1;\n// Copyright\n"}), [("a.ts", 2)])
        self.assertEqual(_forbidden({"a.ts": "// note\nconst a = 1;\n"}), [("a.ts", 1)])

    def test_ticketed_todo_is_allowed_and_bare_todo_is_left_to_the_existing_rule(self) -> None:
        rules = _run({"a.ts": "// TODO(GH#5): tracked\n// TODO: bare\nconst a = 1;\n"})
        self.assertEqual([r for r in rules if r[2] == RULE], [])
        self.assertEqual([r for r in rules if r[2] == "L2.SLOP.BARE_TODO"], [("a.ts", 2, "L2.SLOP.BARE_TODO")])

    def test_doc_comment_on_exported_declaration_is_allowed(self) -> None:
        source = "\n".join(
            [
                "/** Exported function. */",
                "export function f(): void {}",
                "",
                "/**",
                " * Exported const.",
                " */",
                "export const c = 1;",
                "",
                "/** Not exported. */",
                "function g(): void {}",
                "",
                "/* plain block before export */",
                "export const d = 2;",
                "",
                "// line comment before export",
                "export const e = 3;",
                "",
            ]
        )
        self.assertEqual(_forbidden({"a.ts": source}), [("a.ts", 9), ("a.ts", 12), ("a.ts", 15)])

    def test_doc_comment_on_members_of_exported_class_and_interface_is_allowed(self) -> None:
        source = "\n".join(
            [
                "export class A {",
                "  /** Documented member. */",
                "  x = 1;",
                "  m(): void {",
                "    /** doc inside a method body */",
                "    const y = 1;",
                "  }",
                "  // line comment on a member",
                "  z = 2;",
                "}",
                "export interface I {",
                "  /** Documented field. */",
                "  f: string;",
                "}",
                "export interface Outer {",
                "  items: {",
                "    /** Nested field of an exported interface. */",
                "    n: number;",
                "  }[];",
                "}",
                "class Hidden {",
                "  /** member of a non-exported class */",
                "  h = 1;",
                "}",
                "",
            ]
        )
        self.assertEqual(_forbidden({"a.ts": source}), [("a.ts", 5), ("a.ts", 8), ("a.ts", 22)])


class TestDefaultOff(unittest.TestCase):
    SOURCES = {
        "a.py": "# plain note\nx = 1  # another\n# TODO: bare\n",
        "a.ts": "// plain note\nconst a = 1; /* another */\n",
    }

    def test_no_forbidden_findings_without_the_option(self) -> None:
        for config in ({}, {"require_ticket_for_todo": True}, {"forbid_comments": False}):
            with self.subTest(config=config):
                rules = {rule for _, _, rule in _run(self.SOURCES, comments_slop=config)}
                self.assertNotIn(RULE, rules)

    def test_existing_findings_are_identical_with_the_option_off(self) -> None:
        off = _run(self.SOURCES, comments_slop={"require_ticket_for_todo": True})
        on = [r for r in _run(self.SOURCES) if r[2] != RULE]
        self.assertEqual(off, on)
        self.assertEqual(off, [("a.py", 3, "L2.SLOP.BARE_TODO")])

    def test_builtin_base_profile_leaves_the_option_off(self) -> None:
        cfg = load_config(ENGINE_ROOT / "tests" / "fixtures" / "target_repo", force_stdlib_yaml=True)
        self.assertFalse(cfg.layer2_static.get("comments_slop", {}).get("forbid_comments", False))


class TestTurboOwnedCodeFollowsTheRule(unittest.TestCase):
    def test_turbo_layer_enables_the_rule(self) -> None:
        self.assertRegex(TURBO_LAYER.read_text(encoding="utf-8"), r"forbid_comments:\s*true")

    def test_turbo_owned_code_has_no_forbidden_comments(self) -> None:
        tracked = subprocess.run(
            ["git", "ls-files", "-co", "--exclude-standard"],
            cwd=ENGINE_ROOT,
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=True,
        ).stdout.splitlines()
        owned = sorted(
            rel
            for rel in tracked
            if Path(rel).suffix in CODE_SUFFIXES
            and any(fnmatch(rel, glob) for glob in TURBO_OWNED_GLOBS)
            and (ENGINE_ROOT / rel).is_file()
        )
        self.assertGreater(len(owned), 30)
        config = HarnessConfig(
            schema_version=1,
            project=ProjectConfig(name="turbo-owned"),
            layer2_static={"comments_slop": {"forbid_comments": True}},
        )
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for rel in owned:
                dest = root / rel
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(ENGINE_ROOT / rel, dest)
            findings = CommentsSlopCheck().run(CheckContext(repo_root=root, config=config, mode="full", scope="code"))
        offenders = sorted(f"{f.path}:{f.line}" for f in findings if f.rule_id == RULE)
        self.assertEqual(offenders, [], "comments found in Turbo-owned code")


if __name__ == "__main__":
    unittest.main()
