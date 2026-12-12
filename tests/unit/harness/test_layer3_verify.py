"""Unit and behavioral tests for Ticket 07: Layer 3 verify contracts, feature map, and Evidence Packets."""

from __future__ import annotations

import contextlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from harness import cli
from harness.core.config import load_config
from harness.core.layer3_verify.cli import CLI_COMMAND
from harness.core.layer3_verify.contract import (
    ContractError,
    DirtyWorktreeError,
    ExclusiveLock,
    LiveExecutionRefusedError,
    LockContentionError,
    OracleSpec,
    PreflightCheck,
    VerifyContract,
    execute_contract,
    is_pid_alive,
    load_contracts,
    order_contracts,
    parse_contract_dict,
)
from harness.core.layer3_verify.evidence_packet import (
    MAX_SUMMARY_LINES,
    EvidenceValidationError,
    build_evidence_packet,
    hash_artifact,
    render_evidence_packet_markdown,
    validate_benchmark_checklist,
    verify_evidence_packet,
    write_evidence_packet,
)
from harness.core.layer3_verify.feature_map import (
    FeatureEntry,
    FeatureMapError,
    load_feature_map,
    render_feature_doc_4h2,
    validate_feature_doc_4h2,
    validate_feature_map,
)
from harness.core.schema import SubcommandPlugin

REPO_ROOT = Path(__file__).resolve().parents[3]  # engine root (this repo)
TARGET_REPO = REPO_ROOT / "tests" / "fixtures" / "target_repo"  # stand-in target repo owning harness.yaml


