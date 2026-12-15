"""The task-run-record schema: Turbo's per-task evidence record, next to (not inside) the benchmark entry schema."""

from __future__ import annotations

import copy
import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from harness.core.layer1_arch.ssot_render import (
    DEFAULT_EVIDENCE_SCHEMA,
    load_evidence_schema,
    load_task_run_schema,
    validate_evidence_entry,
    validate_task_run_record,
)

REPO_ROOT = Path(__file__).resolve().parents[3]
ENTRY_SCHEMA_FILE = REPO_ROOT / "evidence" / "schema" / "evidence-entry.schema.json"
RUN_SCHEMA_FILE = REPO_ROOT / "evidence" / "schema" / "task-run-record.schema.json"
CLI = REPO_ROOT / "harness" / "validate_run_record.py"

ENTRY_SCHEMA_SHA256_PINNED_BY_ADR_0002 = "ed323192821349f509ec6f2104c81e8b05f23fcaf0ede3a8feb99921ceec8e43"

SHA = "a" * 40


def _finding(rule: str = "L2.PY.RUFF.F401") -> dict:
    return {
        "rule_id": rule,
        "severity": "error",
        "path": "greeting.py",
        "line": 1,
        "message": "unused import",
        "fix_hint": "remove it",
        "waived_by": None,
    }


def _layer(layer: str, after: str, status: str = "pass", fix_round: int | None = None, findings=()) -> dict:
    run = {
        "layer": layer,
        "status": status,
        "exit_code": 0 if status == "pass" else 1,
        "summary": {"errors": len(findings), "warnings": 0, "info": 0, "waived": 0, "checks_run": 5, "checks_skipped": 1},
        "findings": list(findings),
        "after": after,
    }
    if fix_round is not None:
        run["fix_round"] = fix_round
    return run


def _usage(**overrides) -> dict:
    usage = {"input_tokens": 1200, "output_tokens": 3400, "cache_read_tokens": 56000, "cache_write_tokens": 7800, "turns": 14, "total_cost_usd": 0.4321}
    usage.update(overrides)
    return usage


def _unreported_usage() -> dict:
    return {
        "input_tokens": None,
        "output_tokens": None,
        "cache_read_tokens": None,
        "cache_write_tokens": None,
        "turns": None,
        "total_cost_usd": None,
        "unavailable_reason": "the agent emitted no result event with usage",
    }


def _phase(phase: str, duration_ms: int, **extra) -> dict:
    return {"phase": phase, "started_at": "2026-12-12T10:15:00.500Z", "duration_ms": duration_ms, **extra}


def full_run_record() -> dict:
    """Implementer, both guardrail layers (one fails), one fix round, the Reviewer, both layers again."""
    return {
        "schema_version": 1,
        "run_id": "20261212T101500Z",
        "task": {"id": "greet/01-add-greeting", "title": "Add a greeting", "path": ".scratch/greet/issues/01-add-greeting.md"},
        "branch": "turbo/greet/01-add-greeting",
        "base_branch": "main",
        "started_at": "2026-12-12T10:15:00.123Z",
        "finished_at": "2026-12-12T10:21:30.456Z",
        "outcome": "handed-off",
        "iterations": [
            {"role": "implementer", "agent": "claude-code", "model": "claude-sonnet-5-5", "completion_signal": True, "commits": [SHA], "log_file": "x.implementer.log", "usage": _usage()},
            {"role": "implementer", "fix_round": 1, "agent": "claude-code", "model": "claude-sonnet-5-5", "completion_signal": True, "commits": ["b" * 40], "usage": _usage(turns=5)},
            {"role": "reviewer", "agent": "claude-code", "model": "claude-opus-5-5", "completion_signal": True, "commits": [], "usage": _unreported_usage()},
        ],
        "timing": {
            "cycle_time_ms": 390333,
            "phases": [
                _phase("worktree", 90000),
                _phase("guardrail_baseline", 60000),
                _phase("safety_hooks", 300),
                _phase("iteration", 120000, role="implementer"),
                _phase("gate", 20000, after="implementer"),
                _phase("iteration", 30000, role="implementer", fix_round=1),
                _phase("gate", 20000, after="fix", fix_round=1),
                _phase("iteration", 40000, role="reviewer"),
                _phase("handoff", 33),
                _phase("cleanup", 10000),
            ],
        },
        "guardrail_runs": [
            _layer("turbo", "implementer", "fail", findings=[_finding()]),
            _layer("repo", "implementer"),
            _layer("turbo", "fix", fix_round=1),
            _layer("repo", "fix", fix_round=1),
            _layer("turbo", "reviewer"),
            _layer("repo", "reviewer"),
        ],
        "review": {
            "parsed": True,
            "findings": [
                {"review": "standards-and-spec", "severity": "nit", "path": "greeting.py", "line": 3, "message": "naming", "status": "fixed"},
                {"review": "correctness", "severity": "important", "message": "edge case", "status": "open"},
            ],
            "counts_by_severity": {"important": 1, "pre_existing": 0, "nit": 1},
        },
        "hook_denials": [{"at": "2026-12-12T10:16:00.000Z", "tool": "Write", "rule_id": "HOOK.ENV", "reason": "no .env", "target": ".env"}],
        "fix_rounds": 1,
        "open_items": ["Review finding (correctness): edge case"],
        "handoff_commit": "c" * 40,
        "summary": "Task: greet/01-add-greeting\nOutcome: handed-off",
    }


