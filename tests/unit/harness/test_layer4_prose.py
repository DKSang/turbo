"""Unit tests for Ticket 08: Layer 4 governance, waivers, AGENTS.md matrix, graduate, and audit."""

from __future__ import annotations

from datetime import date
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

from harness import cli
from harness.core.config import load_config
from harness.core.layer4_prose.agents_gen import (
    RULES_END_MARKER,
    RULES_START_MARKER,
    check_agents_md,
    merge_agents_markdown,
    render_rules_matrix,
    write_agents_md,
)
from harness.core.layer4_prose.exceptions import (
    DISALLOWED_OWNER_HANDLES,
    active_waivers,
    is_disallowed_owner,
    validate_exceptions,
)
from harness.core.layer4_prose.garden import (
    format_version_manifest,
    render_audit_json,
    render_audit_text,
    run_audit,
    verify_version_manifest,
)
from harness.core.layer4_prose.graduate import (
    GraduationError,
    audit_incidents,
    detect_repeat_incidents,
    log_incident,
    scaffold_from_incident,
)
from harness.core.runner import discover_checks
from harness.core.schema import (
    CheckContext,
    CheckPlugin,
    Finding,
    HarnessConfig,
    Layer,
    Scope,
)

REPO_ROOT = Path(__file__).resolve().parents[3]  # engine root (this repo)
TARGET_REPO = REPO_ROOT / "tests" / "fixtures" / "target_repo"  # stand-in target repo owning harness.yaml


class _StubPlugin:
    def __init__(
        self,
        plugin_id: str,
        *,
        layer: Layer = "L2_STATIC",
        scope: Scope = "code",
        fast: bool = True,
    ) -> None:
        self.id = plugin_id
        self.layer = layer
        self.scope = scope
        self.fast = fast

    def run(self, ctx: CheckContext) -> list[Finding]:
        return []


def _create_minimal_repo(root: Path, *, extra_yaml: str = "") -> HarnessConfig:
    (root / "src").mkdir(parents=True, exist_ok=True)
    (root / "src" / "app.py").write_text("VALUE = 1\n", encoding="utf-8")
    (root / "harness" / "core").mkdir(parents=True, exist_ok=True)
    (root / "harness" / "profiles").mkdir(parents=True, exist_ok=True)
    (root / "harness" / "project").mkdir(parents=True, exist_ok=True)
    (root / "harness" / "cli.py").write_text("# stub cli\n", encoding="utf-8")
    (root / "harness" / "core" / "engine.py").write_text("ENGINE_VER = 1\n", encoding="utf-8")
    (root / "harness" / "profiles" / "base.yaml").write_text("schema_version: 1\n", encoding="utf-8")

    harness_yaml = "\n".join(
        [
            "schema_version: 1",
            "project:",
            "  name: sample-portable-repo",
            "layer4_prose:",
            "  agents_md:",
            "    path: AGENTS.md",
            "    max_lines: 100",
            "    max_tokens_approx: 1800",
            "    context_pointers:",
            '      - { topic: "Architecture", path: "docs/arch.md" }',
            "    prose_only_rules:",
            '      - { rule: "Escalate ambiguous metric definitions", note: "PROSE-ONLY (judgment)" }',
            "  exceptions_file: harness/project/exceptions.yaml",
            "  incidents_file: harness/project/incidents.jsonl",
            "  max_exception_days: 90",
            extra_yaml,
        ]
    )
    (root / "harness.yaml").write_text(harness_yaml.strip() + "\n", encoding="utf-8")
    return load_config(root, force_stdlib_yaml=True)


