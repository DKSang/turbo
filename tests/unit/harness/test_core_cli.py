"""Unit tests for Ticket 01: core schema, stdlib YAML config loader, runner, and CLI."""

from __future__ import annotations

import argparse
from datetime import date
import importlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import types
from typing import Any, cast
import unittest
from unittest.mock import patch

from harness import cli
from harness.core.config import (
    ConfigError,
    compile_policy_json,
    load_compiled_policy,
    load_config,
    parse_yaml_stdlib,
)
from harness.core.runner import (
    HarnessRunnerError,
    classify_risk_tier,
    discover_checks,
    run_checks,
)
from harness.core.schema import (
    CheckContext,
    CheckResult,
    EvidencePacket,
    ExceptionRecord,
    Finding,
    HarnessConfig,
    Layer,
    PolicyDecision,
    ProjectConfig,
    SchemaValidationError,
    Scope,
    match_glob,
    normalize_posix_path,
    render_json,
    render_sarif,
    render_text,
)

REPO_ROOT = Path(__file__).resolve().parents[3]  # engine root (this repo)
TARGET_REPO = REPO_ROOT / "tests" / "fixtures" / "target_repo"  # stand-in target repo owning harness.yaml


class _StubCheck:
    def __init__(
        self,
        check_id: str,
        *,
        layer: Layer = "L2_STATIC",
        scope: Scope = "code",
        fast: bool = True,
        findings: list[Finding] | None = None,
    ) -> None:
        self.id = check_id
        self.layer = layer
        self.scope = scope
        self.fast = fast
        self._findings = findings or []
        self.seen_contexts: list[CheckContext] = []

    def run(self, ctx: CheckContext) -> list[Finding]:
        self.seen_contexts.append(ctx)
        return list(self._findings)