def failed_run_record() -> dict:
    rec = full_run_record()
    rec["outcome"] = "ready-for-human"
    rec["reason"] = "still failing after 3 fix rounds"
    rec["open_items"] = [rec["reason"]]
    del rec["handoff_commit"]
    del rec["summary"]
    return rec


class TestTaskRunRecordSchema(unittest.TestCase):
    def test_schema_file_loads_from_the_evidence_schema_folder(self) -> None:
        self.assertEqual(load_task_run_schema(REPO_ROOT), json.loads(RUN_SCHEMA_FILE.read_text(encoding="utf-8")))
        with tempfile.TemporaryDirectory() as tmp:
            target_without_a_schema_copy = Path(tmp)
            self.assertEqual(load_task_run_schema(target_without_a_schema_copy), json.loads(RUN_SCHEMA_FILE.read_text(encoding="utf-8")))

    def test_full_run_record_validates(self) -> None:
        self.assertEqual(validate_task_run_record(full_run_record()), [])

    def test_record_with_a_baseline_and_new_findings_validates(self) -> None:
        rec = full_run_record()
        rec["guardrail_baseline"] = [
            {"layer": "turbo", "status": "fail", "errors": 1744, "ran_at": "2026-12-12T10:15:01.000Z"},
            {"layer": "repo", "status": "error", "errors": 0, "ran_at": "2026-12-12T10:15:01.000Z", "error": "config rejected"},
        ]
        rec["guardrail_runs"][0]["new_errors"] = 1
        rec["guardrail_runs"][0]["new_findings"] = [_finding()]
        rec["guardrail_runs"][1]["new_errors"] = 0
        rec["guardrail_runs"][1]["new_findings"] = []
        self.assertEqual(validate_task_run_record(rec), [])

    def test_record_without_a_baseline_still_validates(self) -> None:
        rec = full_run_record()
        self.assertNotIn("guardrail_baseline", rec)
        self.assertNotIn("new_errors", rec["guardrail_runs"][0])
        self.assertEqual(validate_task_run_record(rec), [])

    def test_bad_baseline_and_new_finding_shapes_are_rejected(self) -> None:
        rec = full_run_record()
        rec["guardrail_baseline"] = [{"layer": "mine", "status": "fail", "errors": -1}]
        rec["guardrail_runs"][0]["new_errors"] = -1
        rec["guardrail_runs"][0]["new_findings"] = [{"rule_id": "X"}]
        errors = "\n".join(validate_task_run_record(rec))
        for needle in ("guardrail_baseline[0].layer", "guardrail_baseline[0].errors", "ran_at", "guardrail_runs[0].new_errors", "guardrail_runs[0].new_findings[0]"):
            self.assertIn(needle, errors)

    def test_ready_for_human_record_validates(self) -> None:
        self.assertEqual(validate_task_run_record(failed_run_record()), [])

    def test_unparsed_review_with_output_tail_validates(self) -> None:
        rec = full_run_record()
        rec["review"] = {
            "parsed": False,
            "findings": [],
            "counts_by_severity": {"important": 0, "pre_existing": 0, "nit": 0},
            "output_tail": "no block",
        }
        self.assertEqual(validate_task_run_record(rec), [])

    def test_review_finding_requires_valid_severity_enum(self) -> None:
        rec = full_run_record()
        rec["review"] = {
            "parsed": True,
            "findings": [
                {"review": "correctness", "severity": "important", "message": "bug", "status": "open"},
                {"review": "standards-and-spec", "severity": "pre_existing", "message": "old issue", "status": "open"},
                {"review": "standards-and-spec", "severity": "nit", "message": "style", "status": "fixed"},
            ],
            "counts_by_severity": {"important": 1, "pre_existing": 1, "nit": 1},
        }
        self.assertEqual(validate_task_run_record(rec), [])

        missing = copy.deepcopy(rec)
        del missing["review"]["findings"][0]["severity"]
        self.assertTrue(
            any("review.findings[0]" in e and "severity" in e for e in validate_task_run_record(missing))
        )

        unknown = copy.deepcopy(rec)
        unknown["review"]["findings"][1]["severity"] = "warning"
        self.assertTrue(
            any("review.findings[1].severity" in e and "enum" in e for e in validate_task_run_record(unknown))
        )

    def test_review_counts_by_severity_must_be_present_valid_and_match_findings(self) -> None:
        rec = full_run_record()
        del rec["review"]["counts_by_severity"]
        self.assertTrue(any("counts_by_severity" in e for e in validate_task_run_record(rec)))

        rec = full_run_record()
        del rec["review"]["counts_by_severity"]["nit"]
        self.assertTrue(any("counts_by_severity" in e and "nit" in e for e in validate_task_run_record(rec)))

        rec = full_run_record()
        rec["review"]["counts_by_severity"]["important"] = -1
        self.assertTrue(any("counts_by_severity.important" in e and "minimum" in e for e in validate_task_run_record(rec)))

        rec = full_run_record()
        rec["review"]["counts_by_severity"]["important"] = 2
        self.assertTrue(
            any("counts_by_severity.important" in e and "expected 1" in e for e in validate_task_run_record(rec))
        )

    def test_missing_required_field_is_reported(self) -> None:
        for field in ("iterations", "guardrail_runs", "hook_denials", "fix_rounds", "open_items", "outcome", "task", "branch"):
            rec = full_run_record()
            del rec[field]
            errors = validate_task_run_record(rec)
            self.assertTrue(any(field in e for e in errors), msg=f"{field}: {errors}")

    def test_record_without_timing_or_iteration_usage_is_rejected(self) -> None:
        rec = full_run_record()
        del rec["timing"]
        self.assertTrue(any("timing" in e for e in validate_task_run_record(rec)))
        rec = full_run_record()
        del rec["iterations"][1]["usage"]
        self.assertTrue(any("iterations[1]: missing required property 'usage'" in e for e in validate_task_run_record(rec)))

    def test_usage_missing_a_field_is_rejected(self) -> None:
        for field in ("input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "turns", "total_cost_usd"):
            rec = full_run_record()
            del rec["iterations"][0]["usage"][field]
            errors = validate_task_run_record(rec)
            self.assertTrue(any(field in e for e in errors), msg=f"{field}: {errors}")

    def test_negative_values_are_rejected(self) -> None:
        for field in ("input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "turns", "total_cost_usd"):
            rec = full_run_record()
            rec["iterations"][0]["usage"][field] = -1
            errors = validate_task_run_record(rec)
            self.assertTrue(any(f"usage.{field}" in e and "minimum" in e for e in errors), msg=f"{field}: {errors}")
        rec = full_run_record()
        rec["timing"]["phases"][0]["duration_ms"] = -1
        self.assertTrue(any("timing.phases[0].duration_ms" in e for e in validate_task_run_record(rec)))
        rec = full_run_record()
        rec["timing"]["cycle_time_ms"] = -1
        self.assertTrue(any("timing.cycle_time_ms" in e for e in validate_task_run_record(rec)))

    def test_null_usage_fields_need_a_reason(self) -> None:
        rec = full_run_record()
        del rec["iterations"][2]["usage"]["unavailable_reason"]
        self.assertTrue(any("usage: must match at least one subschema" in e for e in validate_task_run_record(rec)))
        rec = full_run_record()
        rec["iterations"][0]["usage"]["total_cost_usd"] = None
        self.assertNotEqual(validate_task_run_record(rec), [])
        rec["iterations"][0]["usage"]["unavailable_reason"] = "the agent's result event did not report total_cost_usd"
        self.assertEqual(validate_task_run_record(rec), [])

    def test_phase_durations_must_sum_to_the_cycle_time_within_a_second(self) -> None:
        rec = full_run_record()
        rec["timing"]["cycle_time_ms"] += 1000
        self.assertEqual(validate_task_run_record(rec), [])
        rec["timing"]["cycle_time_ms"] += 1
        self.assertTrue(any("phase durations sum to" in e for e in validate_task_run_record(rec)))

    def test_unknown_phase_is_rejected(self) -> None:
        rec = full_run_record()
        rec["timing"]["phases"][0]["phase"] = "coffee"
        self.assertTrue(any("timing.phases[0].phase" in e for e in validate_task_run_record(rec)))

    def test_unknown_top_level_field_is_rejected(self) -> None:
        rec = full_run_record()
        rec["surprise"] = 1
        self.assertTrue(any("additional property 'surprise'" in e for e in validate_task_run_record(rec)))

    def test_bad_values_are_rejected(self) -> None:
        cases = {
            "outcome": ("outcome", "done"),
            "fix_rounds": ("fix_rounds", -1),
            "started_at": ("started_at", "yesterday"),
            "schema_version": ("schema_version", 2),
        }
        for name, (key, bad) in cases.items():
            rec = full_run_record()
            rec[key] = bad
            self.assertNotEqual(validate_task_run_record(rec), [], msg=name)

    def test_nested_shapes_are_checked(self) -> None:
        rec = full_run_record()
        rec["iterations"][0]["role"] = "planner"
        rec["guardrail_runs"][0]["layer"] = "mine"
        rec["guardrail_runs"][1]["after"] = "never"
        rec["hook_denials"][0].pop("rule_id")
        rec["review"]["findings"][0].pop("message")
        errors = "\n".join(validate_task_run_record(rec))
        for needle in ("iterations[0].role", "guardrail_runs[0].layer", "guardrail_runs[1].after", "hook_denials[0]", "review.findings[0]"):
            self.assertIn(needle, errors)

    def test_handed_off_needs_the_summary_commit_and_ready_for_human_needs_a_reason(self) -> None:
        rec = full_run_record()
        del rec["handoff_commit"]
        self.assertTrue(any("handoff_commit" in e for e in validate_task_run_record(rec)))
        rec = failed_run_record()
        del rec["reason"]
        self.assertTrue(any("reason" in e for e in validate_task_run_record(rec)))
        rec = failed_run_record()
        rec["open_items"] = []
        self.assertTrue(any("open_items" in e for e in validate_task_run_record(rec)))

    def test_validator_does_not_mutate_its_input(self) -> None:
        rec = full_run_record()
        before = copy.deepcopy(rec)
        validate_task_run_record(rec)
        self.assertEqual(rec, before)


class TestRunRecordCli(unittest.TestCase):
    def _run(self, *records: dict) -> subprocess.CompletedProcess[str]:
        with tempfile.TemporaryDirectory() as tmp:
            paths = []
            for i, rec in enumerate(records):
                p = Path(tmp) / f"r{i}.json"
                p.write_text(json.dumps(rec), encoding="utf-8")
                paths.append(str(p))
            return subprocess.run([sys.executable, str(CLI), *paths], capture_output=True, text=True, cwd=tmp, check=False)

    def test_cli_accepts_valid_records(self) -> None:
        r = self._run(full_run_record(), failed_run_record())
        self.assertEqual(r.returncode, 0, msg=r.stdout + r.stderr)
        self.assertEqual(r.stdout.count("OK"), 2)

    def test_cli_rejects_invalid_records_with_the_path_of_the_error(self) -> None:
        bad = full_run_record()
        bad["outcome"] = "done"
        r = self._run(bad)
        self.assertEqual(r.returncode, 1)
        self.assertIn("$.outcome", r.stdout)


class TestBenchmarkEntrySchemaIsUnchanged(unittest.TestCase):
    def test_entry_schema_file_is_byte_for_byte_what_it_was(self) -> None:
        text = ENTRY_SCHEMA_FILE.read_bytes().replace(b"\r\n", b"\n")
        self.assertEqual(hashlib.sha256(text).hexdigest(), ENTRY_SCHEMA_SHA256_PINNED_BY_ADR_0002)
        self.assertEqual(json.loads(text), DEFAULT_EVIDENCE_SCHEMA)
        self.assertEqual(load_evidence_schema(REPO_ROOT), DEFAULT_EVIDENCE_SCHEMA)

    def test_existing_style_entries_still_validate_and_run_records_are_not_entries(self) -> None:
        entry = {
            "id": "L-001",
            "subject": "replay",
            "domain": "perf",
            "environment": "lab",
            "status": "current",
            "superseded_by": None,
            "baseline_ref": None,
            "metric": "wall",
            "value": 1.5,
            "unit": "s",
            "n": 3,
            "spread": None,
            "limiter": None,
            "validity_checks": ["ok"],
            "raw_artifacts": [{"path": "evidence/raw/L-001.json", "sha256": "0" * 64}],
            "method": "replay",
            "git_sha": "abcdef1",
            "created_at": "2026-12-12",
        }
        self.assertEqual(validate_evidence_entry(entry), [])
        self.assertNotEqual(validate_evidence_entry(full_run_record()), [])
        self.assertNotEqual(validate_task_run_record(entry), [])


if __name__ == "__main__":
    unittest.main()