class TestExceptionsGovernance(unittest.TestCase):
    def test_valid_human_waiver_passes_without_pyyaml(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cfg = _create_minimal_repo(root)
            (root / "harness" / "project" / "exceptions.yaml").write_text(
                "\n".join(
                    [
                        "schema_version: 1",
                        "max_ttl_days: 90",
                        "exceptions:",
                        "  - id: EXC-001",
                        "    rule_id: L2.ESC.UNAPPROVED_SUPPRESSION",
                        '    path_glob: "src/*.py"',
                        '    owner: "alice"',
                        '    reason: "Upstream library lacks py.typed stubs"',
                        '    ticket: "JIRA-101"',
                        '    created_on: "2026-12-01"',
                        '    expires_on: "2027-02-15"',
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            with patch.dict(sys.modules, {"yaml": None}):
                res = validate_exceptions(
                    root,
                    cfg,
                    today=date(2026, 12, 9),
                    strict=True,
                )
            self.assertEqual(res.findings, ())
            self.assertEqual(len(res.records), 1)
            self.assertEqual(res.records[0].id, "EXC-001")

    def test_expired_waiver_is_hard_error_while_expiry_day_is_still_valid(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cfg = _create_minimal_repo(root)
            (root / "harness" / "project" / "exceptions.yaml").write_text(
                "\n".join(
                    [
                        "schema_version: 1",
                        "exceptions:",
                        "  - id: EXC-EXP",
                        "    rule_id: L2.PY.TYPE_IGNORE",
                        '    path_glob: "src/app.py"',
                        '    owner: "alice"',
                        '    reason: "Temporary migration shim"',
                        '    ticket: "JIRA-102"',
                        '    expires_on: "2026-12-09"',
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            same_day = validate_exceptions(root, cfg, today=date(2026, 12, 9))
            self.assertEqual(same_day.findings, ())

            next_day = validate_exceptions(root, cfg, today=date(2026, 12, 10))
            expired_findings = [f for f in next_day.findings if f.rule_id == "L4.EXC.EXPIRED"]
            self.assertEqual(len(expired_findings), 1)
            self.assertEqual(expired_findings[0].severity, "error")

    def test_all_ai_owner_handles_rejected_and_humans_accepted(self) -> None:
        expected_ai = {
            "ai",
            "agent",
            "ai-agent",
            "antigravity",
            "bot",
            "claude",
            "copilot",
            "codex",
            "cursor",
            "gemini",
            "gpt",
            "llm",
            "assistant",
            "openai",
            "anthropic",
        }
        self.assertTrue(expected_ai.issubset(DISALLOWED_OWNER_HANDLES))
        for handle in sorted(expected_ai | {"@claude", "claude-code", "dependabot[bot]", "coding-agent"}):
            self.assertTrue(is_disallowed_owner(handle), msg=f"Should reject owner {handle!r}")
        for human in ("alice", "bob.smith", "j_doe", "sanbo"):
            self.assertFalse(is_disallowed_owner(human), msg=f"Should accept human owner {human!r}")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cfg = _create_minimal_repo(root)
            (root / "harness" / "project" / "exceptions.yaml").write_text(
                "\n".join(
                    [
                        "schema_version: 1",
                        "exceptions:",
                        "  - id: EXC-AI-1",
                        "    rule_id: L2.PY.TYPE_IGNORE",
                        '    path_glob: "src/app.py"',
                        '    owner: "ai-agent"',
                        '    reason: "Self-approved"',
                        '    ticket: "JIRA-103"',
                        '    expires_on: "2027-01-15"',
                        "  - id: EXC-AI-2",
                        "    rule_id: L2.PY.TYPE_IGNORE",
                        '    path_glob: "src/app.py"',
                        '    owner: "claude"',
                        '    reason: "Self-approved"',
                        '    ticket: "JIRA-104"',
                        '    expires_on: "2027-01-15"',
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            res = validate_exceptions(root, cfg, today=date(2026, 12, 9))
            owner_errs = [f for f in res.findings if f.rule_id == "L4.EXC.NON_HUMAN_OWNER"]
            self.assertEqual(len(owner_errs), 2)
            self.assertTrue(all(f.severity == "error" for f in owner_errs))

    def test_ttl_exceeding_90_days_rejected_with_and_without_created_on(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cfg = _create_minimal_repo(root)
            (root / "harness" / "project" / "exceptions.yaml").write_text(
                "\n".join(
                    [
                        "schema_version: 1",
                        "exceptions:",
                        "  - id: EXC-LONG-1",
                        "    rule_id: L2.PY.TYPE_IGNORE",
                        '    path_glob: "src/app.py"',
                        '    owner: "alice"',
                        '    reason: "Too long from today"',
                        '    ticket: "JIRA-105"',
                        '    expires_on: "2027-06-01"',
                        "  - id: EXC-LONG-2",
                        "    rule_id: L2.PY.TYPE_IGNORE",
                        '    path_glob: "src/app.py"',
                        '    owner: "alice"',
                        '    reason: "Too long from created_on"',
                        '    ticket: "JIRA-106"',
                        '    created_on: "2026-09-01"',
                        '    expires_on: "2026-12-20"',
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            res = validate_exceptions(root, cfg, today=date(2026, 12, 9))
            ttl_errs = [f for f in res.findings if f.rule_id == "L4.EXC.TTL_EXCEEDED"]
            self.assertEqual(len(ttl_errs), 2)
            self.assertTrue(all(f.severity == "error" for f in ttl_errs))

    def test_orphaned_glob_warns_normally_and_errors_in_strict(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cfg = _create_minimal_repo(root)
            (root / "harness" / "project" / "exceptions.yaml").write_text(
                "\n".join(
                    [
                        "schema_version: 1",
                        "exceptions:",
                        "  - id: EXC-ORPHAN",
                        "    rule_id: L2.PY.TYPE_IGNORE",
                        '    path_glob: "src/deleted_module/**/*.py"',
                        '    owner: "alice"',
                        '    reason: "File was removed"',
                        '    ticket: "JIRA-107"',
                        '    expires_on: "2027-01-15"',
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            non_strict = validate_exceptions(root, cfg, today=date(2026, 12, 9), strict=False)
            self.assertEqual(len(non_strict.findings), 1)
            self.assertEqual(non_strict.findings[0].rule_id, "L4.EXC.ORPHANED")
            self.assertEqual(non_strict.findings[0].severity, "warn")

            strict_res = validate_exceptions(root, cfg, today=date(2026, 12, 9), strict=True)
            self.assertEqual(len(strict_res.findings), 1)
            self.assertEqual(strict_res.findings[0].severity, "error")

    def test_missing_required_fields_and_duplicate_ids_flagged(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cfg = _create_minimal_repo(root)
            (root / "harness" / "project" / "exceptions.yaml").write_text(
                "\n".join(
                    [
                        "schema_version: 1",
                        "exceptions:",
                        "  - id: EXC-DUP",
                        "    rule_id: L2.PY.TYPE_IGNORE",
                        '    path_glob: "src/app.py"',
                        '    owner: "alice"',
                        '    reason: "Valid first"',
                        '    ticket: "JIRA-108"',
                        '    expires_on: "2027-01-10"',
                        "  - id: EXC-DUP",
                        "    rule_id: L2.PY.TYPE_IGNORE",
                        '    path_glob: "src/app.py"',
                        '    owner: "alice"',
                        '    expires_on: "2026-02-30"',
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            res = validate_exceptions(root, cfg, today=date(2026, 12, 9))
            schema_errs = [f for f in res.findings if f.rule_id == "L4.EXC.INVALID_SCHEMA"]
            self.assertGreaterEqual(len(schema_errs), 3)

    def test_non_utf8_exceptions_yaml_returns_invalid_schema_finding(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cfg = _create_minimal_repo(root)
            (root / "harness" / "project" / "exceptions.yaml").write_bytes(b"\xff\xfe\x00bad-utf8")
            res = validate_exceptions(root, cfg, today=date(2026, 12, 9))
            self.assertEqual(res.records, ())
            self.assertTrue(
                any(
                    f.rule_id == "L4.EXC.INVALID_SCHEMA" and f.severity == "error"
                    for f in res.findings
                )
            )

    def test_invalid_waivers_excluded_from_records_and_out_of_repo_glob_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            parent = Path(tmp)
            root = parent / "repo"
            root.mkdir()
            (parent / "outside.py").write_text("SECRET = 1\n", encoding="utf-8")
            cfg = _create_minimal_repo(root)
            (root / "harness" / "project" / "exceptions.yaml").write_text(
                "\n".join(
                    [
                        "schema_version: 1",
                        "exceptions:",
                        "  - id: EXC-VALID",
                        "    rule_id: L2.PY.TYPE_IGNORE",
                        '    path_glob: "src/app.py"',
                        '    owner: "alice"',
                        '    reason: "Only valid waiver"',
                        '    ticket: "JIRA-200"',
                        '    created_on: "2026-12-01"',
                        '    expires_on: "2027-01-15"',
                        "  - id: EXC-EXPIRED",
                        "    rule_id: L2.PY.TYPE_IGNORE",
                        '    path_glob: "src/app.py"',
                        '    owner: "alice"',
                        '    reason: "Expired"',
                        '    ticket: "JIRA-201"',
                        '    expires_on: "2026-12-01"',
                        "  - id: EXC-OVER-TTL",
                        "    rule_id: L2.PY.TYPE_IGNORE",
                        '    path_glob: "src/app.py"',
                        '    owner: "alice"',
                        '    reason: "Over TTL"',
                        '    ticket: "JIRA-202"',
                        '    expires_on: "2029-01-01"',
                        "  - id: EXC-VALID",
                        "    rule_id: L2.PY.TYPE_IGNORE",
                        '    path_glob: "src/app.py"',
                        '    owner: "alice"',
                        '    reason: "Duplicate ID"',
                        '    ticket: "JIRA-203"',
                        '    expires_on: "2027-01-15"',
                        "  - id: EXC-BAD-CREATED",
                        "    rule_id: L2.PY.TYPE_IGNORE",
                        '    path_glob: "src/app.py"',
                        '    owner: "alice"',
                        '    reason: "Bad created_on"',
                        '    ticket: "JIRA-204"',
                        '    created_on: "2026-02-31"',
                        '    expires_on: "2027-01-15"',
                        "  - id: EXC-BEFORE-CREATED",
                        "    rule_id: L2.PY.TYPE_IGNORE",
                        '    path_glob: "src/app.py"',
                        '    owner: "alice"',
                        '    reason: "expires_on < created_on"',
                        '    ticket: "JIRA-205"',
                        '    created_on: "2026-12-20"',
                        '    expires_on: "2026-12-10"',
                        "  - id: EXC-AGENT-PREFIX",
                        "    rule_id: L2.PY.TYPE_IGNORE",
                        '    path_glob: "src/app.py"',
                        '    owner: "agent-1"',
                        '    reason: "Agent prefix"',
                        '    ticket: "JIRA-206"',
                        '    expires_on: "2027-01-15"',
                        "  - id: EXC-AGENT-UNDER",
                        "    rule_id: L2.PY.TYPE_IGNORE",
                        '    path_glob: "src/app.py"',
                        '    owner: "agent_01"',
                        '    reason: "Agent underscore"',
                        '    ticket: "JIRA-207"',
                        '    expires_on: "2027-01-15"',
                        "  - id: EXC-TRAVERSAL",
                        "    rule_id: L2.PY.TYPE_IGNORE",
                        '    path_glob: "../outside.py"',
                        '    owner: "alice"',
                        '    reason: "Path traversal"',
                        '    ticket: "JIRA-208"',
                        '    expires_on: "2027-01-15"',
                        "  - id: EXC-ABS-POSIX",
                        "    rule_id: L2.PY.TYPE_IGNORE",
                        '    path_glob: "/etc/passwd"',
                        '    owner: "alice"',
                        '    reason: "Abs path"',
                        '    ticket: "JIRA-209"',
                        '    expires_on: "2027-01-15"',
                        "  - id: EXC-ABS-WIN",
                        "    rule_id: L2.PY.TYPE_IGNORE",
                        '    path_glob: "C:/secret.py"',
                        '    owner: "alice"',
                        '    reason: "Drive path"',
                        '    ticket: "JIRA-210"',
                        '    expires_on: "2027-01-15"',
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            self.assertTrue(is_disallowed_owner("agent-1"))
            self.assertTrue(is_disallowed_owner("agent_01"))

            res = validate_exceptions(root, cfg, today=date(2026, 12, 9))
            self.assertEqual([r.id for r in res.records], ["EXC-VALID"])
            self.assertEqual(
                [r.id for r in active_waivers(res.records, today=date(2026, 12, 9))],
                ["EXC-VALID"],
            )
            path_errs = [f for f in res.findings if f.rule_id == "L4.EXC.INVALID_PATH"]
            self.assertEqual(len(path_errs), 3)
            self.assertTrue(all(f.severity == "error" for f in path_errs))
            self.assertFalse(any(f.rule_id == "L4.EXC.ORPHANED" for f in res.findings))


class TestAgentsMatrixAndBudget(unittest.TestCase):
    def test_idempotent_marker_render_preserves_user_sections(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cfg = _create_minimal_repo(root)
            plugins = (
                _StubPlugin("L1.TAX.QUARANTINE", layer="L1_ARCH", scope="code"),
                _StubPlugin("escape_hatches", layer="L2_STATIC", scope="code"),
            )
            agents_file = root / "AGENTS.md"
            original = (
                "## Agent skills\n\n"
                "See `docs/agents/issue-tracker.md`.\n\n"
                f"{RULES_START_MARKER}\nold stale content\n{RULES_END_MARKER}\n\n"
                "## Footer Note\n\nKeep this untouched.\n"
            )
            agents_file.write_text(original, encoding="utf-8")

            before = check_agents_md(root, cfg, plugins=plugins)
            self.assertTrue(before.has_markers)
            self.assertFalse(before.matrix_up_to_date)
            self.assertTrue(any(f.rule_id == "L4.AGENTS.MATRIX_DRIFT" for f in before.findings))

            first = write_agents_md(root, cfg, plugins=plugins)
            self.assertEqual(first.findings, ())
            self.assertTrue(first.matrix_up_to_date)
            content_after_first = agents_file.read_text(encoding="utf-8")
            self.assertIn("See `docs/agents/issue-tracker.md`.", content_after_first)
            self.assertIn("## Footer Note\n\nKeep this untouched.", content_after_first)
            self.assertIn("PROSE-ONLY (judgment)", content_after_first)
            self.assertIn("`L1.TAX.QUARANTINE`", content_after_first)
            self.assertIn("`escape_hatches`", content_after_first)

            second = write_agents_md(root, cfg, plugins=plugins)
            self.assertEqual(second.findings, ())
            self.assertEqual(agents_file.read_text(encoding="utf-8"), content_after_first)

    def test_agents_md_over_100_lines_fails_budget(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cfg = _create_minimal_repo(root)
            plugins = (_StubPlugin("escape_hatches", layer="L2_STATIC", scope="code"),)
            block = render_rules_matrix(cfg, plugins)
            filler = "\n".join(f"- filler line {i}" for i in range(1, 105))
            (root / "AGENTS.md").write_text(merge_agents_markdown(filler, block), encoding="utf-8")

            res = check_agents_md(root, cfg, plugins=plugins)
            self.assertGreater(res.line_count, 100)
            budget_errs = [f for f in res.findings if f.rule_id == "L4.AGENTS.LINE_BUDGET"]
            self.assertEqual(len(budget_errs), 1)
            self.assertEqual(budget_errs[0].severity, "error")

    def test_write_check_only_does_not_mutate_disk(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cfg = _create_minimal_repo(root)
            agents_file = root / "AGENTS.md"
            agents_file.write_text("# User Guide\n\nNo markers yet.\n", encoding="utf-8")
            before_bytes = agents_file.read_bytes()

            res = write_agents_md(root, cfg, plugins=(), check_only=True)
            self.assertEqual(agents_file.read_bytes(), before_bytes)
            self.assertTrue(any(f.rule_id == "L4.AGENTS.MATRIX_MISSING" for f in res.findings))


class TestGraduateWorkflow(unittest.TestCase):
    def test_log_incidents_detects_repeat_and_scaffolds_runnable_rule_and_test(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cfg = _create_minimal_repo(root)
            (root / "AGENTS.md").write_text(
                "\n".join(
                    [
                        "# Repo Instructions",
                        "",
                        "Always guard SQL queries with explicit COUNTROWS pagination checks.",
                        "Keep unrelated prose line intact.",
                        RULES_START_MARKER,
                        "COUNTROWS inside generated matrix must be ignored.",
                        RULES_END_MARKER,
                    ]
                )
                + "\n",
                encoding="utf-8",
            )

            rec1, count1 = log_incident(
                root,
                symptom="Query helper truncated rows silently at 100k without COUNTROWS guard.",
                root_cause="Missing COUNTROWS pagination guard in query runner.",
                proposed_layer=2,
                incident_class="missing-countrows-guard",
                file_hint="src/app.py",
                incident_date=date(2026, 12, 8),
                keywords=("COUNTROWS", "pagination"),
                config=cfg,
            )
            self.assertEqual(rec1.id, "INC-2026-001")
            self.assertEqual(count1, 1)

            rec2, count2 = log_incident(
                root,
                symptom="Second script omitted COUNTROWS check on export.",
                root_cause="Missing COUNTROWS pagination guard in query runner.",
                proposed_layer=2,
                incident_class="missing-countrows-guard",
                file_hint="src/app.py",
                incident_date=date(2026, 12, 9),
                keywords=("COUNTROWS", "pagination"),
                config=cfg,
            )
            self.assertEqual(rec2.id, "INC-2026-002")
            self.assertEqual(count2, 2)

            audit_res = audit_incidents(root, cfg, strict=True)
            self.assertEqual(len(audit_res.repeat_groups), 1)
            self.assertEqual(audit_res.repeat_groups[0].count, 2)
            self.assertTrue(
                any(
                    f.rule_id == "L4.INC.UNGRADUATED_REPEAT" and f.severity == "error"
                    for f in audit_res.findings
                )
            )

            scaffold = scaffold_from_incident(
                root,
                "INC-2026-002",
                layer=2,
                config=cfg,
            )
            rule_file = root / scaffold.rule_path
            test_file = root / scaffold.test_path
            self.assertTrue(rule_file.is_file())
            self.assertTrue(test_file.is_file())

            # Prose deletion candidates should match line 3, NOT line 6 inside HARNESS:RULES markers.
            self.assertEqual([c.line for c in scaffold.prose_candidates], [3])
            self.assertIn("countrows", scaffold.prose_candidates[0].matched_keywords)

            # Scaffolded rule must be auto-discoverable as a valid CheckPlugin.
            plugins = discover_checks(
                root,
                cfg,
                packages=(),
                project_rules_dir=root / "harness" / "project" / "rules",
            )
            self.assertEqual(len(plugins), 1)
            self.assertIsInstance(plugins[0], CheckPlugin)
            self.assertEqual(plugins[0].id, scaffold.rule_id)

            # Scaffolded unit test must run and pass directly under unittest.
            proc = subprocess.run(
                [
                    sys.executable,
                    "-m",
                    "unittest",
                    "discover",
                    "-s",
                    str(test_file.parent),
                    "-p",
                    test_file.name,
                    "-v",
                ],
                cwd=str(REPO_ROOT),
                env={**os.environ, "PYTHONPATH": str(REPO_ROOT)},
                capture_output=True,
                text=True,
                encoding="utf-8",
                check=False,
            )
            self.assertEqual(proc.returncode, 0, msg=f"stdout={proc.stdout}\nstderr={proc.stderr}")

            # Refuses overwrite without --force.
            with self.assertRaises(GraduationError):
                scaffold_from_incident(root, "INC-2026-002", layer=2, config=cfg)

            # With force + mark_graduated, updates status cleanly.
            scaffold_from_incident(
                root,
                "INC-2026-002",
                layer=2,
                force=True,
                mark_graduated=True,
                config=cfg,
            )
            after_grad = audit_incidents(root, cfg)
            self.assertEqual(after_grad.repeat_groups, ())

    def test_graduate_cli_dispatch_log_and_from_incident(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _create_minimal_repo(root)
            (root / "AGENTS.md").write_text("Never concat raw SQL strings.\n", encoding="utf-8")

            out1 = io.StringIO()
            with patch("sys.stdout", out1):
                rc1 = cli.main(
                    [
                        "graduate",
                        "--repo-root",
                        str(root),
                        "--log-incident",
                        "--incident-class",
                        "raw-sql-concat",
                        "--symptom",
                        "Concatenated user variable into SQL string.",
                        "--root-cause",
                        "Raw SQL concatenation used instead of parameterized query.",
                        "--layer",
                        "1",
                        "--file-hint",
                        "src/app.py",
                        "--format",
                        "json",
                    ]
                )
            self.assertEqual(rc1, 0)
            payload1 = json.loads(out1.getvalue())
            inc_id = payload1["record"]["id"]

            out2 = io.StringIO()
            with patch("sys.stdout", out2):
                rc2 = cli.main(
                    [
                        "graduate",
                        "--repo-root",
                        str(root),
                        "--from-incident",
                        inc_id,
                        "--layer",
                        "1",
                        "--format",
                        "json",
                    ]
                )
            self.assertEqual(rc2, 0)
            payload2 = json.loads(out2.getvalue())
            self.assertEqual(payload2["layer"], 1)
            self.assertTrue((root / payload2["rule_path"]).is_file())
            self.assertTrue((root / payload2["test_path"]).is_file())
            self.assertEqual(len(payload2["prose_candidates"]), 1)

    def test_graduated_incidents_do_not_trigger_repeat_detection(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cfg = _create_minimal_repo(root)
            log_incident(
                root,
                symptom="Old issue 1",
                root_cause="Same old cause",
                incident_class="old-class",
                status="graduated",
                config=cfg,
            )
            log_incident(
                root,
                symptom="Old issue 2",
                root_cause="Same old cause",
                incident_class="old-class",
                status="graduated",
                config=cfg,
            )
            audit_res = audit_incidents(root, cfg)
            self.assertEqual(detect_repeat_incidents(audit_res.records), ())
            self.assertEqual(audit_res.findings, ())

    def test_mark_graduated_preserves_malformed_jsonl_and_sanitizes_docstrings(self) -> None:
        import ast
        import warnings

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cfg = _create_minimal_repo(root)
            inc_path = root / "harness" / "project" / "incidents.jsonl"
            inc_path.write_text(
                '{"id":"INC-2026-001","date":"2026-12-09","incident_class":"bad\\"\\"\\"class\\\\","symptom":"s","root_cause":"r","proposed_layer":2}\n'
                "{broken json line\n",
                encoding="utf-8",
            )
            scaffold = scaffold_from_incident(
                root,
                "INC-2026-001",
                layer=2,
                rule_id='PROJ.""".BAD\\',
                slug="safe_slug",
                mark_graduated=True,
                config=cfg,
            )
            self.assertTrue(scaffold.marked_graduated)
            lines = inc_path.read_text(encoding="utf-8").splitlines()
            self.assertEqual(len(lines), 2)
            self.assertEqual(json.loads(lines[0])["status"], "graduated")
            self.assertEqual(lines[1], "{broken json line")

            with warnings.catch_warnings():
                warnings.simplefilter("error", SyntaxWarning)
                ast.parse((root / scaffold.rule_path).read_text(encoding="utf-8"))
                ast.parse((root / scaffold.test_path).read_text(encoding="utf-8"))

    def test_cli_log_incident_respects_custom_repeat_threshold(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _create_minimal_repo(root, extra_yaml="  repeat_incident_threshold: 3")
            for idx, expected_ready in ((1, False), (2, False), (3, True)):
                out = io.StringIO()
                with patch("sys.stdout", out):
                    rc = cli.main(
                        [
                            "graduate",
                            "--repo-root",
                            str(root),
                            "--log-incident",
                            "--incident-class",
                            "custom-threshold",
                            "--symptom",
                            f"symptom {idx}",
                            "--root-cause",
                            "shared root cause",
                            "--format",
                            "json",
                        ]
                    )
                self.assertEqual(rc, 0)
                payload = json.loads(out.getvalue())
                self.assertEqual(payload["open_class_count"], idx)
                self.assertEqual(payload["ready_to_graduate"], expected_ready)


class TestGardenAuditAndManifest(unittest.TestCase):
    def test_manifest_sha256_detects_single_byte_tamper_and_untracked_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cfg = _create_minimal_repo(root)

            # Missing VERSION reports info normally, error when require_version_manifest + strict.
            missing_res = verify_version_manifest(root, cfg, strict=True)
            self.assertEqual(missing_res.status, "missing")
            self.assertEqual(missing_res.findings[0].severity, "info")

            cfg_req = HarnessConfig(
                schema_version=cfg.schema_version,
                project=cfg.project,
                layer4_prose={**cfg.layer4_prose, "require_version_manifest": True},
            )
            missing_req = verify_version_manifest(root, cfg_req, strict=True)
            self.assertEqual(missing_req.findings[0].severity, "error")

            # Generate canonical harness/VERSION manifest and verify clean pass.
            version_file = root / "harness" / "VERSION"
            version_file.write_text(format_version_manifest(root, version="0.1.0"), encoding="utf-8")
            clean_res = verify_version_manifest(root, cfg, strict=True)
            self.assertEqual(clean_res.status, "verified")
            self.assertEqual(clean_res.version, "0.1.0")
            self.assertEqual(clean_res.findings, ())

            # Modify 1 single byte in harness/core/engine.py -> must fail hard!
            engine_file = root / "harness" / "core" / "engine.py"
            original_bytes = engine_file.read_bytes()
            engine_file.write_bytes(original_bytes.replace(b"1", b"2", 1))
            tampered_res = verify_version_manifest(root, cfg, strict=False)
            self.assertEqual(tampered_res.status, "failed")
            self.assertEqual(len(tampered_res.findings), 1)
            self.assertEqual(tampered_res.findings[0].rule_id, "L4.MANIFEST.TAMPERED")
            self.assertEqual(tampered_res.findings[0].severity, "error")

            # Restore file, then inject an untracked file under harness/profiles/ -> must fail!
            engine_file.write_bytes(original_bytes)
            (root / "harness" / "profiles" / "injected.yaml").write_text("x: 1\n", encoding="utf-8")
            injected_res = verify_version_manifest(root, cfg, strict=False)
            self.assertEqual(injected_res.status, "failed")
            self.assertTrue(
                any(f.rule_id == "L4.MANIFEST.UNTRACKED_CORE_FILE" for f in injected_res.findings)
            )

    def test_manifest_rejects_traversal_abs_noncore_duplicate_and_companion_conflict(self) -> None:
        import hashlib

        with tempfile.TemporaryDirectory() as tmp:
            parent = Path(tmp)
            root = parent / "repo"
            root.mkdir()
            cfg = _create_minimal_repo(root)
            outside_file = parent / "outside.txt"
            outside_file.write_text("OUTSIDE\n", encoding="utf-8")
            outside_sha = hashlib.sha256(outside_file.read_bytes()).hexdigest()
            app_sha = hashlib.sha256((root / "src" / "app.py").read_bytes()).hexdigest()
            base_manifest = format_version_manifest(root, version="0.1.0")
            ver_file = root / "harness" / "VERSION"

            for bad_path, digest in (
                ("../outside.txt", outside_sha),
                ("/etc/passwd", outside_sha),
                ("C:/evil.txt", outside_sha),
                ("src/app.py", app_sha),
            ):
                ver_file.write_text(f"{base_manifest}{digest}  {bad_path}\n", encoding="utf-8")
                res = verify_version_manifest(root, cfg, strict=True)
                self.assertEqual(res.status, "failed", msg=bad_path)
                self.assertTrue(
                    any(f.rule_id == "L4.MANIFEST.INVALID_PATH" for f in res.findings),
                    msg=f"Expected INVALID_PATH for {bad_path}, got {res.findings}",
                )

            # Duplicate entry in harness/VERSION must fail with DUPLICATE_ENTRY.
            engine_file = root / "harness" / "core" / "engine.py"
            engine_file.write_text("TAMPERED = 1\n", encoding="utf-8")
            tampered_sha = hashlib.sha256(engine_file.read_bytes()).hexdigest()
            ver_file.write_text(
                f"{base_manifest}{tampered_sha}  harness/core/engine.py\n",
                encoding="utf-8",
            )
            dup_res = verify_version_manifest(root, cfg, strict=True)
            self.assertEqual(dup_res.status, "failed")
            self.assertTrue(any(f.rule_id == "L4.MANIFEST.DUPLICATE_ENTRY" for f in dup_res.findings))

            # Companion harness/MANIFEST.sha256 disagreeing with harness/VERSION must fail with CONFLICT
            # and must NEVER override pinned VERSION hashes.
            ver_file.write_text(base_manifest, encoding="utf-8")
            (root / "harness" / "MANIFEST.sha256").write_text(
                f"{tampered_sha}  harness/core/engine.py\n",
                encoding="utf-8",
            )
            conflict_res = verify_version_manifest(root, cfg, strict=True)
            self.assertEqual(conflict_res.status, "failed")
            rule_ids = {f.rule_id for f in conflict_res.findings}
            self.assertIn("L4.MANIFEST.CONFLICT", rule_ids)
            self.assertIn("L4.MANIFEST.TAMPERED", rule_ids)

    def test_audit_handles_non_utf8_exceptions_and_broken_feature_map_and_unknown_contracts(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cfg = _create_minimal_repo(root)
            write_agents_md(root, cfg)

            # 1. Non-UTF-8 exceptions.yaml returns valid JSON with L4.EXC.INVALID_SCHEMA.
            (root / "harness" / "project" / "exceptions.yaml").write_bytes(b"\xff\xfe\x00bad")
            out_exc = io.StringIO()
            with patch("sys.stdout", out_exc):
                rc_exc = cli.main(
                    ["audit", "--repo-root", str(root), "--format", "json", "--today", "2026-12-09"]
                )
            self.assertEqual(rc_exc, 1)
            payload_exc = json.loads(out_exc.getvalue())
            self.assertTrue(
                any(f["rule_id"] == "L4.EXC.INVALID_SCHEMA" for f in payload_exc["findings"])
            )

            # 2. Broken syntax feature_map.yaml emits valid JSON with error Finding (no crash).
            (root / "harness" / "project" / "exceptions.yaml").write_text(
                "schema_version: 1\nexceptions: []\n",
                encoding="utf-8",
            )
            (root / "harness" / "project" / "feature_map.yaml").write_text(
                "features: [unclosed\n",
                encoding="utf-8",
            )
            out_fm = io.StringIO()
            with patch("sys.stdout", out_fm):
                rc_fm = cli.main(
                    ["audit", "--repo-root", str(root), "--format", "json", "--today", "2026-12-09"]
                )
            self.assertEqual(rc_fm, 1)
            payload_fm = json.loads(out_fm.getvalue())
            self.assertIn("L4.AUDIT.FEATURE_MAP", payload_fm["checks_run"])
            self.assertTrue(any(f["severity"] == "error" for f in payload_fm["findings"]))

            # 3. Valid feature_map.yaml referencing unknown contract triggers L3.FMAP.CONTRACT_UNKNOWN.
            (root / "docs").mkdir(exist_ok=True)
            (root / "docs" / "arch.md").write_text("# Arch\n", encoding="utf-8")
            (root / "tests").mkdir(exist_ok=True)
            (root / "tests" / "test_app.py").write_text("def test_ok(): pass\n", encoding="utf-8")
            (root / "harness" / "project" / "feature_map.yaml").write_text(
                "\n".join(
                    [
                        "schema_version: 1",
                        "features:",
                        "  - id: sample-feat",
                        "    title: Sample",
                        "    risk_tier: 2",
                        '    code_globs: ["src/app.py"]',
                        '    offline_tests: ["tests/test_app.py"]',
                        '    verify_contracts: ["unknown-contract"]',
                        '    docs: ["docs/arch.md"]',
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            rep_contract = run_audit(root, today=date(2026, 12, 9))
            self.assertTrue(
                any(f.rule_id == "L3.FMAP.CONTRACT_UNKNOWN" for f in rep_contract.result.findings)
            )

            # 4. Sync hook raising an error emits structured L4.SYNC.SHIM_DRIFT error instead of crashing.
            fake_sync_pkg = types.ModuleType("harness.core.sync")
            fake_shimmer = types.ModuleType("harness.core.sync.shimmer")

            def _exploding_check_shims(_repo: Path, _cfg: HarnessConfig) -> list[Finding]:
                raise OSError("simulated shim read failure")

            setattr(fake_shimmer, "check_shims", _exploding_check_shims)
            with patch.dict(
                sys.modules,
                {
                    "harness.core.sync": fake_sync_pkg,
                    "harness.core.sync.shimmer": fake_shimmer,
                },
            ):
                rep_sync_err = run_audit(root, cfg, today=date(2026, 12, 9))
            self.assertIn("L4.AUDIT.SYNC_HOOKS", rep_sync_err.result.checks_run)
            self.assertTrue(
                any(
                    f.rule_id == "L4.SYNC.SHIM_DRIFT" and f.severity == "error"
                    for f in rep_sync_err.result.findings
                )
            )

    def test_full_audit_cli_strict_pass_and_ai_waiver_failure(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cfg = _create_minimal_repo(root)
            (root / "harness" / "project" / "exceptions.yaml").write_text(
                "schema_version: 1\nmax_ttl_days: 90\nexceptions: []\n",
                encoding="utf-8",
            )
            (root / "harness" / "project" / "incidents.jsonl").write_text("", encoding="utf-8")
            write_agents_md(root, cfg)
            (root / "harness" / "VERSION").write_text(
                format_version_manifest(root, version="0.1.0"),
                encoding="utf-8",
            )

            out_ok = io.StringIO()
            with patch("sys.stdout", out_ok):
                rc_ok = cli.main(
                    [
                        "audit",
                        "--repo-root",
                        str(root),
                        "--strict",
                        "--format",
                        "json",
                        "--today",
                        "2026-12-09",
                    ]
                )
            self.assertEqual(rc_ok, 0, msg=out_ok.getvalue())
            parsed_ok = json.loads(out_ok.getvalue())
            self.assertEqual(parsed_ok["status"], "pass")
            self.assertEqual(parsed_ok["metadata"]["manifest_status"], "verified")

            # Now write an AI-owned waiver; audit must report L4.EXC.NON_HUMAN_OWNER with exit 1 (not crash exit 2).
            (root / "harness" / "project" / "exceptions.yaml").write_text(
                "\n".join(
                    [
                        "schema_version: 1",
                        "exceptions:",
                        "  - id: EXC-BAD-AI",
                        "    rule_id: L2.PY.TYPE_IGNORE",
                        '    path_glob: "src/app.py"',
                        '    owner: "ai-agent"',
                        '    reason: "Bot waiver"',
                        '    ticket: "JIRA-999"',
                        '    expires_on: "2027-01-01"',
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            out_bad = io.StringIO()
            with patch("sys.stdout", out_bad):
                rc_bad = cli.main(
                    [
                        "audit",
                        "--repo-root",
                        str(root),
                        "--format",
                        "json",
                        "--today",
                        "2026-12-09",
                    ]
                )
            self.assertEqual(rc_bad, 1, msg=out_bad.getvalue())
            parsed_bad = json.loads(out_bad.getvalue())
            self.assertTrue(
                any(f["rule_id"] == "L4.EXC.NON_HUMAN_OWNER" for f in parsed_bad["findings"])
            )

    def test_optional_sync_and_feature_map_hooks_delegated_when_present(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cfg = _create_minimal_repo(root)
            (root / "harness" / "project" / "feature_map.yaml").write_text("features: []\n", encoding="utf-8")
            write_agents_md(root, cfg)

            fake_sync_pkg = types.ModuleType("harness.core.sync")
            fake_shimmer = types.ModuleType("harness.core.sync.shimmer")

            def _fake_check_shims(_repo: Path, _cfg: HarnessConfig) -> list[Finding]:
                return [
                    Finding(
                        rule_id="L4.SYNC.SHIM_DRIFT",
                        layer="L4_PROSE",
                        scope="harness",
                        severity="error",
                        path=".agents/hooks.json",
                        line=None,
                        message="Simulated hook shim drift.",
                        fix_hint="Run sync-hooks.",
                    )
                ]

            setattr(fake_shimmer, "check_shims", _fake_check_shims)

            fake_l3_pkg = types.ModuleType("harness.core.layer3_verify")
            fake_fm = types.ModuleType("harness.core.layer3_verify.feature_map")

            def _fake_validate_fm(_repo: Path, _cfg: HarnessConfig) -> list[Finding]:
                return [
                    Finding(
                        rule_id="L4.FEATURE_MAP.STALE",
                        layer="L4_PROSE",
                        scope="harness",
                        severity="warn",
                        path="harness/project/feature_map.yaml",
                        line=None,
                        message="Simulated stale feature_map path.",
                        fix_hint="Update feature_map.yaml.",
                    )
                ]

            setattr(fake_fm, "validate_feature_map", _fake_validate_fm)

            with patch.dict(
                sys.modules,
                {
                    "harness.core.sync": fake_sync_pkg,
                    "harness.core.sync.shimmer": fake_shimmer,
                    "harness.core.layer3_verify": fake_l3_pkg,
                    "harness.core.layer3_verify.feature_map": fake_fm,
                },
            ):
                report = run_audit(root, cfg, today=date(2026, 12, 9))

            self.assertIn("L4.AUDIT.SYNC_HOOKS", report.result.checks_run)
            self.assertIn("L4.AUDIT.FEATURE_MAP", report.result.checks_run)
            rule_ids = {f.rule_id for f in report.result.findings}
            self.assertIn("L4.SYNC.SHIM_DRIFT", rule_ids)
            self.assertIn("L4.FEATURE_MAP.STALE", rule_ids)

    def test_live_repo_audit_read_only_without_pyyaml(self) -> None:
        with patch.dict(sys.modules, {"yaml": None}):
            report = run_audit(TARGET_REPO, today=date(2026, 12, 9), force_stdlib_yaml=True)
        self.assertEqual(report.exceptions.findings, ())
        self.assertEqual(report.incidents.findings, ())
        self.assertEqual(len(report.incidents.records), 2)
        self.assertLessEqual(report.agents.line_count, report.agents.max_lines)
        # The fixture target repo carries only configuration, not an engine install: the manifest
        # pin, generated hook shims and AGENTS.md belong to the engine/hook relocation, not to
        # this config-only repo. Everything else the audit checks must be clean.
        install_rules = {"L4.MANIFEST.MISSING", "L4.AGENTS.MISSING", "L4.SYNC.SHIM_DRIFT"}
        unexpected = [f.rule_id for f in report.result.findings if f.rule_id not in install_rules]
        self.assertEqual(unexpected, [])
        self.assertIn("harness audit", render_audit_text(report))
        parsed = json.loads(render_audit_json(report))
        self.assertEqual(parsed["command"], "audit")

    def test_layer4_core_is_project_agnostic(self) -> None:
        forbidden_tokens = (
            "fabric-model-analyzer",
            "fabric_analyzer",
            "fabric-items",
            "lab-results-register",
            "sanbo",
        )
        layer4_dir = REPO_ROOT / "harness" / "core" / "layer4_prose"
        for py_file in sorted(layer4_dir.glob("*.py")):
            text = py_file.read_text(encoding="utf-8")
            for token in forbidden_tokens:
                self.assertNotIn(
                    token,
                    text,
                    msg=f"Project-specific token {token!r} leaked into {py_file.name}",
                )


if __name__ == "__main__":
    unittest.main()