class TestSchemaAndRenderers(unittest.TestCase):
    def test_finding_validation_and_4part_render(self) -> None:
        finding = Finding(
            rule_id="L1.DEP.FORBIDDEN_IMPORT",
            layer="L1_ARCH",
            scope="code",
            severity="error",
            path=r"src\fabric_analyzer\tmdl\reader.py",
            line=14,
            message="Forbidden import of scripts.analyse",
            invariant="src/fabric_analyzer must never import from scripts/.",
            fix_hint="Move shared logic into src/fabric_analyzer/tmdl/\nImport directly from fabric_analyzer.tmdl",
        )
        self.assertEqual(finding.path, "src/fabric_analyzer/tmdl/reader.py")
        rendered = finding.format_4part()
        self.assertIn("[L1.DEP.FORBIDDEN_IMPORT] src/fabric_analyzer/tmdl/reader.py:14", rendered)
        self.assertIn("Invariant: src/fabric_analyzer must never import from scripts/.", rendered)
        self.assertIn("  1. Move shared logic into src/fabric_analyzer/tmdl/", rendered)
        self.assertIn("  2. Import directly from fabric_analyzer.tmdl", rendered)
        self.assertIn("Policy: Do NOT add # noqa", rendered)

        with self.assertRaises(SchemaValidationError):
            Finding(
                rule_id="X",
                layer=cast(Any, "INVALID"),
                scope="code",
                severity="error",
                path="a.py",
                line=1,
                message="bad",
                fix_hint="fix",
            )
        with self.assertRaises(SchemaValidationError):
            Finding(
                rule_id="X",
                layer="L1_ARCH",
                scope="code",
                severity="error",
                path="a.py",
                line=0,
                message="bad line",
                fix_hint="fix",
            )

    def test_exception_record_and_policy_decision_validation(self) -> None:
        exc = ExceptionRecord(
            id="EXC-2026-001",
            rule_id="L2.ESC.NOQA",
            path_glob="src/**/*.py",
            owner="alice",
            reason="Third-party untyped stub",
            ticket="AB#1001",
            expires_on="2026-12-31",
        )
        self.assertFalse(exc.is_expired(today=date(2026, 6, 1)))
        self.assertTrue(exc.is_expired(today=date(2027, 1, 1)))
        self.assertTrue(exc.matches("L2.ESC.NOQA", "src/fabric_analyzer/env.py"))
        self.assertFalse(exc.matches("L2.OTHER", "src/fabric_analyzer/env.py"))

        with self.assertRaises(SchemaValidationError):
            ExceptionRecord(
                id="EXC-2026-002",
                rule_id="L2.ESC.NOQA",
                path_glob="src/**",
                owner="ai-agent",
                reason="not allowed",
                ticket="AB#1",
                expires_on="2026-12-31",
            )
        with self.assertRaises(SchemaValidationError):
            ExceptionRecord(
                id="EXC-2026-003",
                rule_id="L2.ESC.NOQA",
                path_glob="src/**",
                owner="alice",
                reason="bad date",
                ticket="AB#1",
                expires_on="2026-02-31",
            )

        decision = PolicyDecision(decision="deny", rule_id="AT-001", reason="Immutable path")
        self.assertEqual(decision.to_dict()["decision"], "deny")
        with self.assertRaises(SchemaValidationError):
            PolicyDecision(decision=cast(Any, "block"), rule_id=None, reason="invalid")

    def test_evidence_packet_hash_changes_on_metric_edit(self) -> None:
        pkt1 = EvidencePacket(
            contract_id="interactive-cu-replay",
            run_id="run-001",
            timestamp_utc="2026-12-09T12:00:00Z",
            git_head="abc1234",
            git_dirty=False,
            risk_tier=2,
            environment="lab",
            status="pass",
            metrics={"total_cu_s": 12.5},
            benchmark_checklist={"sample_count_n": 3},
            artifacts=({"path": "verify/runs/r1.json", "sha256": "deadbeef"},),
        ).with_computed_hash()
        pkt2 = EvidencePacket(
            contract_id="interactive-cu-replay",
            run_id="run-001",
            timestamp_utc="2026-12-09T12:00:00Z",
            git_head="abc1234",
            git_dirty=False,
            risk_tier=2,
            environment="lab",
            status="pass",
            metrics={"total_cu_s": 12.6},
            benchmark_checklist={"sample_count_n": 3},
            artifacts=({"path": "verify/runs/r1.json", "sha256": "deadbeef"},),
        ).with_computed_hash()
        self.assertEqual(len(pkt1.packet_sha256), 64)
        self.assertNotEqual(pkt1.packet_sha256, pkt2.packet_sha256)

    def test_glob_matching_semantics(self) -> None:
        self.assertTrue(match_glob(".claude/settings.json", ".claude/**"))
        self.assertTrue(match_glob(".claude/skills/foo/SKILL.md", ".claude/**"))
        self.assertFalse(match_glob("src/.claude/foo.txt", ".claude/**"))
        self.assertTrue(match_glob("secret.pem", "**/*.pem"))
        self.assertTrue(match_glob("a/b/secret.pem", "**/*.pem"))
        self.assertTrue(match_glob("docs/reports/lab-results-register.md", "docs/reports/**/*.md"))
        self.assertTrue(match_glob("docs/reports/2026/summary.md", "docs/reports/**/*.md"))
        self.assertTrue(match_glob("fabric-items/m1/model.tmdl", "fabric-items/**"))

    def test_normalize_posix_path_relativizes_abs_str_and_collapses_traversal(self) -> None:
        abs_str = str(REPO_ROOT / ".claude" / "settings.json")
        self.assertEqual(normalize_posix_path(abs_str, REPO_ROOT), ".claude/settings.json")
        self.assertEqual(
            normalize_posix_path(REPO_ROOT / ".claude" / "settings.json", REPO_ROOT),
            ".claude/settings.json",
        )
        self.assertEqual(
            normalize_posix_path("src/../.claude/settings.json"),
            ".claude/settings.json",
        )
        self.assertEqual(
            normalize_posix_path(r"\\?\C:\repo\.claude\settings.json"),
            "C:/repo/.claude/settings.json",
        )
        self.assertEqual(
            normalize_posix_path("//?/C:/repo/.claude/settings.json"),
            "C:/repo/.claude/settings.json",
        )
        self.assertEqual(
            normalize_posix_path(r"\\?\UNC\server\share\repo\.claude\settings.json"),
            "//server/share/repo/.claude/settings.json",
        )
        self.assertEqual(
            normalize_posix_path("//?/UNC/server/share/repo/.claude/settings.json"),
            "//server/share/repo/.claude/settings.json",
        )
        self.assertEqual(
            normalize_posix_path(Path("//?/UNC/server/share/repo/.claude/settings.json")),
            "//server/share/repo/.claude/settings.json",
        )
        if os.name == "nt":
            ext_str = "\\\\?\\" + abs_str
            ext_fwd = "//?/" + (REPO_ROOT / ".claude" / "settings.json").as_posix()
            for candidate in (ext_str, Path(ext_str), ext_fwd, Path(ext_fwd)):
                normed = normalize_posix_path(candidate, REPO_ROOT)
                self.assertEqual(normed, ".claude/settings.json")
                self.assertTrue(match_glob(normed, ".claude/**"))

            unc_root = Path(r"\\server\share\repo")
            for unc_cand in (
                r"\\?\UNC\server\share\repo\.claude\settings.json",
                Path(r"\\?\UNC\server\share\repo\.claude\settings.json"),
                "//?/UNC/server/share/repo/.claude/settings.json",
                Path("//?/UNC/server/share/repo/.claude/settings.json"),
            ):
                self.assertEqual(normalize_posix_path(unc_cand, unc_root), ".claude/settings.json")
        self.assertEqual(
            normalize_posix_path(".claude/./settings.json"),
            ".claude/settings.json",
        )
        self.assertEqual(
            normalize_posix_path(".claude//settings.json"),
            ".claude/settings.json",
        )
        if os.name == "nt":
            mixed_case = str(REPO_ROOT).swapcase() + r"\src\..\.claude\settings.json"
            self.assertEqual(normalize_posix_path(mixed_case, REPO_ROOT), ".claude/settings.json")

        with tempfile.TemporaryDirectory() as tmp:
            troot = Path(tmp).resolve()
            (troot / "harness" / "project").mkdir(parents=True)
            (troot / "harness.yaml").write_text(
                "schema_version: 1\nproject:\n  name: exc-abs-path\n",
                encoding="utf-8",
            )
            (troot / "harness" / "project" / "exceptions.yaml").write_text(
                "\n".join(
                    [
                        "exceptions:",
                        "  - id: EXC-ABS-1",
                        "    rule_id: L2.X",
                        '    path_glob: "src/**"',
                        "    owner: alice",
                        "    reason: test abs str",
                        "    ticket: AB#1",
                        '    expires_on: "2027-01-01"',
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            ecfg = load_config(troot, force_stdlib_yaml=True)
            ctx = CheckContext(repo_root=troot, config=ecfg)
            abs_target = str(troot / "src" / "a.py")
            self.assertEqual(ctx.rel_path(abs_target), "src/a.py")
            matched = ctx.match_exception("L2.X", abs_target, today=date(2026, 12, 9))
            self.assertIsNotNone(matched)
            assert matched is not None
            self.assertEqual(matched.id, "EXC-ABS-1")

    def test_glob_matching_traversal_case_and_char_classes(self) -> None:
        self.assertTrue(match_glob("src/../.claude/settings.json", ".claude/**"))
        self.assertTrue(match_glob(".claude/./settings.json", ".claude/settings.json"))
        self.assertTrue(match_glob(".claude//settings.json", ".claude/settings.json"))
        self.assertTrue(match_glob(".claude", ".claude/**"))
        self.assertTrue(match_glob(".claude/", ".claude/**"))
        self.assertFalse(match_glob(".claude-backup/settings.json", ".claude/**"))
        self.assertTrue(match_glob("foo/", "foo/"))

        self.assertTrue(match_glob(".CLAUDE/settings.json", ".claude/**", case_sensitive=False))
        self.assertTrue(match_glob("Harness.yaml", "harness.yaml", case_sensitive=False))
        self.assertFalse(match_glob(".CLAUDE/settings.json", ".claude/**", case_sensitive=True))
        if os.name == "nt":
            self.assertTrue(match_glob(".CLAUDE/settings.json", ".claude/**"))
            self.assertTrue(match_glob("Harness.yaml", "harness.yaml"))

        self.assertFalse(match_glob("a.py", "[]"))
        self.assertFalse(match_glob("a.py", "[!]"))
        self.assertFalse(match_glob("a.py", r"[\]"))
        self.assertFalse(match_glob("a.py", "[z-a]"))
        self.assertFalse(match_glob("a/b", "a[!c]b"))
        self.assertFalse(match_glob("/", "[!c]"))
        self.assertTrue(match_glob("axb", "a[!c]b"))
        self.assertFalse(match_glob("acb", "a[!c]b"))

    def test_bool_rejected_for_integer_fields(self) -> None:
        base_cfg = HarnessConfig(schema_version=1, project=ProjectConfig(name="p"))
        with self.assertRaises(SchemaValidationError):
            Finding(
                rule_id="R",
                layer="L1_ARCH",
                scope="code",
                severity="error",
                path="a.py",
                line=cast(Any, True),
                message="m",
                fix_hint="f",
            )
        with self.assertRaises(SchemaValidationError):
            EvidencePacket(
                contract_id="c",
                run_id="r",
                timestamp_utc="t",
                git_head="h",
                git_dirty=False,
                risk_tier=cast(Any, True),
                environment="offline",
                status="pass",
            )
        with self.assertRaises(SchemaValidationError):
            HarnessConfig(
                schema_version=cast(Any, True),
                project=ProjectConfig(name="p"),
            )
        with self.assertRaises(SchemaValidationError):
            CheckContext(
                repo_root=REPO_ROOT,
                config=base_cfg,
                risk_tier=cast(Any, True),
            )

    def test_renderers_text_json_and_sarif(self) -> None:
        findings = [
            Finding(
                rule_id="L2.DOC.UNIT",
                layer="L2_STATIC",
                scope="docs",
                severity="error",
                path="docs/reports/01-test.md",
                line=10 + i,
                message=f"Missing unit #{i}",
                fix_hint="Specify CU-s or AS ms explicitly.",
            )
            for i in range(4)
        ] + [
            Finding(
                rule_id="L2.WARN.DEMO",
                layer="L2_STATIC",
                scope="code",
                severity="warn",
                path="src/demo.py",
                line=None,
                message="Waived warning",
                fix_hint="Remove legacy call.",
                waived_by="EXC-2026-009",
            )
        ]
        result = CheckResult.from_findings(
            findings=findings,
            checks_run=["doc_unit", "warn_demo"],
            checks_skipped=["slow_adapter"],
            risk_tier=2,
            mode="fast",
            scope="all",
            duration_ms=12.34,
        )
        self.assertEqual(result.exit_code, 1)
        self.assertEqual(result.errors_count, 4)
        self.assertEqual(result.warnings_count, 0)
        self.assertEqual(result.waived_count, 1)

        text_out = render_text(result, max_per_rule=2)
        self.assertIn("...and 2 more finding(s) for [L2.DOC.UNIT]", text_out)
        self.assertIn("FAIL - 4 error(s), 0 warning(s), 0 info, 1 waived", text_out)

        json_payload = json.loads(render_json(result))
        self.assertEqual(json_payload["status"], "fail")
        self.assertEqual(json_payload["summary"]["errors"], 4)
        self.assertEqual(json_payload["summary"]["waived"], 1)
        self.assertEqual(len(json_payload["findings"]), 5)

        sarif_payload = json.loads(render_sarif(result))
        self.assertEqual(sarif_payload["version"], "2.1.0")
        run = sarif_payload["runs"][0]
        self.assertEqual(run["tool"]["driver"]["name"], "harness")
        self.assertEqual(len(run["tool"]["driver"]["rules"]), 2)
        self.assertEqual(len(run["results"]), 5)
        self.assertEqual(run["results"][0]["locations"][0]["physicalLocation"]["region"]["startLine"], 10)
        self.assertEqual(run["results"][4]["level"], "warning")
        self.assertEqual(run["results"][4]["suppressions"][0]["kind"], "external")


class TestStdlibYamlAndConfig(unittest.TestCase):
    def test_stdlib_yaml_parser_constructs(self) -> None:
        sample = """
# Top-level comment
schema_version: 1
enabled: true
disabled: false
ratio: 0.75
negative: -42
empty_val: null
tilde_null: ~
ticket_tag: AB#123  # trailing comment
regex_single: '(?i)[A-Z]:\\\\mcp-tools\\\\'
escaped_quote: 'don''t break'
double_str: "line1\\nline2"
unicode_text: "PS設定データ"
inline_list: [a, b, "c, d", [1, 2]]
inline_map: { allow: [env, tmdl], RUN_LIVE_E2E: "1" }
same_indent_list:
- alpha
- beta
multiline_flow: [
  "one",
  "two",
]
nested_items:
  - id: R1
    paths: ["src/**", "scripts/**"]
    active: true
  - id: R2
    description: |-
      first line
      second line
"""
        parsed = parse_yaml_stdlib(sample)
        self.assertEqual(parsed["schema_version"], 1)
        self.assertIs(parsed["enabled"], True)
        self.assertIs(parsed["disabled"], False)
        self.assertEqual(parsed["ratio"], 0.75)
        self.assertEqual(parsed["negative"], -42)
        self.assertIsNone(parsed["empty_val"])
        self.assertIsNone(parsed["tilde_null"])
        self.assertEqual(parsed["ticket_tag"], "AB#123")
        self.assertEqual(parsed["regex_single"], r"(?i)[A-Z]:\\mcp-tools\\")
        self.assertEqual(parsed["escaped_quote"], "don't break")
        self.assertEqual(parsed["double_str"], "line1\nline2")
        self.assertEqual(parsed["unicode_text"], "PS設定データ")
        self.assertEqual(parsed["inline_list"], ["a", "b", "c, d", [1, 2]])
        self.assertEqual(parsed["inline_map"], {"allow": ["env", "tmdl"], "RUN_LIVE_E2E": "1"})
        self.assertEqual(parsed["same_indent_list"], ["alpha", "beta"])
        self.assertEqual(parsed["multiline_flow"], ["one", "two"])
        self.assertEqual(parsed["nested_items"][0]["id"], "R1")
        self.assertEqual(parsed["nested_items"][1]["description"], "first line\nsecond line")

        with self.assertRaises(ConfigError):
            parse_yaml_stdlib("bad: [unclosed")

    def test_stdlib_yaml_matches_pyyaml_on_real_repo_files(self) -> None:
        try:
            yaml = importlib.import_module("yaml")
        except ImportError:
            self.skipTest("PyYAML not installed; stdlib-only environment")

        for root, rel in ((TARGET_REPO, "harness.yaml"), (REPO_ROOT, "harness/profiles/base.yaml")):
            text = (root / rel).read_text(encoding="utf-8")
            self.assertEqual(
                parse_yaml_stdlib(text),
                yaml.safe_load(text),
                msg=f"Stdlib YAML parser diverged from PyYAML on {rel}",
            )

    def test_repo_harness_yaml_invariants(self) -> None:
        cfg_default = load_config(TARGET_REPO)
        cfg_stdlib = load_config(TARGET_REPO, force_stdlib_yaml=True)
        self.assertEqual(cfg_default.to_dict(), cfg_stdlib.to_dict())

        self.assertEqual(cfg_stdlib.project.name, "fabric-model-analyzer")
        self.assertEqual(cfg_stdlib.hooks.targets, ("antigravity", "git", "ci"))
        self.assertNotIn("claude", cfg_stdlib.hooks.targets)

        required_immutable = {
            ".claude/**",
            "harness/core/**",
            "harness/profiles/**",
            "harness/VERSION",
            "harness/cli.py",
            "harness.yaml",
            "harness/project/exceptions.yaml",
            "fabric-items/**",
            "fabric-items-variant/**",
        }
        self.assertTrue(
            required_immutable.issubset(set(cfg_stdlib.anti_tamper.immutable_paths)),
            msg=f"Missing immutable paths: {required_immutable - set(cfg_stdlib.anti_tamper.immutable_paths)}",
        )

        fabric_bi = cfg_stdlib.layer2_static.get("fabric_bi", {})
        self.assertNotIn("--check", json.dumps(fabric_bi))

    def test_extends_merging_json_config_and_compiled_policy_cache(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            profiles = root / "harness" / "profiles"
            profiles.mkdir(parents=True)
            (profiles / "base.yaml").write_text(
                "\n".join(
                    [
                        "schema_version: 1",
                        "anti_tamper:",
                        '  immutable_paths: ["harness/core/**"]',
                        "layer1_arch:",
                        "  banned_patterns:",
                        "    - id: L1.BAN.A",
                        '      regex: "old"',
                        "hooks:",
                        "  targets: [git]",
                        "  ci_provider: github",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            (root / "harness.yaml").write_text(
                "\n".join(
                    [
                        "schema_version: 1",
                        "project:",
                        "  name: sample-proj",
                        "extends:",
                        "  - harness/profiles/base.yaml",
                        "anti_tamper:",
                        '  immutable_paths: [".claude/**"]',
                        "layer1_arch:",
                        "  banned_patterns:",
                        "    - id: L1.BAN.A",
                        '      regex: "updated"',
                        "    - id: L1.BAN.B",
                        '      regex: "extra"',
                        "hooks:",
                        "  targets: [antigravity, git, ci]",
                        "  ci_provider: ado",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )

            cfg = load_config(root, force_stdlib_yaml=True)
            self.assertEqual(
                cfg.anti_tamper.immutable_paths,
                ("harness/core/**", ".claude/**"),
            )
            self.assertEqual(cfg.hooks.targets, ("antigravity", "git", "ci"))
            self.assertEqual(cfg.hooks.ci_provider, "ado")
            banned = cfg.layer1_arch["banned_patterns"]
            self.assertEqual([b["id"] for b in banned], ["L1.BAN.A", "L1.BAN.B"])
            self.assertEqual(banned[0]["regex"], "updated")

            out_policy = root / "harness" / ".generated" / "policy.json"
            compile_policy_json(cfg, out_policy)
            self.assertTrue(out_policy.is_file())
            leftovers = list(out_policy.parent.glob("*.tmp"))
            self.assertEqual(leftovers, [])

            loaded = load_compiled_policy(out_policy, expected_sha256=cfg.source_sha256)
            self.assertIsNotNone(loaded)
            assert loaded is not None
            self.assertEqual(loaded["project"]["name"], "sample-proj")
            self.assertIsNone(load_compiled_policy(out_policy, expected_sha256="stale-hash"))

            json_cfg_path = root / "harness.json"
            json_cfg_path.write_text(
                json.dumps(
                    {
                        "schema_version": 1,
                        "project": {"name": "json-proj"},
                        "extends": ["harness/profiles/base.yaml"],
                    }
                ),
                encoding="utf-8",
            )
            json_cfg = load_config(root, config_path=json_cfg_path)
            self.assertEqual(json_cfg.project.name, "json-proj")
            self.assertIn("harness/core/**", json_cfg.anti_tamper.immutable_paths)

    def test_missing_or_cyclic_extends_raises_config_error(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "harness.yaml").write_text(
                "schema_version: 1\nproject:\n  name: broken\nextends:\n  - harness/profiles/missing.yaml\n",
                encoding="utf-8",
            )
            with self.assertRaises(ConfigError):
                load_config(root, force_stdlib_yaml=True)

            (root / "a.yaml").write_text("extends:\n  - b.yaml\n", encoding="utf-8")
            (root / "b.yaml").write_text("extends:\n  - a.yaml\n", encoding="utf-8")
            (root / "harness.yaml").write_text(
                "schema_version: 1\nproject:\n  name: cycle\nextends:\n  - a.yaml\n",
                encoding="utf-8",
            )
            with self.assertRaises(ConfigError):
                load_config(root, force_stdlib_yaml=True)

    def test_stdlib_yaml_edge_cases_block_apostrophe_bom_and_escapes(self) -> None:
        self.assertEqual(
            parse_yaml_stdlib("items:\n  - |\n    line 1\n    line 2\n"),
            {"items": ["line 1\nline 2\n"]},
        )
        self.assertEqual(
            parse_yaml_stdlib("items:\n  - >\n    line 1\n    line 2\n"),
            {"items": ["line 1 line 2\n"]},
        )
        self.assertEqual(
            parse_yaml_stdlib("desc: user's config # trailing comment\n"),
            {"desc": "user's config"},
        )
        self.assertEqual(
            parse_yaml_stdlib("notes: [user's note, next]\n"),
            {"notes": ["user's note", "next"]},
        )
        self.assertEqual(
            parse_yaml_stdlib("\ufeffschema_version: 1\n"),
            {"schema_version": 1},
        )
        for bad_yaml in (
            r'bad: "\uZZZZ"',
            r'bad: "\U99999999"',
            r'bad: "\xGG"',
            r'bad: "\u12"',
            r'bad: "\u+041"',
            r'bad: "\u 041"',
            r'bad: "\u0x41"',
            r'bad: "\x+1"',
            r'bad: "\U+0000041"',
        ):
            with self.assertRaises(ConfigError, msg=f"Expected ConfigError for {bad_yaml}"):
                parse_yaml_stdlib(bad_yaml)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "harness.yaml").write_text(
                "\n".join(
                    [
                        "schema_version: 1",
                        "project:",
                        "  name: null-fields",
                        "  description: null",
                        "  default_base_branch: null",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            null_cfg = load_config(root, force_stdlib_yaml=True)
            self.assertEqual(null_cfg.project.description, "")
            self.assertEqual(null_cfg.project.default_base_branch, "main")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "harness.yaml").write_bytes(
                "\ufeffschema_version: 1\nproject:\n  name: bom-proj\n".encode("utf-8")
            )
            cfg = load_config(root, force_stdlib_yaml=True)
            self.assertEqual(cfg.project.name, "bom-proj")

    def test_string_where_list_expected_and_bool_schema_version_raise_config_error(self) -> None:
        bad_configs = [
            'schema_version: 1\nproject:\n  name: p\nanti_tamper:\n  immutable_paths: ".claude/**"\n',
            'schema_version: 1\nproject:\n  name: p\nhooks:\n  targets: "antigravity"\n',
            'schema_version: 1\nproject:\n  name: p\nrisk_tiers:\n  tier1_globs: "docs/manual/**"\n',
            "schema_version: true\nproject:\n  name: p\n",
        ]
        for content in bad_configs:
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                (root / "harness.yaml").write_text(content, encoding="utf-8")
                with self.assertRaises(ConfigError, msg=f"Expected ConfigError for:\n{content}"):
                    load_config(root, force_stdlib_yaml=True)

    def test_invalid_exception_date_fails_cleanly_in_config_and_cli(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "harness" / "project").mkdir(parents=True)
            (root / "harness.yaml").write_text(
                "schema_version: 1\nproject:\n  name: bad-exc\n",
                encoding="utf-8",
            )
            (root / "harness" / "project" / "exceptions.yaml").write_text(
                "\n".join(
                    [
                        "exceptions:",
                        "  - id: EXC-BAD-DATE",
                        "    rule_id: L2.X",
                        '    path_glob: "src/**"',
                        "    owner: alice",
                        "    reason: test",
                        "    ticket: AB#1",
                        '    expires_on: "2026-02-31"',
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            with self.assertRaises(ConfigError):
                load_config(root, force_stdlib_yaml=True)

            err_buf = io.StringIO()
            with patch("sys.stderr", err_buf):
                rc = cli.main(["check", "--repo-root", str(root)])
            self.assertEqual(rc, 2)
            self.assertIn("harness error:", err_buf.getvalue())


class TestRunnerAndAutoDiscovery(unittest.TestCase):
    def test_auto_discovery_from_package_and_project_rules(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            rules_dir = root / "harness" / "project" / "rules"
            rules_dir.mkdir(parents=True)
            (rules_dir / "custom_rule.py").write_text(
                "\n".join(
                    [
                        "from harness.core.schema import Finding",
                        "class _ProjectRule:",
                        '    id = "PROJ.CUSTOM.001"',
                        '    layer = "L2_STATIC"',
                        '    scope = "code"',
                        "    fast = True",
                        "    def run(self, ctx):",
                        "        return []",
                        "def register_checks(config):",
                        "    return [_ProjectRule()]",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )

            pkg_name = "_harness_mock_pkg_for_test"
            sub_name = f"{pkg_name}.sample_plugin"
            fake_pkg = types.ModuleType(pkg_name)
            fake_sub = types.ModuleType(sub_name)
            setattr(fake_sub, "CHECKS", [_StubCheck("CORE.MOCK.001")])

            cfg = load_config(TARGET_REPO, force_stdlib_yaml=True)
            with patch.dict(sys.modules, {pkg_name: fake_pkg, sub_name: fake_sub}):
                plugins = discover_checks(
                    root,
                    cfg,
                    packages=(sub_name, "harness.core.nonexistent_pkg"),
                    project_rules_dir=rules_dir,
                )

            self.assertEqual([p.id for p in plugins], ["CORE.MOCK.001", "PROJ.CUSTOM.001"])

            dup_sub = types.ModuleType(f"{pkg_name}.dup_plugin")
            setattr(dup_sub, "CHECKS", [_StubCheck("CORE.MOCK.001")])
            with patch.dict(sys.modules, {sub_name: fake_sub, f"{pkg_name}.dup_plugin": dup_sub}):
                with self.assertRaises(HarnessRunnerError):
                    discover_checks(
                        root,
                        cfg,
                        packages=(sub_name, f"{pkg_name}.dup_plugin"),
                        project_rules_dir=root / "no-such-dir",
                    )

    def test_project_rule_with_dataclass_and_future_annotations(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            rules_dir = root / "harness" / "project" / "rules"
            rules_dir.mkdir(parents=True)
            (rules_dir / "dc_rule.py").write_text(
                "\n".join(
                    [
                        "from __future__ import annotations",
                        "from dataclasses import dataclass",
                        "@dataclass(frozen=True)",
                        "class MyRule:",
                        '    id: str = "PROJ.DC.001"',
                        '    layer: str = "L2_STATIC"',
                        '    scope: str = "code"',
                        "    fast: bool = True",
                        "    def run(self, ctx):",
                        "        return []",
                        "CHECKS = [MyRule()]",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            cfg = load_config(TARGET_REPO, force_stdlib_yaml=True)
            plugins = discover_checks(root, cfg, packages=(), project_rules_dir=rules_dir)
            self.assertEqual([p.id for p in plugins], ["PROJ.DC.001"])

            (rules_dir / "broken_rule.py").write_text(
                "raise RuntimeError('boom')\n",
                encoding="utf-8",
            )
            with self.assertRaises(HarnessRunnerError):
                discover_checks(root, cfg, packages=(), project_rules_dir=rules_dir)
            self.assertNotIn("harness_project_rule_broken_rule", sys.modules)

    def test_runner_filtering_strict_and_waivers(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "harness" / "project").mkdir(parents=True)
            (root / "harness" / "project" / "exceptions.yaml").write_text(
                "\n".join(
                    [
                        "exceptions:",
                        "  - id: EXC-ACTIVE",
                        "    rule_id: L2.WARN.ACTIVE",
                        '    path_glob: "src/**"',
                        "    owner: bob",
                        "    reason: Approved migration window",
                        "    ticket: AB#500",
                        '    expires_on: "2027-01-01"',
                        "  - id: EXC-EXPIRED",
                        "    rule_id: L2.ERR.EXPIRED",
                        '    path_glob: "src/**"',
                        "    owner: bob",
                        "    reason: Old waiver",
                        "    ticket: AB#400",
                        '    expires_on: "2025-01-01"',
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            (root / "harness.yaml").write_text(
                "schema_version: 1\nproject:\n  name: runner-test\n",
                encoding="utf-8",
            )
            cfg = load_config(root, force_stdlib_yaml=True)

            fast_code = _StubCheck(
                "fast_code",
                scope="code",
                fast=True,
                findings=[
                    Finding(
                        rule_id="L2.WARN.ACTIVE",
                        layer="L2_STATIC",
                        scope="code",
                        severity="warn",
                        path="src/a.py",
                        line=3,
                        message="Active waived warning",
                        fix_hint="Clean up later.",
                    ),
                    Finding(
                        rule_id="L2.WARN.UNWAIVED",
                        layer="L2_STATIC",
                        scope="code",
                        severity="warn",
                        path="src/b.py",
                        line=4,
                        message="Unwaived warning",
                        fix_hint="Fix warning.",
                    ),
                ],
            )
            slow_code = _StubCheck(
                "slow_code",
                scope="code",
                fast=False,
                findings=[
                    Finding(
                        rule_id="L2.ERR.EXPIRED",
                        layer="L2_STATIC",
                        scope="code",
                        severity="error",
                        path="src/c.py",
                        line=5,
                        message="Expired waiver error",
                        fix_hint="Fix root cause.",
                    )
                ],
            )
            fast_docs = _StubCheck("fast_docs", scope="docs", fast=True, findings=[])

            res_fast = run_checks(
                root,
                cfg,
                mode="fast",
                scope="all",
                tier=2,
                strict=False,
                plugins=[fast_code, slow_code, fast_docs],
                changed_files=(),
                today=date(2026, 12, 9),
            )
            self.assertEqual(res_fast.exit_code, 0)
            self.assertEqual(res_fast.checks_run, ("fast_code", "fast_docs"))
            self.assertEqual(res_fast.checks_skipped, ("slow_code",))
            self.assertEqual(res_fast.waived_count, 1)
            self.assertEqual(res_fast.warnings_count, 1)

            res_strict = run_checks(
                root,
                cfg,
                mode="fast",
                scope="code",
                tier=2,
                strict=True,
                plugins=[fast_code, slow_code, fast_docs],
                changed_files=(),
                today=date(2026, 12, 9),
            )
            self.assertEqual(res_strict.exit_code, 1)
            self.assertEqual(res_strict.checks_run, ("fast_code",))

            res_full = run_checks(
                root,
                cfg,
                mode="full",
                scope="all",
                tier=2,
                plugins=[fast_code, slow_code, fast_docs],
                changed_files=(),
                today=date(2026, 12, 9),
            )
            self.assertEqual(res_full.exit_code, 1)
            self.assertEqual(res_full.errors_count, 1)
            expired_finding = [f for f in res_full.findings if f.rule_id == "L2.ERR.EXPIRED"][0]
            self.assertIsNone(expired_finding.waived_by)

    def test_risk_tier_classification(self) -> None:
        cfg = load_config(TARGET_REPO, force_stdlib_yaml=True)
        tiers = cfg.risk_tiers
        self.assertEqual(classify_risk_tier([], tiers), 1)
        self.assertEqual(classify_risk_tier(["docs/manual/guide.md"], tiers), 1)
        self.assertEqual(classify_risk_tier([".scratch/notes.md"], tiers), 1)
        self.assertEqual(classify_risk_tier(["src/fabric_analyzer/x.py"], tiers), 2)
        self.assertEqual(
            classify_risk_tier(["docs/design/130-thinh-redesign-unified-design.md"], tiers),
            2,
        )
        self.assertEqual(classify_risk_tier(["docs/reports/01-test.md"], tiers), 2)
        self.assertEqual(
            classify_risk_tier(["docs/manual/guide.md", "src/fabric_analyzer/x.py"], tiers),
            2,
        )
        self.assertEqual(classify_risk_tier(["harness/core/schema.py"], tiers), 3)
        self.assertEqual(classify_risk_tier([".claude/settings.json"], tiers), 3)
        self.assertEqual(classify_risk_tier(["docs/manual/guide.md", "harness/cli.py"], tiers), 3)
        self.assertEqual(classify_risk_tier(["docs/reports/01-customer-summary.md"], tiers), 3)
        self.assertEqual(classify_risk_tier(["unclassified.txt"], tiers), 2)

    def test_run_checks_auto_tier_relativizes_absolute_changed_files(self) -> None:
        cfg = load_config(TARGET_REPO, force_stdlib_yaml=True)
        probe_tier3 = _StubCheck("probe_t3")
        tier3_res = run_checks(
            REPO_ROOT,
            cfg,
            mode="fast",
            tier="auto",
            plugins=[probe_tier3],
            changed_files=[str(REPO_ROOT / ".claude" / "settings.json")],
        )
        self.assertEqual(probe_tier3.seen_contexts[0].changed_files, (".claude/settings.json",))
        self.assertEqual(tier3_res.risk_tier, 3)

        probe_tier1 = _StubCheck("probe_t1")
        tier1_res = run_checks(
            REPO_ROOT,
            cfg,
            mode="fast",
            tier="auto",
            plugins=[probe_tier1],
            changed_files=[str(REPO_ROOT / "docs" / "manual" / "guide.md")],
        )
        self.assertEqual(probe_tier1.seen_contexts[0].changed_files, ("docs/manual/guide.md",))
        self.assertEqual(tier1_res.risk_tier, 1)

    def test_check_context_iter_files_changed_only_vs_full(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "src").mkdir()
            (root / ".git").mkdir()
            (root / "src" / "a.py").write_text("x = 1\n", encoding="utf-8")
            (root / "src" / "b.py").write_text("y = 2\n", encoding="utf-8")
            (root / ".git" / "ignored.py").write_text("z = 3\n", encoding="utf-8")

            cfg = load_config(TARGET_REPO, force_stdlib_yaml=True)
            ctx_full = CheckContext(repo_root=root, config=cfg, changed_only=False)
            full_rels = [ctx_full.rel_path(p) for p in ctx_full.iter_files(include_globs=("**/*.py",))]
            self.assertEqual(full_rels, ["src/a.py", "src/b.py"])

            ctx_changed = CheckContext(
                repo_root=root,
                config=cfg,
                changed_only=True,
                target_files=("src/b.py",),
            )
            changed_rels = [ctx_changed.rel_path(p) for p in ctx_changed.iter_files(include_globs=("**/*.py",))]
            self.assertEqual(changed_rels, ["src/b.py"])


class TestCliEntrypoint(unittest.TestCase):
    def test_cli_check_subprocess_formats_and_no_default_policy_write(self) -> None:
        for fmt in ("text", "json", "sarif"):
            proc = subprocess.run(
                [sys.executable, str(REPO_ROOT / "harness" / "cli.py"), "check", "--fast", "--format", fmt],
                cwd=str(TARGET_REPO),
                capture_output=True,
                text=True,
                encoding="utf-8",
                check=False,
            )
            self.assertIn(proc.returncode, (0, 1), msg=f"format={fmt} stderr={proc.stderr}")
            if fmt == "json":
                payload = json.loads(proc.stdout)
                self.assertIn(payload["status"], ("pass", "fail"))
            elif fmt == "sarif":
                sarif = json.loads(proc.stdout)
                self.assertEqual(sarif["version"], "2.1.0")
            else:
                self.assertTrue("PASS" in proc.stdout or "FAIL" in proc.stdout, msg=proc.stdout)

        with tempfile.TemporaryDirectory() as tmp:
            temp_repo = Path(tmp)
            (temp_repo / "harness.yaml").write_text(
                "schema_version: 1\nproject:\n  name: isolated-cli-test\n",
                encoding="utf-8",
            )
            default_policy = temp_repo / "harness" / ".generated" / "policy.json"
            explicit_policy = temp_repo / "custom-policy.json"

            proc_default = subprocess.run(
                [
                    sys.executable,
                    str(REPO_ROOT / "harness" / "cli.py"),
                    "check",
                    "--fast",
                    "--format",
                    "json",
                    "--repo-root",
                    str(temp_repo),
                ],
                cwd=str(temp_repo),
                capture_output=True,
                text=True,
                encoding="utf-8",
                check=False,
            )
            self.assertEqual(proc_default.returncode, 0, msg=proc_default.stderr)
            self.assertFalse(
                default_policy.exists(),
                msg="check must not create harness/.generated/policy.json without --compile-policy",
            )

            proc_compile = subprocess.run(
                [
                    sys.executable,
                    str(REPO_ROOT / "harness" / "cli.py"),
                    "check",
                    "--fast",
                    "--format",
                    "json",
                    "--repo-root",
                    str(temp_repo),
                    "--compile-policy",
                    str(explicit_policy),
                ],
                cwd=str(temp_repo),
                capture_output=True,
                text=True,
                encoding="utf-8",
                check=False,
            )
            self.assertEqual(proc_compile.returncode, 0, msg=proc_compile.stderr)
            self.assertTrue(explicit_policy.is_file())
            self.assertFalse(default_policy.exists())
            compiled = load_compiled_policy(explicit_policy)
            self.assertIsNotNone(compiled)
            assert compiled is not None
            self.assertEqual(compiled["project"]["name"], "isolated-cli-test")

    def test_cli_compile_policy_writes_explicit_target_only(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out_path = Path(tmp) / "policy.json"
            proc = subprocess.run(
                [
                    sys.executable,
                    str(REPO_ROOT / "harness" / "cli.py"),
                    "check",
                    "--fast",
                    "--format",
                    "json",
                    "--compile-policy",
                    str(out_path),
                ],
                cwd=str(TARGET_REPO),
                capture_output=True,
                text=True,
                encoding="utf-8",
                check=False,
            )
            self.assertIn(proc.returncode, (0, 1), msg=proc.stderr)
            compiled = load_compiled_policy(out_path)
            self.assertIsNotNone(compiled)
            assert compiled is not None
            self.assertEqual(compiled["project"]["name"], "fabric-model-analyzer")
            self.assertIn(".claude/**", compiled["anti_tamper"]["immutable_paths"])

    def test_uninstalled_subcommands_exit_2(self) -> None:
        custom_specs = dict(cli.SUBCOMMAND_SPECS)
        custom_specs["uninstalled-demo"] = ("Uninstalled demo", ("harness.core._nonexistent_subcmd",))
        for cmd in ("uninstalled-demo",):
            stderr_buf = io.StringIO()
            with patch("sys.stderr", stderr_buf):
                rc = cli.main([cmd, "--some-future-flag"], specs=custom_specs)
            self.assertEqual(rc, 2, msg=f"Subcommand {cmd} should exit 2 when uninstalled")
            self.assertIn("not yet installed", stderr_buf.getvalue())

    def test_version_flag_precedence_over_uninstalled_subcommand(self) -> None:
        custom_specs = dict(cli.SUBCOMMAND_SPECS)
        custom_specs["uninstalled-demo"] = ("Uninstalled demo", ("harness.core._nonexistent_subcmd",))
        out_buf, err_buf = io.StringIO(), io.StringIO()
        with patch("sys.stdout", out_buf), patch("sys.stderr", err_buf):
            rc = cli.main(["--version", "uninstalled-demo"], specs=custom_specs)
        self.assertEqual(rc, 0)
        self.assertIn("harness ", out_buf.getvalue())
        self.assertEqual(err_buf.getvalue(), "")

        err_after = io.StringIO()
        with patch("sys.stderr", err_after):
            rc_after = cli.main(["uninstalled-demo", "--version"], specs=custom_specs)
        self.assertEqual(rc_after, 2)
        self.assertIn("not yet installed", err_after.getvalue())

    def test_dynamic_subcommand_plugin_dispatch(self) -> None:
        captured: dict[str, object] = {}

        class _MockVerifyCommand:
            name = "verify"
            help = "Mock verify plugin"

            def configure_parser(self, parser: argparse.ArgumentParser) -> None:
                parser.add_argument("--contract", required=True)

            def run(self, args: argparse.Namespace, repo_root: Path) -> int:
                captured["contract"] = args.contract
                captured["repo_root"] = repo_root
                return 0

        mod_name = "_harness_mock_verify_cmd"
        fake_mod = types.ModuleType(mod_name)
        setattr(fake_mod, "CLI_COMMAND", _MockVerifyCommand())

        custom_specs = dict(cli.SUBCOMMAND_SPECS)
        custom_specs["verify"] = ("Mock verify", (mod_name,))

        with patch.dict(sys.modules, {mod_name: fake_mod}):
            rc = cli.main(["verify", "--contract", "offline-unit-parity"], specs=custom_specs)

        self.assertEqual(rc, 0)
        self.assertEqual(captured["contract"], "offline-unit-parity")


if __name__ == "__main__":
    unittest.main()