def _write_text(path: Path, text: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8", newline="\n")
    return path


def _spawn_exited_pid() -> int:
    proc = subprocess.Popen(
        [sys.executable, "-c", "pass"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    proc.wait(timeout=10)
    return proc.pid


def _run_cli_capture(argv: list[str]) -> tuple[int, str, str]:
    out = io.StringIO()
    err = io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        code = cli.main(argv)
    return code, out.getvalue(), err.getvalue()


class TestExclusiveLock(unittest.TestCase):
    def test_live_lock_contention_rejected_and_released_in_finally(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            lock_dir = Path(tmp) / "locks"
            with ExclusiveLock("chrome-cdp-9222", contract_id="holder", lock_dir=lock_dir) as lock:
                self.assertTrue(lock.lock_path.is_file())
                data = json.loads(lock.lock_path.read_text(encoding="utf-8"))
                self.assertEqual(data["pid"], os.getpid())
                self.assertEqual(data["contract_id"], "holder")

                with self.assertRaises(LockContentionError):
                    ExclusiveLock("chrome-cdp-9222", contract_id="contender", lock_dir=lock_dir).acquire()

            self.assertFalse((lock_dir / "chrome-cdp-9222.lock").exists())

            with ExclusiveLock("chrome-cdp-9222", contract_id="next", lock_dir=lock_dir) as relock:
                self.assertTrue(relock.acquired)
                self.assertFalse(relock.recovered_stale_lock)

    def test_stale_pid_lock_recovered_atomically(self) -> None:
        dead_pid = _spawn_exited_pid()
        self.assertFalse(is_pid_alive(dead_pid))
        self.assertTrue(is_pid_alive(os.getpid()))

        with tempfile.TemporaryDirectory() as tmp:
            lock_dir = Path(tmp) / "locks"
            stale_path = _write_text(
                lock_dir / "shared-capacity.lock",
                json.dumps(
                    {
                        "lock_name": "shared-capacity",
                        "contract_id": "crashed-run",
                        "pid": dead_pid,
                        "acquired_at_utc": "2026-01-01T00:00:00Z",
                    }
                ),
            )
            self.assertTrue(stale_path.is_file())

            with ExclusiveLock("shared-capacity", contract_id="recovery", lock_dir=lock_dir) as lock:
                self.assertTrue(lock.acquired)
                self.assertTrue(lock.recovered_stale_lock)
                meta = json.loads(stale_path.read_text(encoding="utf-8"))
                self.assertEqual(meta["pid"], os.getpid())
                self.assertEqual(meta["contract_id"], "recovery")

            self.assertFalse(stale_path.exists())

    def test_lock_released_even_when_contract_command_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            lock_dir = root / "locks"
            out_dir = root / "out"
            contract = VerifyContract(
                id="failing-locked",
                scope="offline",
                exclusive_lock="fail-lock",
                command=(sys.executable, "-c", "import sys; sys.exit(3)"),
            )
            res = execute_contract(contract, root, out_dir=out_dir, lock_dir=lock_dir)
            self.assertEqual(res.status, "fail")
            self.assertEqual(res.exit_code, 3)
            self.assertFalse((lock_dir / "fail-lock.lock").exists())

    def test_invalid_lock_name_rejected(self) -> None:
        with self.assertRaises(ContractError):
            ExclusiveLock("../escape")


class TestContractExecutionAndSafety(unittest.TestCase):
    def test_scoped_env_injected_in_child_without_leaking_to_parent(self) -> None:
        key_live = "RUN_LIVE_E2E"
        key_custom = "HARNESS_L3_TEST_SCOPED_VAR"
        prev_live = os.environ.pop(key_live, None)
        prev_custom = os.environ.pop(key_custom, None)
        try:
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                out_dir = root / "out"
                probe_code = (
                    "import json, os; "
                    "print(json.dumps({"
                    "'RUN_LIVE_E2E': os.environ.get('RUN_LIVE_E2E'), "
                    "'CUSTOM': os.environ.get('HARNESS_L3_TEST_SCOPED_VAR'), "
                    "'PYTHONUTF8': os.environ.get('PYTHONUTF8'), "
                    "'PYTHONIOENCODING': os.environ.get('PYTHONIOENCODING')"
                    "}))"
                )
                contract = VerifyContract(
                    id="scoped-env-check",
                    scope="offline",
                    required_env_scoped={key_live: "1", key_custom: "child-only"},
                    command=(sys.executable, "-c", probe_code),
                )
                res = execute_contract(contract, root, out_dir=out_dir)
                self.assertEqual(res.status, "pass")
                self.assertNotIn(key_live, os.environ)
                self.assertNotIn(key_custom, os.environ)

                stdout_data = json.loads((out_dir / "stdout.log").read_text(encoding="utf-8").strip())
                self.assertEqual(stdout_data["RUN_LIVE_E2E"], "1")
                self.assertEqual(stdout_data["CUSTOM"], "child-only")
                self.assertEqual(stdout_data["PYTHONUTF8"], "1")
                self.assertEqual(stdout_data["PYTHONIOENCODING"], "utf-8")
        finally:
            if prev_live is not None:
                os.environ[key_live] = prev_live
            else:
                os.environ.pop(key_live, None)
            if prev_custom is not None:
                os.environ[key_custom] = prev_custom
            else:
                os.environ.pop(key_custom, None)

    def test_live_scopes_refused_without_allow_live_flag(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            marker = root / "must_not_exist.txt"
            for scope in ("live_lab", "staging", "prod"):
                contract = parse_contract_dict(
                    {
                        "id": f"live-{scope}",
                        "scope": scope,
                        "exclusive_lock": "never-created",
                        "command": [
                            sys.executable,
                            "-c",
                            f"from pathlib import Path; Path({str(marker)!r}).write_text('ran')",
                        ],
                    }
                )
                with self.assertRaises(LiveExecutionRefusedError):
                    execute_contract(
                        contract,
                        root,
                        allow_live=False,
                        out_dir=root / f"out-{scope}",
                        lock_dir=root / "locks",
                    )
                self.assertFalse(marker.exists())
                self.assertFalse((root / f"out-{scope}").exists())
                self.assertFalse((root / "locks" / "never-created.lock").exists())

    def test_require_clean_refuses_dirty_git_worktree(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            contract = VerifyContract(
                id="clean-only",
                scope="offline",
                command=(sys.executable, "-c", "print('ok')"),
            )
            with patch(
                "harness.core.layer3_verify.contract.collect_git_state",
                return_value=("abc1234", True),
            ):
                with self.assertRaises(DirtyWorktreeError):
                    execute_contract(contract, root, require_clean=True)

    def test_required_before_ordering_and_cycle_rejection(self) -> None:
        c_after = parse_contract_dict(
            {"id": "report-compare", "scope": "live_lab", "command": ["python", "-V"]}
        )
        c_before = parse_contract_dict(
            {
                "id": "intended-audit",
                "scope": "live_lab",
                "required_before": ["report-compare"],
                "command": ["python", "-V"],
            }
        )
        ordered = order_contracts({"report-compare": c_after, "intended-audit": c_before})
        self.assertEqual([c.id for c in ordered], ["intended-audit", "report-compare"])

        c1 = parse_contract_dict(
            {"id": "a", "scope": "offline", "required_before": ["b"], "command": ["python", "-V"]}
        )
        c2 = parse_contract_dict(
            {"id": "b", "scope": "offline", "required_before": ["a"], "command": ["python", "-V"]}
        )
        with self.assertRaises(ContractError):
            order_contracts({"a": c1, "b": c2})

    def test_unapproved_external_skill_ref_rejected(self) -> None:
        approved = [
            ".claude/skills/fabric-interactive-cu-test",
            ".claude/skills/fabric-report-compare",
        ]
        with self.assertRaises(ContractError):
            parse_contract_dict(
                {
                    "id": "bad-skill",
                    "scope": "live_lab",
                    "external_skill_ref": ".claude/skills/unapproved-skill",
                    "command": ["python", "-V"],
                },
                approved_external_skills=approved,
            )

    def test_approved_external_skills_enforced_across_command_preflight_and_spec_ref(self) -> None:
        approved = [
            ".claude/skills/fabric-interactive-cu-test",
            ".claude/skills/fabric-report-compare",
        ]
        # Approved paths in command, preflight, spec_ref, and external_skill_ref pass
        ok_contract = parse_contract_dict(
            {
                "id": "ok-skill",
                "scope": "live_lab",
                "external_skill_ref": ".claude/skills/fabric-interactive-cu-test",
                "spec_ref": ".claude/skills/fabric-interactive-cu-test/SKILL.md",
                "preflight": [
                    {
                        "kind": "path_exists",
                        "target": ".claude/skills/fabric-interactive-cu-test/SKILL.md",
                    },
                    {
                        "kind": "command",
                        "target": "python .claude/skills/fabric-interactive-cu-test/scripts/preflight_check.py",
                    },
                ],
                "command": [
                    "python",
                    ".claude/skills/fabric-interactive-cu-test/scripts/preflight_check.py",
                ],
            },
            approved_external_skills=approved,
        )
        self.assertEqual(ok_contract.id, "ok-skill")

        bad_payloads: list[dict[str, object]] = [
            {
                "id": "bad-cmd-list",
                "scope": "live_lab",
                "command": ["python", ".claude/skills/generate-report/scripts/run.py"],
            },
            {
                "id": "bad-cmd-win",
                "scope": "live_lab",
                "command": ["python", ".claude\\skills\\generate-report\\scripts\\run.py"],
            },
            {
                "id": "bad-cmd-str",
                "scope": "live_lab",
                "command": "python .claude/skills/generate-report/scripts/run.py",
            },
            {
                "id": "bad-cmd-traversal",
                "scope": "live_lab",
                "command": [
                    "python",
                    ".claude/skills/fabric-interactive-cu-test/../generate-report/run.py",
                ],
            },
            {
                "id": "bad-cmd-prefix-bypass",
                "scope": "live_lab",
                "command": ["python", ".claude/skills/fabric-interactive-cu-test-evil/run.py"],
            },
            {
                "id": "bad-cmd-flag",
                "scope": "live_lab",
                "command": ["python", "--script=.claude/skills/generate-report/run.py"],
            },
            {
                "id": "bad-preflight-path",
                "scope": "live_lab",
                "preflight": [
                    {"kind": "path_exists", "target": ".claude/skills/generate-report/SKILL.md"}
                ],
                "command": ["python", "-V"],
            },
            {
                "id": "bad-preflight-cmd",
                "scope": "live_lab",
                "preflight": [
                    {"kind": "command", "target": "python .claude/skills/generate-report/run.py"}
                ],
                "command": ["python", "-V"],
            },
            {
                "id": "bad-spec-ref",
                "scope": "live_lab",
                "spec_ref": ".claude/skills/generate-report/SKILL.md",
                "command": ["python", "-V"],
            },
        ]
        if os.name == "nt":
            bad_payloads.append(
                {
                    "id": "bad-win-case",
                    "scope": "live_lab",
                    "command": ["python", ".CLAUDE\\Skills\\generate-report\\run.py"],
                }
            )
        for payload in bad_payloads:
            with self.subTest(contract_id=payload["id"]):
                with self.assertRaises(ContractError):
                    parse_contract_dict(payload, approved_external_skills=approved)

    def test_order_contracts_deduplicates_selected_ids(self) -> None:
        c_ok = parse_contract_dict({"id": "ok", "scope": "offline", "command": ["python", "-V"]})
        ordered = order_contracts({"ok": c_ok}, selected_ids=["ok", "ok"])
        self.assertEqual([c.id for c in ordered], ["ok"])

    def test_benchmark_checklist_required_enforced_during_contract_run(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            out_fail = root / "out_fail"
            contract_fail = VerifyContract(
                id="bench-missing",
                scope="offline",
                benchmark_checklist_required=True,
                command=(sys.executable, "-c", "print('no metrics file')"),
            )
            res_fail = execute_contract(contract_fail, root, out_dir=out_fail)
            self.assertEqual(res_fail.status, "fail")
            self.assertTrue(len(res_fail.benchmark_errors) >= 5)

            out_pass = root / "out_pass"
            metrics_file = out_pass / "runner_metrics.json"
            writer_code = (
                "import json, pathlib; "
                f"p = pathlib.Path({str(metrics_file)!r}); "
                "p.parent.mkdir(parents=True, exist_ok=True); "
                "p.write_text(json.dumps({"
                "'verdict': 'pass', "
                "'metrics': {'cu_delta_pct': -32.4}, "
                "'benchmark_checklist': {"
                "'n': 3, 'spread': '14.1..14.9 CU-s', 'limiter': 'VertiPaq SE scan', "
                "'errors_zero': True, 'work_verified': True, "
                "'workspace_cu_filter_verified': True, 'phases': ['preflight', 'replay_change']"
                "}}), encoding='utf-8')"
            )
            contract_pass = VerifyContract(
                id="bench-valid",
                scope="offline",
                benchmark_checklist_required=True,
                command=(sys.executable, "-c", writer_code),
                oracle=OracleSpec(
                    metrics_json_path="runner_metrics.json",
                    require_workspace_cu_filter=True,
                    require_phase_split=("preflight", "replay_change"),
                ),
            )
            res_pass = execute_contract(contract_pass, root, out_dir=out_pass)
            self.assertEqual(res_pass.status, "pass")
            self.assertEqual(res_pass.benchmark_errors, ())
            assert res_pass.packet_json_path is not None
            ver = verify_evidence_packet(
                res_pass.packet_json_path,
                verify_artifacts=True,
                benchmark_checklist_required=True,
                require_workspace_cu_filter=True,
                require_phase_split=("preflight", "replay_change"),
            )
            self.assertTrue(ver.valid, ver.errors)

    def test_preflight_failure_blocks_command_execution(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            marker = root / "ran.txt"
            contract = VerifyContract(
                id="preflight-fail",
                scope="offline",
                preflight=(PreflightCheck(kind="path_exists", target="does/not/exist.py"),),
                command=(
                    sys.executable,
                    "-c",
                    f"from pathlib import Path; Path({str(marker)!r}).write_text('x')",
                ),
            )
            res = execute_contract(contract, root, out_dir=root / "out")
            self.assertEqual(res.status, "fail")
            self.assertFalse(marker.exists())
            self.assertEqual(len(res.preflight_errors), 1)


class TestEvidencePacket(unittest.TestCase):
    def test_sha256_verification_detects_1_byte_tamper_and_artifact_tamper(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp) / "pkt"
            raw_log = _write_text(out_dir / "stdout.log", "all checks passed\n")
            artifact = hash_artifact(raw_log, name="stdout.log", base_dir=out_dir)

            packet = build_evidence_packet(
                contract_id="offline-unit-parity",
                run_id="run-001",
                git_head="1a2b3c4",
                git_dirty=False,
                risk_tier=2,
                environment="offline",
                status="pass",
                metrics={"exit_code": 0, "tests_passed": 18},
                artifacts=[artifact],
                timestamp_utc="2026-12-09T18:00:00Z",
            )
            json_path, md_path = write_evidence_packet(packet, out_dir)
            self.assertTrue(json_path.is_file())
            self.assertTrue(md_path.is_file())

            ok = verify_evidence_packet(json_path, verify_artifacts=True)
            self.assertTrue(ok.valid, ok.errors)
            self.assertEqual(ok.expected_sha256, ok.actual_sha256)

            # 1-byte tamper inside metrics value
            original_text = json_path.read_text(encoding="utf-8")
            tampered_text = original_text.replace('"tests_passed": 18', '"tests_passed": 19')
            self.assertNotEqual(original_text, tampered_text)
            json_path.write_text(tampered_text, encoding="utf-8")
            bad = verify_evidence_packet(json_path)
            self.assertFalse(bad.valid)
            self.assertTrue(any("packet_sha256 mismatch" in e for e in bad.errors))

            # Extra injected key rejected
            injected = json.loads(original_text)
            injected["injected_claim"] = "fake"
            json_path.write_text(json.dumps(injected, indent=2), encoding="utf-8")
            bad_extra = verify_evidence_packet(json_path)
            self.assertFalse(bad_extra.valid)
            self.assertTrue(any("Unexpected top-level key" in e for e in bad_extra.errors))

            # Restore packet JSON, then tamper 1 byte of the raw artifact
            json_path.write_text(original_text, encoding="utf-8")
            raw_log.write_text("all checks passed!\n", encoding="utf-8")
            bad_art = verify_evidence_packet(json_path, verify_artifacts=True)
            self.assertFalse(bad_art.valid)
            self.assertTrue(any("SHA-256 mismatch" in e for e in bad_art.errors))

    def test_benchmark_checklist_rejects_missing_or_invalid_fields(self) -> None:
        valid_cl = {
            "n": 3,
            "spread": "12.0..12.8 CU-s",
            "limiter": "VertiPaq SE scan",
            "errors_zero": True,
            "work_verified": True,
        }
        self.assertEqual(validate_benchmark_checklist(valid_cl), [])

        for missing_key in ("n", "spread", "limiter", "errors_zero", "work_verified"):
            incomplete = dict(valid_cl)
            del incomplete[missing_key]
            errs = validate_benchmark_checklist(incomplete)
            self.assertTrue(any(missing_key in e for e in errs), f"Expected error for {missing_key}")
            with self.assertRaises(EvidenceValidationError):
                build_evidence_packet(
                    contract_id="bench",
                    run_id="r1",
                    git_head="abc",
                    git_dirty=False,
                    risk_tier=3,
                    environment="lab",
                    status="pass",
                    benchmark_checklist=incomplete,
                    benchmark_checklist_required=True,
                )

        bad_errors_zero = {**valid_cl, "errors_zero": False}
        self.assertTrue(validate_benchmark_checklist(bad_errors_zero))
        bad_n_bool = {**valid_cl, "n": True}
        self.assertTrue(validate_benchmark_checklist(bad_n_bool))
        bad_work = {**valid_cl, "work_verified": False}
        self.assertTrue(validate_benchmark_checklist(bad_work))

    def test_evidence_packet_markdown_enforces_60_line_cap_under_heavy_load(self) -> None:
        packet = build_evidence_packet(
            contract_id="stress-test",
            run_id="run-heavy",
            git_head="deadbee",
            git_dirty=True,
            risk_tier=3,
            environment="lab",
            status="pass",
            metrics={f"metric_{i:02d}": i * 1.5 for i in range(40)},
            benchmark_checklist={
                "n": 5,
                "spread": "10.1..10.9 ms",
                "limiter": "CPU bound",
                "errors_zero": True,
                "work_verified": True,
            },
        )
        scorecard = [
            {"gate": f"Gate {i}", "status": "PASS", "details": f"Detail line {i}"}
            for i in range(30)
        ]
        deltas = [
            {"metric": f"Delta {i}", "value": f"-{i}%", "notes": "lab"}
            for i in range(30)
        ]
        decisions = [f"Open decision item {i}" for i in range(25)]

        md = render_evidence_packet_markdown(
            packet,
            gate_scorecard=scorecard,
            primary_deltas=deltas,
            open_decisions=decisions,
        )
        lines = md.splitlines()
        self.assertLessEqual(len(lines), MAX_SUMMARY_LINES)
        self.assertIn("### 1. Gate Scorecard", md)
        self.assertIn("### 2. Claim Grounding %", md)
        self.assertIn("### 3. Primary Deltas", md)
        self.assertIn("### 4. Open Decisions", md)

    def test_evidence_packet_edge_validations_nan_cu_filter_and_header_newlines(self) -> None:
        base_cl = {
            "n": 3,
            "spread": "12.0..12.8 CU-s",
            "limiter": "VertiPaq SE scan",
            "errors_zero": True,
            "work_verified": True,
        }
        for bad_filter in ("", "   ", "false", "FALSE", "False", "0", False):
            errs = validate_benchmark_checklist(
                {**base_cl, "workspace_cu_filter": bad_filter},
                require_workspace_cu_filter=True,
            )
            self.assertTrue(errs, f"Expected workspace_cu_filter={bad_filter!r} to fail")

        ok_errs = validate_benchmark_checklist(
            {**base_cl, "workspace_cu_filter": "WorkspaceId eq 'abc'"},
            require_workspace_cu_filter=True,
        )
        self.assertEqual(ok_errs, [])

        for bad_num in (float("nan"), float("inf"), float("-inf")):
            self.assertTrue(validate_benchmark_checklist({**base_cl, "spread": bad_num}))
            with self.assertRaises(EvidenceValidationError):
                build_evidence_packet(
                    contract_id="nan-check",
                    run_id="r1",
                    git_head="abc",
                    git_dirty=False,
                    risk_tier=2,
                    environment="offline",
                    status="pass",
                    metrics={"latency_ms": bad_num},
                )

        with tempfile.TemporaryDirectory() as tmp:
            bad_json_path = _write_text(
                Path(tmp) / "evidence_packet.json",
                json.dumps(
                    {
                        "contract_id": "c",
                        "run_id": "r",
                        "timestamp_utc": "2026-12-09T00:00:00Z",
                        "git_head": "abc",
                        "git_dirty": False,
                        "risk_tier": 2,
                        "environment": "offline",
                        "status": "pass",
                        "metrics": {"val": 1.0},
                        "benchmark_checklist": {},
                        "artifacts": [],
                        "packet_sha256": "0" * 64,
                    }
                ).replace("1.0", "NaN"),
            )
            ver = verify_evidence_packet(bad_json_path)
            self.assertFalse(ver.valid)

        nl_packet = build_evidence_packet(
            contract_id="bad\n" * 40,
            run_id="run\r\n" * 30,
            git_head="head\n" * 30,
            git_dirty=False,
            risk_tier=2,
            environment="offline",
            status="pass",
            timestamp_utc="2026-12-09T00:00:00Z\nline2",
        )
        md = render_evidence_packet_markdown(nl_packet)
        self.assertLessEqual(len(md.splitlines()), MAX_SUMMARY_LINES)


class TestFeatureMapValidator(unittest.TestCase):
    def test_rejects_broken_paths_unknown_contracts_and_invalid_4h2(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_text(root / "src" / "app.py", "x = 1\n")
            _write_text(root / "tests" / "test_app.py", "def test_ok(): pass\n")
            _write_text(root / "docs" / "guide.md", "# Guide\n")
            bad_fdoc = _write_text(
                root / "docs" / "bad_feature.md",
                "# Bad\n\n## Sub-features\n- s1\n\n## How to get to it\n- click\n",
            )
            fmap_path = _write_text(
                root / "harness" / "project" / "feature_map.yaml",
                (
                    "schema_version: 1\n"
                    "features:\n"
                    "  - id: broken-feature\n"
                    "    title: Broken Feature\n"
                    "    risk_tier: 2\n"
                    "    user_facing: true\n"
                    "    code_globs:\n"
                    "      - 'src/missing/**/*.py'\n"
                    "    offline_tests:\n"
                    "      - 'tests/test_missing.py'\n"
                    "    verify_contracts:\n"
                    "      - ghost-contract\n"
                    "    docs:\n"
                    "      - 'docs/missing.md'\n"
                    f"    feature_doc: {bad_fdoc.relative_to(root).as_posix()}\n"
                    "  - id: tier3-no-contract\n"
                    "    title: Missing Contract\n"
                    "    risk_tier: 3\n"
                    "    user_facing: true\n"
                    "    code_globs:\n"
                    "      - 'src/app.py'\n"
                    "    offline_tests:\n"
                    "      - 'tests/test_app.py'\n"
                    "    verify_contracts: []\n"
                    "    docs:\n"
                    "      - 'docs/guide.md'\n"
                ),
            )
            res = validate_feature_map(
                root,
                feature_map_path=fmap_path,
                known_contracts={"offline-unit-parity"},
                force_stdlib_yaml=True,
            )
            self.assertFalse(res.valid)
            rule_ids = {issue.rule_id for issue in res.issues}
            self.assertIn("L3.FMAP.CODE_GLOB_NO_MATCH", rule_ids)
            self.assertIn("L3.FMAP.OFFLINE_TEST_NO_MATCH", rule_ids)
            self.assertIn("L3.FMAP.CONTRACT_UNKNOWN", rule_ids)
            self.assertIn("L3.FMAP.DOC_NOT_FOUND", rule_ids)
            self.assertIn("L3.FMAP.FEATURE_DOC_4H2", rule_ids)
            self.assertIn("L3.FMAP.CONTRACT_REQUIRED", rule_ids)
            self.assertIn("L3.FMAP.USER_FACING_4H2", rule_ids)

            # Every issue converts cleanly into a Finding
            findings = [issue.to_finding() for issue in res.issues]
            self.assertTrue(all(f.layer == "L3_VERIFY" for f in findings))

    def test_valid_4h2_feature_doc_passes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            entry = FeatureEntry(
                id="demo-ui",
                title="Demo UI",
                risk_tier=2,
                code_globs=("src/app.py",),
                offline_tests=("tests/test_app.py",),
                verify_contracts=("offline-check",),
                docs=("docs/demo.md",),
                user_facing=True,
                sub_features=("open-page", "save-item"),
                how_to_get_to_it=("Click top menu -> Demo",),
                driving_it=("Preconditions: local server up -> run control-demo drive",),
                gotchas=("Wait for async hydration before asserting state",),
            )
            doc = _write_text(root / "docs" / "demo_feature.md", render_feature_doc_4h2(entry))
            self.assertEqual(validate_feature_doc_4h2(doc), [])

            # Delimiter variations pass
            delim_doc = _write_text(
                root / "docs" / "delim_feature.md",
                (
                    "# Delim\n\n"
                    "## sub-features: core\n- a\n\n"
                    "## How to get to it (user POV)\n- b\n\n"
                    "## Driving it: CLI\n- c\n\n"
                    "## Gotchas(known)\n- d\n"
                ),
            )
            self.assertEqual(validate_feature_doc_4h2(delim_doc), [])

    def test_validate_feature_doc_4h2_enforces_order_and_word_boundaries(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            reversed_doc = _write_text(
                root / "reversed.md",
                (
                    "# Reversed\n\n"
                    "## Gotchas\n- g\n\n"
                    "## Driving it\n- d\n\n"
                    "## How to get to it\n- h\n\n"
                    "## Sub-features\n- s\n"
                ),
            )
            rev_errs = validate_feature_doc_4h2(reversed_doc)
            self.assertTrue(rev_errs, "Expected reverse-order 4-H2 headings to fail")

            swapped_doc = _write_text(
                root / "swapped.md",
                (
                    "# Swapped\n\n"
                    "## Sub-features\n- s\n\n"
                    "## Driving it\n- d\n\n"
                    "## How to get to it\n- h\n\n"
                    "## Gotchas\n- g\n"
                ),
            )
            swap_errs = validate_feature_doc_4h2(swapped_doc)
            self.assertTrue(swap_errs, "Expected out-of-order 4-H2 headings to fail")

            prefix_mash_doc = _write_text(
                root / "mash.md",
                (
                    "# Mash\n\n"
                    "## Sub-featuresXYZ\n- s\n\n"
                    "## How to get to it\n- h\n\n"
                    "## Driving it\n- d\n\n"
                    "## GotchasUnrelated\n- g\n"
                ),
            )
            mash_errs = validate_feature_doc_4h2(prefix_mash_doc)
            self.assertGreaterEqual(len(mash_errs), 2)
            self.assertTrue(any("Sub-features" in e for e in mash_errs))
            self.assertTrue(any("Gotchas" in e for e in mash_errs))

    def test_duplicate_feature_ids_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            dup = _write_text(
                root / "feature_map.yaml",
                (
                    "schema_version: 1\n"
                    "features:\n"
                    "  - id: dup-feat\n"
                    "    title: First\n"
                    "    risk_tier: 1\n"
                    "  - id: dup-feat\n"
                    "    title: Second\n"
                    "    risk_tier: 1\n"
                ),
            )
            with self.assertRaises(FeatureMapError):
                load_feature_map(dup, force_stdlib_yaml=True)


class TestLiveRepoIntegrationAndInvariants(unittest.TestCase):
    def test_cli_subcommand_plugin_protocol_and_discovery(self) -> None:
        self.assertIsInstance(CLI_COMMAND, SubcommandPlugin)
        self.assertEqual(CLI_COMMAND.name, "verify")
        discovered = cli.discover_subcommand("verify")
        self.assertIsNotNone(discovered)
        assert discovered is not None
        self.assertEqual(discovered.name, "verify")

    def test_repo_contracts_and_feature_map_load_without_pyyaml_and_under_perf_budget(self) -> None:
        with patch.dict(sys.modules, {"yaml": None}):
            t0 = time.perf_counter()
            config = load_config(TARGET_REPO)
            contracts = load_contracts(TARGET_REPO, config=config)
            fmap_result = validate_feature_map(
                TARGET_REPO,
                known_contracts=contracts.keys(),
            )
            elapsed = time.perf_counter() - t0

        self.assertLess(
            elapsed,
            0.5,
            f"Contract load + feature_map audit exceeded 0.5s budget: {elapsed:.3f}s",
        )
        self.assertTrue(fmap_result.valid, [i.to_dict() for i in fmap_result.issues])
        self.assertGreaterEqual(fmap_result.feature_count, 6)

        expected_ids = {
            "offline-unit-parity",
            "intended-vs-live-audit",
            "interactive-cu-replay",
            "report-compare-regression",
            "pre-deploy-sql-and-dax-parity",
        }
        self.assertEqual(set(contracts.keys()), expected_ids)

        cu = contracts["interactive-cu-replay"]
        self.assertEqual(cu.scope, "live_lab")
        self.assertEqual(cu.exclusive_lock, "chrome-cdp-9222")
        self.assertEqual(cu.required_env_scoped.get("RUN_LIVE_E2E"), "1")
        self.assertTrue(cu.benchmark_checklist_required)
        self.assertTrue(cu.oracle.require_workspace_cu_filter)
        self.assertEqual(cu.external_skill_ref, ".claude/skills/fabric-interactive-cu-test")

        rc = contracts["report-compare-regression"]
        self.assertEqual(rc.scope, "live_lab")
        self.assertEqual(rc.exclusive_lock, "chrome-cdp-9222")
        self.assertEqual(rc.required_env_scoped.get("RUN_LIVE_E2E"), "1")
        self.assertEqual(rc.external_skill_ref, ".claude/skills/fabric-report-compare")

        audit = contracts["intended-vs-live-audit"]
        self.assertIn("report-compare-regression", audit.required_before)
        ordered_ids = [c.id for c in order_contracts(contracts)]
        self.assertLess(
            ordered_ids.index("intended-vs-live-audit"),
            ordered_ids.index("report-compare-regression"),
        )

    def test_cli_refuses_live_contract_with_exit_2_and_validates_feature_map(self) -> None:
        code, _out, err = _run_cli_capture(
            ["--repo-root", str(TARGET_REPO), "verify", "--contract", "interactive-cu-replay"]
        )
        self.assertEqual(code, 2)
        self.assertIn("--allow-live", err)

        fm_code, fm_out, fm_err = _run_cli_capture(
            ["--repo-root", str(TARGET_REPO), "verify", "--check-feature-map"]
        )
        self.assertEqual(fm_code, 0, fm_err)
        self.assertIn("feature_map VALID", fm_out)

    def test_cli_verify_offline_contract_emits_signed_packet_and_compact_summary(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp) / "proof"
            code, out, err = _run_cli_capture(
                [
                    "--repo-root",
                    str(TARGET_REPO),
                    "verify",
                    "--contract",
                    "offline-unit-parity",
                    "--out",
                    str(out_dir),
                ]
            )
            self.assertEqual(code, 0, err)
            self.assertIn("PASS", out)

            pkt_json = out_dir / "evidence_packet.json"
            pkt_md = out_dir / "evidence_packet.md"
            self.assertTrue(pkt_json.is_file())
            self.assertTrue(pkt_md.is_file())

            ver = verify_evidence_packet(pkt_json, verify_artifacts=True)
            self.assertTrue(ver.valid, ver.errors)

            md_lines = pkt_md.read_text(encoding="utf-8").splitlines()
            self.assertLessEqual(len(md_lines), MAX_SUMMARY_LINES)

            # Verify --verify-packet CLI path works too
            v_code, v_out, v_err = _run_cli_capture(
                [
                    "--repo-root",
                    str(TARGET_REPO),
                    "verify",
                    "--verify-packet",
                    str(pkt_json),
                    "--verify-artifacts",
                ]
            )
            self.assertEqual(v_code, 0, v_err)
            self.assertIn("VALID", v_out)

    def test_cli_verify_all_without_allow_live_runs_only_offline_contracts(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp) / "all-proof"
            code, out, err = _run_cli_capture(
                [
                    "--repo-root",
                    str(TARGET_REPO),
                    "verify",
                    "--contract",
                    "all",
                    "--out",
                    str(out_dir),
                ]
            )
            self.assertEqual(code, 0, err)
            self.assertIn("offline-unit-parity", out)
            self.assertIn("Skipped live contract(s)", out)
            self.assertTrue((out_dir / "offline-unit-parity" / "evidence_packet.json").is_file())
            self.assertFalse((out_dir / "interactive-cu-replay").exists())

    def test_cli_verify_all_short_circuits_dependent_contracts_on_prerequisite_failure(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_text(
                root / "harness.yaml",
                (
                    "schema_version: 1\n"
                    "project:\n"
                    "  name: demo-short-circuit\n"
                    "layer3_verify:\n"
                    "  contracts_dir: harness/project/verify_contracts\n"
                    "  feature_map: harness/project/feature_map.yaml\n"
                ),
            )
            b_marker = root / "b_ran.txt"
            c_marker = root / "c_ran.txt"
            _write_text(
                root / "harness" / "project" / "verify_contracts" / "a.json",
                json.dumps(
                    {
                        "id": "a",
                        "scope": "offline",
                        "required_before": ["b"],
                        "command": ["python", "-c", "import sys; sys.exit(1)"],
                    }
                ),
            )
            _write_text(
                root / "harness" / "project" / "verify_contracts" / "b.json",
                json.dumps(
                    {
                        "id": "b",
                        "scope": "offline",
                        "required_before": ["c"],
                        "command": [
                            "python",
                            "-c",
                            f"from pathlib import Path; Path({str(b_marker)!r}).write_text('ran')",
                        ],
                    }
                ),
            )
            _write_text(
                root / "harness" / "project" / "verify_contracts" / "c.json",
                json.dumps(
                    {
                        "id": "c",
                        "scope": "offline",
                        "command": [
                            "python",
                            "-c",
                            f"from pathlib import Path; Path({str(c_marker)!r}).write_text('ran')",
                        ],
                    }
                ),
            )

            out_dir = root / "out"
            code, out, err = _run_cli_capture(
                [
                    "--repo-root",
                    str(root),
                    "verify",
                    "--contract",
                    "all",
                    "--out",
                    str(out_dir),
                ]
            )
            self.assertEqual(code, 1)
            self.assertFalse(b_marker.exists(), "Dependent contract 'b' must not run when 'a' fails")
            self.assertFalse(c_marker.exists(), "Transitive dependent 'c' must not run when 'b' is blocked")
            self.assertIn("a", err)
            self.assertIn("Blocked by failed prerequisite", err)

            # JSON output also reflects blocked status
            out_json = root / "out_json"
            j_code, j_out, _j_err = _run_cli_capture(
                [
                    "--repo-root",
                    str(root),
                    "verify",
                    "--contract",
                    "all",
                    "--out",
                    str(out_json),
                    "--format",
                    "json",
                ]
            )
            self.assertEqual(j_code, 1)
            self.assertFalse(b_marker.exists())
            self.assertFalse(c_marker.exists())
            payload = json.loads(j_out)
            by_id = {r["contract_id"]: r for r in payload["results"]}
            self.assertEqual(by_id["a"]["status"], "fail")
            self.assertEqual(by_id["b"]["status"], "fail")
            self.assertEqual(by_id["c"]["status"], "fail")
            self.assertTrue(any("a" in msg for msg in by_id["b"]["preflight_errors"]))
            self.assertTrue(any("b" in msg for msg in by_id["c"]["preflight_errors"]))

    def test_cli_check_feature_map_with_contract_prints_issues_to_stderr(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_text(
                root / "harness.yaml",
                (
                    "schema_version: 1\n"
                    "project:\n"
                    "  name: demo-fmap-cli\n"
                    "layer3_verify:\n"
                    "  contracts_dir: harness/project/verify_contracts\n"
                    "  feature_map: harness/project/feature_map.yaml\n"
                ),
            )
            _write_text(
                root / "harness" / "project" / "verify_contracts" / "ok.json",
                json.dumps({"id": "ok", "scope": "offline", "command": ["python", "-c", "print('ok')"]}),
            )
            _write_text(
                root / "harness" / "project" / "feature_map.yaml",
                (
                    "schema_version: 1\n"
                    "features:\n"
                    "  - id: broken-feat\n"
                    "    title: Broken\n"
                    "    risk_tier: 2\n"
                    "    code_globs:\n"
                    "      - 'src/missing.py'\n"
                    "    offline_tests:\n"
                    "      - 'tests/missing.py'\n"
                    "    verify_contracts:\n"
                    "      - ok\n"
                    "    docs:\n"
                    "      - 'docs/missing.md'\n"
                ),
            )
            out_dir = root / "out"
            code, out, err = _run_cli_capture(
                [
                    "--repo-root",
                    str(root),
                    "verify",
                    "--check-feature-map",
                    "--contract",
                    "ok",
                    "--out",
                    str(out_dir),
                ]
            )
            self.assertEqual(code, 1)
            self.assertIn("PASS", out)
            self.assertIn("feature_map INVALID", err)
            self.assertIn("L3.FMAP.CODE_GLOB_NO_MATCH", err)
            self.assertIn("broken-feat", err)

            j_code, j_out, _j_err = _run_cli_capture(
                [
                    "--repo-root",
                    str(root),
                    "verify",
                    "--check-feature-map",
                    "--contract",
                    "ok",
                    "--out",
                    str(root / "out_json"),
                    "--format",
                    "json",
                ]
            )
            self.assertEqual(j_code, 1)
            payload = json.loads(j_out)
            self.assertFalse(payload["feature_map"]["valid"])
            self.assertGreaterEqual(len(payload["feature_map"]["issues"]), 3)

    def test_hard_invariant_5_layer3_core_is_project_agnostic(self) -> None:
        core_dir = REPO_ROOT / "harness" / "core" / "layer3_verify"
        forbidden_patterns = (
            re.compile(r"fabric-model-analyzer", re.IGNORECASE),
            re.compile(r"fabric_analyzer", re.IGNORECASE),
            re.compile(r"\bdynam\b", re.IGNORECASE),
            re.compile(r"\.claude/"),
            re.compile(r"chrome-cdp-9222"),
            re.compile(r"RUN_LIVE_E2E"),
        )
        japanese_re = re.compile(r"[\u3040-\u30ff\u4e00-\u9fff]")

        py_files = sorted(core_dir.glob("*.py"))
        self.assertEqual(len(py_files), 5)
        for py_file in py_files:
            content = py_file.read_text(encoding="utf-8")
            for pattern in forbidden_patterns:
                self.assertIsNone(
                    pattern.search(content),
                    f"Hard Invariant 5 violation: {py_file.name} matches {pattern.pattern!r}",
                )
            self.assertIsNone(
                japanese_re.search(content),
                f"Hard Invariant 5 violation: {py_file.name} contains Japanese characters",
            )


if __name__ == "__main__":
    unittest.main()
