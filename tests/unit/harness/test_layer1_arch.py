"""Unit and real-artifact tests for Ticket 03: Layer 1 arch boundaries, patterns, and taxonomy."""

from __future__ import annotations

import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from harness.core.config import load_config
from harness.core.runner import discover_checks, run_checks
from harness.core.schema import CheckContext

REPO_ROOT = Path(__file__).resolve().parents[3]  # engine root (this repo)
TARGET_REPO = REPO_ROOT / "tests" / "fixtures" / "target_repo"  # stand-in target repo owning harness.yaml


def _write_text(root: Path, rel: str, content: str) -> Path:
    target = root / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8")
    return target


class TestLayer1DepGraph(unittest.TestCase):
    def test_python_single_dict_relative_and_absolute_boundaries(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_text(
                root,
                "harness.yaml",
                """
schema_version: 1
project:
  name: demo-py
layer1_arch:
  dependency_graph:
    engine: python_ast
    root: src
    package: pkg
    modules:
      env: { allow: [] }
      tmdl: { allow: [env] }
      cleanup: { allow: [tmdl] }
      dependency: { allow: [tmdl] }
    extra_rules:
      - id: L1.DEP.UNIT_OFFLINE
        from_glob: "tests/unit/**/*.py"
        forbid_import: ["playwright", "playwright.*"]
        fix_hint: "Keep unit tests offline."
      - id: L1.DEP.SCIPY_ISOLATED
        from_glob: "src/pkg/**/*.py"
        exclude_glob: "src/pkg/tmdl/_ndimage.py"
        forbid_import: ["scipy", "scipy.*"]
        fix_hint: "Only _ndimage.py may import scipy."
""",
            )
            # Clean allowed imports
            _write_text(root, "src/pkg/__init__.py", "")
            _write_text(root, "src/pkg/env.py", "X = 1\n")
            _write_text(root, "src/pkg/tmdl/__init__.py", "from ..env import X\n")
            _write_text(root, "src/pkg/tmdl/_ndimage.py", "import scipy.ndimage\n")
            _write_text(root, "src/pkg/cleanup/editor.py", "from ..tmdl import X\n")
            # Violations: relative import in __init__.py and nested file, absolute import, extra_rules
            _write_text(root, "src/pkg/cleanup/__init__.py", "from ..dependency import calc\n")
            _write_text(root, "src/pkg/cleanup/sub/deep.py", "from ...dependency import calc\n")
            _write_text(root, "src/pkg/dependency/calc.py", "import pkg.cleanup\nimport scipy\n")
            _write_text(root, "tests/unit/test_bad.py", "from playwright.sync_api import sync_playwright\n")
            _write_text(root, "tests/unit/test_ok.py", "import json\n")

            cfg = load_config(root)
            plugins = discover_checks(root, cfg, packages=("harness.core.layer1_arch",))
            result = run_checks(root, cfg, mode="fast", scope="code", plugins=plugins)

            by_rule: dict[str, list[tuple[str, int | None]]] = {}
            for f in result.findings:
                by_rule.setdefault(f.rule_id, []).append((f.path, f.line))

            self.assertEqual(
                sorted(by_rule.get("L1.DEP.FORBIDDEN_IMPORT", [])),
                [
                    ("src/pkg/cleanup/__init__.py", 1),
                    ("src/pkg/cleanup/sub/deep.py", 1),
                    ("src/pkg/dependency/calc.py", 1),
                ],
            )
            self.assertEqual(
                by_rule.get("L1.DEP.CIRCULAR_DEPENDENCY"),
                [("src/pkg/dependency/calc.py", 1)],
            )
            self.assertEqual(
                by_rule.get("L1.DEP.SCIPY_ISOLATED"),
                [("src/pkg/dependency/calc.py", 2)],
            )
            self.assertEqual(
                by_rule.get("L1.DEP.UNIT_OFFLINE"),
                [("tests/unit/test_bad.py", 1)],
            )

    def test_polyglot_list_python_and_ts_esm_cjs_and_cycles(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_text(
                root,
                "harness.yaml",
                """
schema_version: 1
project:
  name: polyglot-app
layer1_arch:
  dependency_graph:
    - engine: python_ast
      root: backend/app
      modules:
        models: { allow: [] }
        schemas: { allow: [models] }
        api: { allow: [schemas] }
    - engine: ts_esm
      root: web/src
      modules:
        shared: { allow: [] }
        api: { allow: [shared] }
        features: { allow: [shared, api] }
        app: { allow: [shared, api, features] }
      extra_rules:
        - id: L1.DEP.NO_NODE_FS_IN_WEB
          from_glob: "web/src/**/*.{ts,tsx}"
          forbid_import: ["node:fs", "fs"]
          fix_hint: "Browser code cannot import Node fs."
""",
            )
            _write_text(root, "backend/app/models/user.py", "class User: pass\n")
            _write_text(root, "backend/app/schemas/user.py", "from ..models.user import User\n")
            _write_text(root, "backend/app/api/routes.py", "from backend.app.models.user import User\n")

            # Clean TS files (including comments & strings that mention import)
            _write_text(
                root,
                "web/src/shared/types.ts",
                "// import { x } from '../api/client';\n"
                "/* export * from '../features/auth'; */\n"
                "export const NOTE = \"require('../app/root')\";\n",
            )
            _write_text(
                root,
                "web/src/api/client.ts",
                "import type { User } from '../shared/types';\n"
                "export { User } from '../shared/types';\n",
            )
            # TS violations: shared -> features (forbidden + cycle), features -> app (forbidden), node:fs
            _write_text(
                root,
                "web/src/shared/leak.ts",
                "import { login } from '../features/auth';\n",
            )
            _write_text(
                root,
                "web/src/features/auth.tsx",
                "import { types } from '../shared/types';\n"
                "const rootMod = require('../app/shell');\n"
                "import fs from 'node:fs';\n",
            )
            _write_text(
                root,
                "web/src/app/shell.ts",
                "export { login } from '../features/auth';\n",
            )

            cfg = load_config(root)
            plugins = discover_checks(root, cfg, packages=("harness.core.layer1_arch",))
            result = run_checks(root, cfg, mode="fast", scope="code", plugins=plugins)

            forbidden = sorted((f.path, f.line) for f in result.findings if f.rule_id == "L1.DEP.FORBIDDEN_IMPORT")
            self.assertEqual(
                forbidden,
                [
                    ("backend/app/api/routes.py", 1),
                    ("web/src/features/auth.tsx", 2),
                    ("web/src/shared/leak.ts", 1),
                ],
            )
            cycles = [f for f in result.findings if f.rule_id == "L1.DEP.CIRCULAR_DEPENDENCY"]
            self.assertEqual(len(cycles), 2)
            self.assertEqual(
                [(f.path, f.line) for f in result.findings if f.rule_id == "L1.DEP.NO_NODE_FS_IN_WEB"],
                [("web/src/features/auth.tsx", 3)],
            )

    def test_syntax_error_reports_finding_without_crashing(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_text(
                root,
                "harness.yaml",
                """
schema_version: 1
project:
  name: broken-py
layer1_arch:
  dependency_graph:
    engine: python_ast
    root: src
    modules:
      api: { allow: [] }
""",
            )
            _write_text(root, "src/api/broken.py", "def bad(:\n    pass\n")
            cfg = load_config(root)
            plugins = discover_checks(root, cfg, packages=("harness.core.layer1_arch",))
            result = run_checks(root, cfg, mode="fast", scope="code", plugins=plugins)
            self.assertEqual([f.rule_id for f in result.findings], ["L1.DEP.SYNTAX_ERROR"])

    def test_python_package_avoids_stdlib_collision_and_resolves_root_prefix(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_text(
                root,
                "harness.yaml",
                """
schema_version: 1
project:
  name: stdlib-collision
layer1_arch:
  dependency_graph:
    engine: python_ast
    root: src
    package: mypkg
    modules:
      types: { allow: [] }
      logging: { allow: [] }
      core: { allow: [] }
      c: { allow: [] }
""",
            )
            _write_text(root, "src/mypkg/types/defs.py", "X = 1\n")
            _write_text(root, "src/mypkg/logging/fmt.py", "Y = 2\n")
            _write_text(root, "src/mypkg/c/mod.py", "W = 3\n")
            _write_text(
                root,
                "src/mypkg/core/app.py",
                "import types\n"
                "import logging\n"
                "from types import SimpleNamespace\n"
                "from src.mypkg.c import W\n",
            )
            cfg = load_config(root)
            plugins = discover_checks(root, cfg, packages=("harness.core.layer1_arch",))
            result = run_checks(root, cfg, mode="fast", scope="code", tier=2, plugins=plugins)
            self.assertEqual(
                [(f.rule_id, f.path, f.line) for f in result.findings],
                [("L1.DEP.FORBIDDEN_IMPORT", "src/mypkg/core/app.py", 4)],
            )

    def test_extra_rules_relative_imports_wildcards_and_dedup_syntax_error(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_text(
                root,
                "harness.yaml",
                """
schema_version: 1
project:
  name: extra-rel-wild
layer1_arch:
  dependency_graph:
    - engine: python_ast
      root: src
      package: pkg
      modules:
        a: { allow: [secret] }
        secret: { allow: [] }
      extra_rules:
        - id: L1.DEP.NO_SECRET
          from_glob: "src/pkg/a/**/*.py"
          forbid_import: ["pkg.secret", "pkg.secret.*"]
          fix_hint: "Do not import secret."
        - id: L1.DEP.NO_SCIPY
          from_glob: "src/pkg/**/*.py"
          forbid_import: ["scipy", "scipy.*"]
          fix_hint: "No scipy."
    - engine: ts_esm
      root: web/src
      modules:
        shared: { allow: [] }
      extra_rules:
        - id: L1.DEP.NO_NODE_OR_INTERNAL
          from_glob: "web/src/**/*.{ts,tsx}"
          forbid_import: ["node:*", "@internal/*"]
          fix_hint: "No node or internal imports."
""",
            )
            _write_text(root, "src/pkg/secret/__init__.py", "K = 1\n")
            _write_text(root, "src/pkg/a/use_rel.py", "from ..secret import K\n")
            _write_text(root, "src/pkg/a/bad.py", "import scipy\ndef broken(:\n")
            _write_text(
                root,
                "web/src/shared/wild.ts",
                "import fs from 'node:fs';\nimport key from '@internal/keys';\n",
            )

            cfg = load_config(root)
            plugins = discover_checks(root, cfg, packages=("harness.core.layer1_arch",))
            result = run_checks(root, cfg, mode="fast", scope="code", tier=2, plugins=plugins)
            hits = sorted((f.rule_id, f.path, f.line) for f in result.findings)
            self.assertEqual(
                hits,
                [
                    ("L1.DEP.NO_NODE_OR_INTERNAL", "web/src/shared/wild.ts", 1),
                    ("L1.DEP.NO_NODE_OR_INTERNAL", "web/src/shared/wild.ts", 2),
                    ("L1.DEP.NO_SECRET", "src/pkg/a/use_rel.py", 1),
                    ("L1.DEP.SYNTAX_ERROR", "src/pkg/a/bad.py", 2),
                ],
            )

    def test_ts_parser_regex_literals_compact_syntax_and_nodenext_extensions(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_text(
                root,
                "harness.yaml",
                """
schema_version: 1
project:
  name: ts-parser-edge
layer1_arch:
  dependency_graph:
    engine: ts_esm
    root: web/src
    modules:
      shared: { allow: [] }
      api: { allow: [shared] }
      features: { allow: [shared, api] }
""",
            )
            _write_text(root, "web/src/api.ts", "export const A = 1;\n")
            _write_text(
                root,
                "web/src/shared/regex_quote.ts",
                "const hasApostrophe = /'/;\n"
                "export function esc(s: string) { return s.replace(/'/g, \"\\\\'\"); }\n"
                "import { leak } from '../features/auth';\n",
            )
            _write_text(
                root,
                "web/src/shared/regex_charclass.ts",
                "const Q = /[\"']/g;\n"
                "import { leak2 } from '../api/client';\n",
            )
            _write_text(
                root,
                "web/src/shared/explicit_ext.ts",
                "import { A } from '../api.js';\n"
                "import { A as A2 } from '../api.ts';\n",
            )
            _write_text(
                root,
                "web/src/shared/compact.ts",
                "import{foo}from'../api/client';\n"
                "import {bar}from '../features/auth';\n",
            )

            cfg = load_config(root)
            plugins = discover_checks(root, cfg, packages=("harness.core.layer1_arch",))
            result = run_checks(root, cfg, mode="fast", scope="code", tier=2, plugins=plugins)
            hits = sorted((f.rule_id, f.path, f.line) for f in result.findings)
            self.assertEqual(
                hits,
                [
                    ("L1.DEP.FORBIDDEN_IMPORT", "web/src/shared/compact.ts", 1),
                    ("L1.DEP.FORBIDDEN_IMPORT", "web/src/shared/compact.ts", 2),
                    ("L1.DEP.FORBIDDEN_IMPORT", "web/src/shared/explicit_ext.ts", 1),
                    ("L1.DEP.FORBIDDEN_IMPORT", "web/src/shared/explicit_ext.ts", 2),
                    ("L1.DEP.FORBIDDEN_IMPORT", "web/src/shared/regex_charclass.ts", 2),
                    ("L1.DEP.FORBIDDEN_IMPORT", "web/src/shared/regex_quote.ts", 3),
                ],
            )


class TestLayer1BannedPatterns(unittest.TestCase):
    def test_declarative_and_builtin_drive_sql_and_ast_rules(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_text(
                root,
                "harness.yaml",
                """
schema_version: 1
project:
  name: ban-demo
layer1_arch:
  banned_patterns:
    - id: L1.BAN.HARDCODED_DRIVE
      paths: [".mcp.json", "config/**"]
      regex: '(?i)[A-Z]:\\\\mcp-tools\\\\'
      fix_hint: "Use env vars."
    - id: L1.BAN.SQL_FSTRING
      paths: ["src/**/*.py"]
      ast_kind: sql_fstring
      fix_hint: "Use SQL parameters."
""",
            )
            _write_text(
                root,
                ".mcp.json",
                '{\n  "command": "F:\\\\mcp-tools\\\\server.exe"\n}\n',
            )
            _write_text(
                root,
                "src/repo/queries.py",
                'def get_user(uid: str) -> str:\n'
                '    ok = f"hello {uid}"\n'
                '    bad1 = f"SELECT * FROM users WHERE id = {uid}"\n'
                '    bad2 = "DELETE FROM users WHERE id = " + uid\n'
                '    return bad1 + bad2 + ok\n',
            )

            cfg = load_config(root)
            plugins = discover_checks(root, cfg, packages=("harness.core.layer1_arch",))
            result = run_checks(root, cfg, mode="fast", scope="code", plugins=plugins)

            by_rule = {(f.rule_id, f.path, f.line) for f in result.findings}
            self.assertIn(("L1.BAN.HARDCODED_DRIVE", ".mcp.json", 2), by_rule)
            self.assertIn(("L1.BAN.SQL_FSTRING", "src/repo/queries.py", 3), by_rule)
            self.assertIn(("L1.BAN.RAW_SQL_CONCAT", "src/repo/queries.py", 4), by_rule)

            # Verify 4-part diagnostic text is complete
            sample = next(f for f in result.findings if f.rule_id == "L1.BAN.HARDCODED_DRIVE")
            rendered = sample.format_4part()
            self.assertIn("Invariant:", rendered)
            self.assertIn("Fix:", rendered)
            self.assertIn("Policy:", rendered)

    def test_builtin_drive_check_when_config_omits_banned_patterns(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_text(root, "harness.yaml", "schema_version: 1\nproject:\n  name: defaults\n")
            _write_text(root, "config/dev.yaml", "tool_path: C:\\Users\\alice\\tools\n")
            cfg = load_config(root)
            plugins = discover_checks(root, cfg, packages=("harness.core.layer1_arch",))
            result = run_checks(root, cfg, mode="fast", scope="code", plugins=plugins)
            self.assertEqual(
                [(f.rule_id, f.path, f.line) for f in result.findings],
                [("L1.BAN.HARDCODED_DRIVE", "config/dev.yaml", 1)],
            )

    def test_protected_baseline_paths_caught_in_git_diff_and_changed_files(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_text(
                root,
                "harness.yaml",
                """
schema_version: 1
project:
  name: baseline-demo
anti_tamper:
  protected_baseline_paths:
    - "fabric-items/**"
""",
            )
            _write_text(root, "fabric-items/model/table.tmdl", "table Sales\n")

            cfg = load_config(root)
            plugins = discover_checks(root, cfg, packages=("harness.core.layer1_arch",))

            # Explicit changed_files path
            res_hit = run_checks(
                root,
                cfg,
                mode="fast",
                scope="code",
                plugins=plugins,
                changed_files=("fabric-items/model/table.tmdl",),
            )
            self.assertEqual(
                [(f.rule_id, f.path) for f in res_hit.findings],
                [("L1.BAN.PROTECTED_BASELINE", "fabric-items/model/table.tmdl")],
            )

            # Real git working-tree edit detection
            subprocess.run(["git", "init"], cwd=str(root), check=True, capture_output=True)
            subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=str(root), check=True, capture_output=True)
            subprocess.run(["git", "config", "user.name", "Test"], cwd=str(root), check=True, capture_output=True)
            subprocess.run(["git", "add", "."], cwd=str(root), check=True, capture_output=True)
            subprocess.run(["git", "commit", "-m", "init"], cwd=str(root), check=True, capture_output=True)

            # Clean right after commit
            res_clean = run_checks(root, cfg, mode="fast", scope="code", plugins=plugins)
            self.assertEqual([f for f in res_clean.findings if f.rule_id == "L1.BAN.PROTECTED_BASELINE"], [])

            # Modify protected baseline file
            _write_text(root, "fabric-items/model/table.tmdl", "table SalesModified\n")
            res_dirty = run_checks(root, cfg, mode="fast", scope="code", plugins=plugins)
            self.assertEqual(
                [(f.rule_id, f.path) for f in res_dirty.findings if f.rule_id == "L1.BAN.PROTECTED_BASELINE"],
                [("L1.BAN.PROTECTED_BASELINE", "fabric-items/model/table.tmdl")],
            )

    def test_sql_ast_and_default_rule_ignore_non_sql_english_and_const_concat(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_text(
                root,
                "harness.yaml",
                """
schema_version: 1
project:
  name: sql-fp
layer1_arch:
  banned_patterns:
    - id: L1.BAN.SQL_FSTRING
      paths: ["src/**/*.py"]
      ast_kind: sql_fstring
      fix_hint: "Use SQL params."
    - id: L1.BAN.SQL_CONCAT
      paths: ["src/**/*.py"]
      ast_kind: sql_concat
      fix_hint: "Use SQL params."
""",
            )
            _write_text(
                root,
                "src/fp.py",
                '"""Docstring: SELECT * FROM users + uid and Delete {x}."""\n'
                "def demo(rel: str, opt: str, prefix: str, uid: str) -> None:\n"
                "    # Comment: Update total = a + b\n"
                "    m1 = f\"Delete '{rel}' or move it outside the repository workspace.\"\n"
                '    m2 = f"Update {rel} completed successfully"\n'
                '    m3 = f"Select {opt} from the menu"\n'
                '    m4 = f"{prefix} update complete"\n'
                '    m5 = "Please select " + opt\n'
                '    m6 = "Status update: " + rel\n'
                '    m7 = "SELECT * FROM users" + " WHERE active = 1"\n'
                '    real_f = f"SELECT * FROM users WHERE id = {uid}"\n'
                '    real_c = "DELETE FROM users WHERE id = " + uid\n',
            )
            cfg = load_config(root)
            plugins = discover_checks(root, cfg, packages=("harness.core.layer1_arch",))
            result = run_checks(root, cfg, mode="fast", scope="code", tier=2, plugins=plugins)
            hits = sorted((f.rule_id, f.path, f.line) for f in result.findings)
            self.assertEqual(
                hits,
                [
                    ("L1.BAN.RAW_SQL_CONCAT", "src/fp.py", 11),
                    ("L1.BAN.RAW_SQL_CONCAT", "src/fp.py", 12),
                    ("L1.BAN.SQL_CONCAT", "src/fp.py", 12),
                    ("L1.BAN.SQL_FSTRING", "src/fp.py", 11),
                ],
            )

    def test_protected_baseline_catches_git_mv_and_windows_case_variant(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_text(
                root,
                "harness.yaml",
                """
schema_version: 1
project:
  name: pb-mv
anti_tamper:
  protected_baseline_paths:
    - "fabric-items/**"
""",
            )
            _write_text(root, "fabric-items/model/table.tmdl", "table Sales\n")
            subprocess.run(["git", "init"], cwd=str(root), check=True, capture_output=True)
            subprocess.run(["git", "config", "user.email", "t@example.com"], cwd=str(root), check=True, capture_output=True)
            subprocess.run(["git", "config", "user.name", "T"], cwd=str(root), check=True, capture_output=True)
            subprocess.run(["git", "add", "."], cwd=str(root), check=True, capture_output=True)
            subprocess.run(["git", "commit", "-m", "init"], cwd=str(root), check=True, capture_output=True)

            (root / "moved").mkdir()
            subprocess.run(
                ["git", "mv", "fabric-items/model/table.tmdl", "moved/table.tmdl"],
                cwd=str(root),
                check=True,
                capture_output=True,
            )

            cfg = load_config(root)
            plugins = discover_checks(root, cfg, packages=("harness.core.layer1_arch",))
            res_auto = run_checks(root, cfg, mode="fast", scope="code", tier="auto", plugins=plugins)
            self.assertEqual(
                [(f.rule_id, f.path) for f in res_auto.findings if f.rule_id == "L1.BAN.PROTECTED_BASELINE"],
                [("L1.BAN.PROTECTED_BASELINE", "fabric-items/model/table.tmdl")],
            )

            _write_text(
                root,
                "harness.yaml",
                """
schema_version: 1
project:
  name: pb-wild
anti_tamper:
  protected_baseline_paths:
    - "**/fabric-items/**"
""",
            )
            cfg_wild = load_config(root)
            res_wild = run_checks(root, cfg_wild, mode="fast", scope="code", tier=2, plugins=plugins)
            self.assertEqual(
                [(f.rule_id, f.path) for f in res_wild.findings if f.rule_id == "L1.BAN.PROTECTED_BASELINE"],
                [("L1.BAN.PROTECTED_BASELINE", "fabric-items/model/table.tmdl")],
            )

            if sys.platform == "win32":
                subprocess.run(["git", "reset", "--hard", "HEAD"], cwd=str(root), check=True, capture_output=True)
                _write_text(
                    root,
                    "harness.yaml",
                    """
schema_version: 1
project:
  name: pb-case
anti_tamper:
  protected_baseline_paths:
    - "Fabric-Items/**"
""",
                )
                _write_text(root, "fabric-items/model/table.tmdl", "table Modified\n")
                cfg_case = load_config(root)
                res_case = run_checks(root, cfg_case, mode="fast", scope="code", tier=2, plugins=plugins)
                self.assertEqual(
                    [(f.rule_id, f.path) for f in res_case.findings if f.rule_id == "L1.BAN.PROTECTED_BASELINE"],
                    [("L1.BAN.PROTECTED_BASELINE", "fabric-items/model/table.tmdl")],
                )

    def test_invalid_regex_in_banned_patterns_fails_closed(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_text(
                root,
                "harness.yaml",
                """
schema_version: 1
project:
  name: bad-ban-regex
layer1_arch:
  banned_patterns:
    - id: L1.BAN.BROKEN
      paths: ["src/**/*.py"]
      regex: "[unclosed"
      fix_hint: "Fix it."
""",
            )
            _write_text(root, "src/a.py", "x = 1\n")
            cfg = load_config(root)
            plugins = discover_checks(root, cfg, packages=("harness.core.layer1_arch",))
            result = run_checks(root, cfg, mode="fast", scope="code", tier=2, plugins=plugins)
            self.assertEqual(result.exit_code, 1)
            self.assertEqual([f.rule_id for f in result.findings], ["L1.BAN.INVALID_CONFIG"])
            self.assertIn("[unclosed", result.findings[0].message)


class TestLayer1Taxonomy(unittest.TestCase):
    def test_doc_taxonomy_and_workspace_quarantine(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_text(
                root,
                "harness.yaml",
                """
schema_version: 1
project:
  name: tax-demo
layer1_arch:
  doc_taxonomy:
    root: docs
    allowed_subdirs: [research, design, reports, assets]
    filename_pattern: '^[0-9]+-[a-z0-9-]+\\.md$'
    forbid_committed_globs: ["docs/**/_wip-*.md", "tmp_*", "debug_*", "*.tmp", "*.bak"]
""",
            )
            # Clean docs
            _write_text(root, "docs/research/01-intro.md", "# Intro\n")
            _write_text(root, "docs/assets/raw-notes.md", "# Asset note\n")
            # Doc violations
            _write_text(root, "docs/stray-root.md", "# Stray\n")
            _write_text(root, "docs/misc/02-other.md", "# Wrong dir\n")
            _write_text(root, "docs/reports/bad_name.md", "# Bad filename\n")
            _write_text(root, "docs/research/_wip-draft.md", "# WIP\n")
            # Quarantine violations
            _write_text(root, "tmp_scratch.py", "print(1)\n")
            _write_text(root, "src/debug_dump.log", "log\n")
            _write_text(root, "notes.bak", "bak\n")

            cfg = load_config(root)
            plugins = discover_checks(root, cfg, packages=("harness.core.layer1_arch",))

            res_docs = run_checks(root, cfg, mode="fast", scope="docs", plugins=plugins)
            docs_map = {(f.rule_id, f.path) for f in res_docs.findings}
            self.assertEqual(
                docs_map,
                {
                    ("L1.TAX.DOC_LAYOUT", "docs/stray-root.md"),
                    ("L1.TAX.DOC_LAYOUT", "docs/misc"),
                    ("L1.TAX.DOC_FILENAME", "docs/reports/bad_name.md"),
                    ("L1.TAX.FORBIDDEN_DOC", "docs/research/_wip-draft.md"),
                },
            )

            res_code = run_checks(root, cfg, mode="fast", scope="code", plugins=plugins)
            quarantine_paths = {f.path for f in res_code.findings if f.rule_id == "L1.TAX.QUARANTINE"}
            self.assertEqual(quarantine_paths, {"notes.bak", "src/debug_dump.log", "tmp_scratch.py"})

            # --changed-only filters precisely
            ctx_changed = CheckContext(
                repo_root=root,
                config=cfg,
                changed_only=True,
                target_files=("docs/reports/bad_name.md", "tmp_scratch.py"),
            )
            doc_plugin = next(p for p in plugins if p.id == "L1.TAX.DOC_LAYOUT")
            q_plugin = next(p for p in plugins if p.id == "L1.TAX.QUARANTINE")
            self.assertEqual([f.path for f in doc_plugin.run(ctx_changed)], ["docs/reports/bad_name.md"])
            self.assertEqual([f.path for f in q_plugin.run(ctx_changed)], ["tmp_scratch.py"])

    def test_scratch_excluded_wip_fallback_root_filename_path_globs_and_invalid_regex(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_text(
                root,
                "harness.yaml",
                """
schema_version: 1
project:
  name: tax-edge
layer1_arch:
  doc_taxonomy:
    root: docs
    filename_pattern: '^[0-9]+-[a-z0-9-]+\\.md$'
layer2_static:
  secrets_hygiene:
    forbid_temp_globs:
      - "scripts/scratch/*.py"
""",
            )
            _write_text(root, ".scratch/tmp_notes.md", "personal draft\n")
            _write_text(root, ".scratch/debug_trace.log", "trace\n")
            _write_text(root, ".scratch/backup.bak", "bak\n")
            _write_text(root, ".scratch/wip.tmp", "tmp\n")
            _write_text(root, "tmp_real.py", "violation\n")
            _write_text(root, "docs/research/_wip-draft.md", "# WIP\n")
            _write_text(root, "docs/BadName.md", "# Bad\n")
            _write_text(root, "scripts/scratch/oneoff.py", "print(1)\n")

            cfg = load_config(root)
            plugins = discover_checks(root, cfg, packages=("harness.core.layer1_arch",))

            res_all = run_checks(root, cfg, mode="fast", scope="all", tier=2, plugins=plugins)
            self.assertEqual(
                sorted((f.rule_id, f.path) for f in res_all.findings),
                [
                    ("L1.TAX.DOC_FILENAME", "docs/BadName.md"),
                    ("L1.TAX.DOC_FILENAME", "docs/research/_wip-draft.md"),
                    ("L1.TAX.QUARANTINE", "docs/research/_wip-draft.md"),
                    ("L1.TAX.QUARANTINE", "scripts/scratch/oneoff.py"),
                    ("L1.TAX.QUARANTINE", "tmp_real.py"),
                ],
            )

            res_chg = run_checks(
                root,
                cfg,
                mode="fast",
                scope="all",
                tier=2,
                changed_only=True,
                changed_files=(
                    ".scratch/tmp_notes.md",
                    "docs/BadName.md",
                    "scripts/scratch/oneoff.py",
                ),
                plugins=plugins,
            )
            self.assertEqual(
                sorted((f.rule_id, f.path) for f in res_chg.findings),
                [
                    ("L1.TAX.DOC_FILENAME", "docs/BadName.md"),
                    ("L1.TAX.QUARANTINE", "scripts/scratch/oneoff.py"),
                ],
            )

            # Invalid filename_pattern regex fails closed with L1.TAX.INVALID_CONFIG
            _write_text(
                root,
                "harness.yaml",
                """
schema_version: 1
project:
  name: tax-bad-re
layer1_arch:
  doc_taxonomy:
    root: docs
    filename_pattern: "[unclosed"
""",
            )
            cfg_bad = load_config(root)
            res_bad = run_checks(root, cfg_bad, mode="fast", scope="docs", tier=2, plugins=plugins)
            self.assertEqual(res_bad.exit_code, 1)
            self.assertEqual([f.rule_id for f in res_bad.findings], ["L1.TAX.INVALID_CONFIG"])
            self.assertIn("[unclosed", res_bad.findings[0].message)


class TestLayer1StdlibAndRealArtifact(unittest.TestCase):
    def test_works_without_pyyaml_and_catches_synthetic_cli_violation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_text(
                root,
                "harness.yaml",
                """
schema_version: 1
project:
  name: cli-synth
layer1_arch:
  dependency_graph:
    engine: python_ast
    root: src
    package: app
    modules:
      core: { allow: [] }
    extra_rules:
      - id: L1.DEP.UNIT_OFFLINE
        from_glob: "tests/unit/**/*.py"
        forbid_import: ["playwright", "playwright.*"]
        fix_hint: "Keep unit tests offline."
""",
            )
            _write_text(root, "tests/unit/test_leak.py", "import playwright.sync_api\n")

            with patch.dict(sys.modules, {"yaml": None}):
                cfg = load_config(root)
                plugins = discover_checks(root, cfg, packages=("harness.core.layer1_arch",))
                result = run_checks(root, cfg, mode="fast", scope="code", plugins=plugins)
            self.assertEqual(result.exit_code, 1)
            self.assertTrue(any(f.rule_id == "L1.DEP.UNIT_OFFLINE" for f in result.findings))

    def test_live_repo_scan_catches_mcp_drive_and_stays_under_budget(self) -> None:
        cfg = load_config(TARGET_REPO)
        plugins = discover_checks(TARGET_REPO, cfg, packages=("harness.core.layer1_arch",))
        self.assertEqual(
            sorted(p.id for p in plugins),
            [
                "L1.BAN.PATTERNS",
                "L1.BAN.PROTECTED_BASELINE",
                "L1.DEP.GRAPH",
                "L1.SSOT.DRIFT",
                "L1.TAX.DOC_LAYOUT",
                "L1.TAX.QUARANTINE",
            ],
        )

        result = run_checks(
            TARGET_REPO,
            cfg,
            mode="fast",
            scope="code",
            tier=2,
            plugins=plugins,
        )
        self.assertLess(result.duration_ms, 1500.0)
        drive_hits = [
            f
            for f in result.findings
            if f.rule_id == "L1.BAN.HARDCODED_DRIVE" and f.path == ".mcp.json"
        ]
        self.assertEqual(len(drive_hits), 1)
        self.assertEqual(drive_hits[0].line, 50)
        dep_hits = [f for f in result.findings if f.rule_id.startswith("L1.DEP.")]
        self.assertGreaterEqual(len(dep_hits), 1)
