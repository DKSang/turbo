"""Unit and portability tests for Ticket 10: Evidence Ledger SSOT, render, init, and Copier pack."""

from __future__ import annotations

import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from harness import cli
from harness.core.config import load_config, parse_yaml_stdlib
from harness.core.init_scaffold import detect_repo_stack, dump_yaml_stdlib, scaffold_repository
from harness.core.layer1_arch.ssot_render import (
    DEFAULT_EVIDENCE_SCHEMA,
    DEFAULT_MARKDOWN_TEMPLATE,
    SsotRenderDriftCheck,
    SsotRenderError,
    load_evidence_schema,
    render_markdown_table,
    run_render,
    validate_entry_collection,
    validate_evidence_entry,
)
from harness.core.schema import CheckContext
from harness.core.sync.shimmer import write_version_manifest

REPO_ROOT = Path(__file__).resolve().parents[3]  # engine root (this repo)
TARGET_REPO = REPO_ROOT / "tests" / "fixtures" / "target_repo"  # stand-in target repo owning harness.yaml
SCHEMA_FILE = REPO_ROOT / "evidence" / "schema" / "evidence-entry.schema.json"
TEMPLATE_FILE = TARGET_REPO / "harness" / "project" / "templates" / "lab-results-register.md.tmpl"
LIVE_REGISTER_FILE = TARGET_REPO / "docs" / "reports" / "lab-results-register.md"

_SAMPLE_SHA256 = "a" * 64


def _make_entry(
    entry_id: str = "L001",
    *,
    status: str = "current",
    superseded_by: str | None = None,
    baseline_ref: str | None = None,
    value: float | int | None = 100.0,
    unit: str = "CU-s",
    n: int | None = 3,
    raw_artifacts: list[dict[str, str]] | None = None,
    created_at: str = "2026-11-01",
    notes: str | None = "Measured lab baseline",
    caveat: str | None = None,
) -> dict[str, object]:
    artifacts = (
        raw_artifacts
        if raw_artifacts is not None
        else [{"path": f"evidence/raw/{entry_id}.json", "sha256": _SAMPLE_SHA256}]
    )
    return {
        "id": entry_id,
        "subject": "model:SalesModel",
        "domain": "interactive CU",
        "environment": "lab",
        "status": status,
        "superseded_by": superseded_by,
        "baseline_ref": baseline_ref,
        "metric": "query_cu",
        "value": value,
        "unit": unit,
        "n": n,
        "spread": {"min": 95.0, "max": 105.0},
        "limiter": "FE formula engine",
        "validity_checks": ["errors_zero", "work_verified"],
        "raw_artifacts": artifacts,
        "method": "python scripts/bench.py",
        "git_sha": "abc1234",
        "created_at": created_at,
        "title": f"Entry {entry_id}",
        "versions": "v0 vs v1",
        "model": "SalesModel",
        "notes": notes,
        "caveat": caveat,
    }


def _copy_portable_harness(dest_root: Path) -> None:
    src_harness = REPO_ROOT / "harness"
    dst_harness = dest_root / "harness"
    dst_harness.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src_harness / "__init__.py", dst_harness / "__init__.py")
    shutil.copy2(src_harness / "cli.py", dst_harness / "cli.py")
    shutil.copytree(
        src_harness / "core",
        dst_harness / "core",
        ignore=shutil.ignore_patterns("__pycache__", "*.pyc", "*.pyo"),
    )
    shutil.copytree(
        src_harness / "profiles",
        dst_harness / "profiles",
        ignore=shutil.ignore_patterns("__pycache__", "*.pyc", "*.pyo"),
    )
    templates_dir = TARGET_REPO / "harness" / "project" / "templates"
    if templates_dir.is_dir():
        shutil.copytree(templates_dir, dst_harness / "project" / "templates")
    write_version_manifest(dest_root)


class TestEvidenceSchemaValidation(unittest.TestCase):
    def test_schema_file_matches_embedded_fallback_parity(self) -> None:
        on_disk = json.loads(SCHEMA_FILE.read_text(encoding="utf-8"))
        self.assertEqual(on_disk, DEFAULT_EVIDENCE_SCHEMA)
        self.assertEqual(load_evidence_schema(REPO_ROOT), on_disk)
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(load_evidence_schema(Path(tmp)), on_disk)

    def test_all_valid_statuses_pass(self) -> None:
        for st in ("historical", "failed", "inconclusive", "invalidated"):
            entry = _make_entry("L010", status=st, raw_artifacts=[], n=0, value=None)
            self.assertEqual(validate_evidence_entry(entry), [], msg=f"status={st} should pass")

        current_entry = _make_entry("L011", status="current", n=3, value=42.5)
        self.assertEqual(validate_evidence_entry(current_entry), [])

        superseded_entry = _make_entry("L012", status="superseded", superseded_by="L011")
        self.assertEqual(validate_evidence_entry(superseded_entry), [])

        estimate_entry = _make_entry(
            "L013",
            status="estimate",
            n=0,
            raw_artifacts=[],
            caveat="Extrapolated from lab sample",
        )
        self.assertEqual(validate_evidence_entry(estimate_entry), [])

    def test_if_then_and_type_constraints_reject_violations(self) -> None:
        bad_current_n0 = _make_entry("L020", status="current", n=0)
        self.assertTrue(any("n" in err for err in validate_evidence_entry(bad_current_n0)))

        bad_current_null_val = _make_entry("L021", status="current", value=None)
        self.assertTrue(any("value" in err for err in validate_evidence_entry(bad_current_null_val)))

        bad_current_empty_raw = _make_entry("L022", status="current", raw_artifacts=[])
        self.assertTrue(any("raw_artifacts" in err for err in validate_evidence_entry(bad_current_empty_raw)))

        bad_current_sup = _make_entry("L023", status="current", superseded_by="L024")
        self.assertTrue(any("superseded_by" in err for err in validate_evidence_entry(bad_current_sup)))

        bad_superseded_null = _make_entry("L024", status="superseded", superseded_by=None)
        self.assertTrue(any("superseded_by" in err for err in validate_evidence_entry(bad_superseded_null)))

        bad_bool_n = _make_entry("L025", status="current", n=True)
        self.assertTrue(any("n" in err for err in validate_evidence_entry(bad_bool_n)))

        bad_bool_val = _make_entry("L026", status="current", value=False)
        self.assertTrue(any("value" in err for err in validate_evidence_entry(bad_bool_val)))

        bad_sha = _make_entry(
            "L027",
            status="current",
            raw_artifacts=[{"path": "raw/x.json", "sha256": "not-a-hex"}],
        )
        self.assertTrue(any("sha256" in err for err in validate_evidence_entry(bad_sha)))

        bad_extra = _make_entry("L028")
        bad_extra["unknown_key"] = "oops"
        self.assertTrue(any("additional" in err for err in validate_evidence_entry(bad_extra)))

        bad_date = _make_entry("L029", created_at="2026-02-30")
        self.assertTrue(any("created_at" in err for err in validate_evidence_entry(bad_date)))

    def test_collection_checks_duplicate_dangling_and_unit_mismatch(self) -> None:
        e1 = _make_entry("L001", value=100.0, unit="CU-s")
        e1_dup = _make_entry("L001", value=90.0, unit="CU-s")
        dup_errs = validate_entry_collection([("a.yaml", e1), ("b.yaml", e1_dup)], DEFAULT_EVIDENCE_SCHEMA)
        self.assertTrue(any("duplicate entry id" in err for err in dup_errs))

        e_dangling_base = _make_entry("L002", baseline_ref="L999")
        e_dangling_sup = _make_entry("L003", status="superseded", superseded_by="L888")
        dang_errs = validate_entry_collection(
            [("a.yaml", e1), ("b.yaml", e_dangling_base), ("c.yaml", e_dangling_sup)],
            DEFAULT_EVIDENCE_SCHEMA,
        )
        self.assertTrue(any("dangling baseline_ref" in err for err in dang_errs))
        self.assertTrue(any("dangling superseded_by" in err for err in dang_errs))

        e_unit_mismatch = _make_entry("L004", baseline_ref="L001", value=500.0, unit="ms")
        unit_errs = validate_entry_collection(
            [("a.yaml", e1), ("d.yaml", e_unit_mismatch)],
            DEFAULT_EVIDENCE_SCHEMA,
        )
        self.assertTrue(any("unit mismatch" in err for err in unit_errs))


class TestSsotRenderAndDrift(unittest.TestCase):
    def test_deterministic_sort_delta_zero_baseline_and_pipe_escaping(self) -> None:
        tmpl = TEMPLATE_FILE.read_text(encoding="utf-8")
        entries = [
            _make_entry(
                "L003",
                created_at="2026-11-05",
                baseline_ref="L002",
                value=50.0,
                unit="CU-s",
                notes="Zero baseline | pipe test",
            ),
            _make_entry(
                "L002",
                created_at="2026-11-02",
                baseline_ref="L001",
                value=0.0,
                unit="CU-s",
                notes="Zero value row",
            ),
            _make_entry(
                "L001",
                created_at="2026-11-01",
                value=100.0,
                unit="CU-s",
                notes="Initial baseline",
            ),
            _make_entry(
                "L004",
                created_at="2026-11-05",
                baseline_ref="L001",
                value=57.9,
                unit="CU-s",
                notes="Optimized run",
            ),
        ]
        rendered1 = render_markdown_table(entries, tmpl)
        rendered2 = render_markdown_table(list(reversed(entries)), tmpl)
        self.assertEqual(rendered1, rendered2)

        row_lines = [ln for ln in rendered1.splitlines() if ln.startswith("| L")]
        self.assertEqual(len(row_lines), 4)
        self.assertEqual(
            [ln.split("|")[1].strip() for ln in row_lines],
            ["L001", "L002", "L003", "L004"],
        )
        self.assertIn("-100.0%", row_lines[1])
        self.assertIn("N/A (baseline=0 vs L002)", row_lines[2])
        self.assertIn(r"Zero baseline \| pipe test", row_lines[2])
        self.assertIn("-42.1%", row_lines[3])
        self.assertIn("0.58x", row_lines[3])

        for row in row_lines:
            unescaped_cells = row.replace(r"\|", "PIPE").split("|")
            self.assertEqual(len(unescaped_cells), 14, msg=f"Broken columns in row: {row}")

    def test_render_check_dry_run_disabled_and_agents_integration(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _copy_portable_harness(root)
            (root / "src").mkdir()
            (root / "src" / "app.py").write_text("X = 1\n", encoding="utf-8")

            scaffold_repository(root, project_name="render-demo", profiles=("python",), sync_hooks_enabled=False)

            entries_dir = root / "evidence" / "entries"
            entries_dir.mkdir(parents=True, exist_ok=True)
            (entries_dir / "README.md").write_text("# Ignore me\n", encoding="utf-8")
            (entries_dir / "L001.json").write_text(json.dumps(_make_entry("L001", value=200.0)), encoding="utf-8")
            (entries_dir / "L002.json").write_text(
                json.dumps(_make_entry("L002", baseline_ref="L001", value=100.0, created_at="2026-11-02")),
                encoding="utf-8",
            )

            h_yaml = (root / "harness.yaml").read_text(encoding="utf-8")
            h_yaml = h_yaml.replace(
                "ssot_renders:",
                "ssot_renders:\n    - id: L1.SSOT.REG\n      generator: markdown_table\n"
                '      source_glob: "evidence/entries/*"\n'
                '      template: "harness/project/templates/lab-results-register.md.tmpl"\n'
                '      output: "docs/reports/register.md"\n'
                "      enabled: true",
            )
            (root / "harness.yaml").write_text(h_yaml, encoding="utf-8")

            reg_path = root / "docs" / "reports" / "register.md"
            reg_path.parent.mkdir(parents=True, exist_ok=True)
            reg_path.write_text("stale content\n", encoding="utf-8")

            # dry-run never mutates target
            with patch("sys.stdout", io.StringIO()):
                rc_dry = cli.main(["--repo-root", str(root), "render", "--target", "registers", "--dry-run"])
            self.assertEqual(rc_dry, 0)
            self.assertEqual(reg_path.read_text(encoding="utf-8"), "stale content\n")

            # --check fails on drift
            with patch("sys.stdout", io.StringIO()):
                rc_chk_fail = cli.main(["--repo-root", str(root), "render", "--target", "registers", "--check"])
            self.assertEqual(rc_chk_fail, 1)

            # render writes deterministically, then --check passes
            with patch("sys.stdout", io.StringIO()):
                rc_write = cli.main(["--repo-root", str(root), "render", "--target", "all"])
            self.assertEqual(rc_write, 0)
            with patch("sys.stdout", io.StringIO()):
                rc_chk_ok = cli.main(["--repo-root", str(root), "render", "--target", "all", "--check"])
            self.assertEqual(rc_chk_ok, 0)

            # 1-byte drift fails --check
            raw_bytes = reg_path.read_bytes()
            reg_path.write_bytes(raw_bytes[:-1] + b"X")
            with patch("sys.stdout", io.StringIO()):
                rc_1byte = cli.main(["--repo-root", str(root), "render", "--target", "all", "--check"])
            self.assertEqual(rc_1byte, 1)

            # disabled target skips in check plugin & CLI --check
            h_disabled = h_yaml.replace("enabled: true", "enabled: false", 1)
            (root / "harness.yaml").write_text(h_disabled, encoding="utf-8")
            cfg_disabled = load_config(root, force_stdlib_yaml=True)
            report_disabled = run_render(root, cfg_disabled, target="registers", check_only=True)
            self.assertTrue(report_disabled.ok)
            self.assertEqual(report_disabled.targets[0].status, "skipped")

            ctx = CheckContext(repo_root=root, config=cfg_disabled)
            self.assertEqual(SsotRenderDriftCheck().run(ctx), [])

            # --dry-run on disabled target with --id still renders without touching disk
            report_dry_disabled = run_render(
                root,
                cfg_disabled,
                target="registers",
                target_id="L1.SSOT.REG",
                dry_run=True,
            )
            self.assertTrue(report_dry_disabled.ok)
            self.assertEqual(report_dry_disabled.targets[0].status, "dry_run")
            self.assertIn("-50.0%", report_dry_disabled.targets[0].rendered_text)


class TestInitScaffoldAndPortability(unittest.TestCase):
    def test_stack_autodetection_across_synthetic_repos(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)

            py_repo = base / "py-repo"
            py_repo.mkdir()
            (py_repo / "pyproject.toml").write_text('[project]\nname = "demo"\n', encoding="utf-8")
            self.assertIn("python", detect_repo_stack(py_repo).profiles)

            ts_repo = base / "ts-repo"
            ts_repo.mkdir()
            (ts_repo / "package.json").write_text('{"name": "web"}\n', encoding="utf-8")
            self.assertIn("typescript", detect_repo_stack(ts_repo).profiles)

            sql_repo = base / "sql-repo"
            sql_repo.mkdir()
            (sql_repo / "models").mkdir()
            (sql_repo / "models" / "orders.sql").write_text("SELECT id FROM orders;\n", encoding="utf-8")
            self.assertIn("sql", detect_repo_stack(sql_repo).profiles)

            bi_repo = base / "bi-repo"
            (bi_repo / "models" / "Sales.SemanticModel").mkdir(parents=True)
            (bi_repo / "models" / "Sales.SemanticModel" / "model.tmdl").write_text("model Model\n", encoding="utf-8")
            (bi_repo / "docs").mkdir()
            detected_bi = detect_repo_stack(bi_repo)
            self.assertIn("data-fabric-bi", detected_bi.profiles)
            self.assertIn("docs-reports", detected_bi.profiles)

    def test_init_idempotency_force_dry_run_and_claude_untouched(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _copy_portable_harness(root)
            (root / "src").mkdir()
            (root / "src" / "main.py").write_text("VALUE = 1\n", encoding="utf-8")
            claude_settings = root / ".claude" / "settings.json"
            claude_settings.parent.mkdir()
            claude_settings.write_text('{"sentinel": "keep"}\n', encoding="utf-8")

            # dry-run writes nothing
            dry_rep = scaffold_repository(root, project_name="demo", dry_run=True)
            self.assertFalse((root / "harness.yaml").exists())
            self.assertTrue(dry_rep.dry_run)

            # first init creates files
            rep1 = scaffold_repository(root, project_name="demo", ci_provider="ado")
            self.assertTrue((root / "harness.yaml").is_file())
            self.assertTrue((root / "azure-pipelines-harness.yml").is_file())
            self.assertEqual(claude_settings.read_text(encoding="utf-8"), '{"sentinel": "keep"}\n')
            parsed_yaml = parse_yaml_stdlib((root / "harness.yaml").read_text(encoding="utf-8"))
            self.assertIsInstance(parsed_yaml, dict)
            self.assertTrue(any(f.status == "created" for f in rep1.files))

            # second init preserves manual edits
            (root / "harness.yaml").write_text((root / "harness.yaml").read_text(encoding="utf-8") + "# custom\n", encoding="utf-8")
            rep2 = scaffold_repository(root, project_name="demo", ci_provider="ado")
            statuses2 = {f.path: f.status for f in rep2.files}
            self.assertEqual(statuses2["harness.yaml"], "skipped (exists)")
            self.assertEqual(statuses2["AGENTS.md"], "skipped (exists)")
            self.assertIn("# custom", (root / "harness.yaml").read_text(encoding="utf-8"))

            # --force overwrites
            rep3 = scaffold_repository(root, project_name="demo", ci_provider="ado", force=True)
            statuses3 = {f.path: f.status for f in rep3.files}
            self.assertEqual(statuses3["harness.yaml"], "overwritten")
            self.assertNotIn("# custom", (root / "harness.yaml").read_text(encoding="utf-8"))
            self.assertEqual(claude_settings.read_text(encoding="utf-8"), '{"sentinel": "keep"}\n')

    def test_live_portability_proof_mock_ts_py_repo(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "mock-ts-py-app"
            root.mkdir()
            _copy_portable_harness(root)

            (root / "package.json").write_text('{"name": "mock-web"}\n', encoding="utf-8")
            (root / "tsconfig.json").write_text('{"compilerOptions": {"strict": true}}\n', encoding="utf-8")
            (root / "pyproject.toml").write_text('[project]\nname = "mock-api"\n', encoding="utf-8")

            for rel in (
                "backend/__init__.py",
                "backend/app/__init__.py",
                "backend/app/models/__init__.py",
                "backend/app/services/__init__.py",
                "backend/app/api/__init__.py",
            ):
                p = root / rel
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text('"""Package."""\n', encoding="utf-8")

            (root / "backend/app/api/routes.py").write_text(
                '"""API routes."""\n\n\ndef ping() -> str:\n    return "pong"\n',
                encoding="utf-8",
            )
            (root / "backend/app/models/item.py").write_text(
                '"""Item model."""\n\nfrom backend.app.api.routes import ping\n\nVAL = ping()\n',
                encoding="utf-8",
            )

            for rel in ("web/src/shared/util.ts", "web/src/features/cart.ts"):
                p = root / rel
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text("export const x: number = 1;\n", encoding="utf-8")

            doc_file = root / "docs" / "design" / "001-perf.md"
            doc_file.parent.mkdir(parents=True, exist_ok=True)
            doc_file.write_text(
                "# Perf Design\n\nQuery latency is 120 ms.\n",
                encoding="utf-8",
            )

            init_proc = subprocess.run(
                [sys.executable, "harness/cli.py", "init", "--format", "json"],
                cwd=str(root),
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(init_proc.returncode, 0, msg=init_proc.stderr)
            init_payload = json.loads(init_proc.stdout)
            self.assertIn("python", init_payload["profiles_used"])
            self.assertIn("typescript", init_payload["profiles_used"])
            self.assertIn("docs-reports", init_payload["profiles_used"])

            bad_check = subprocess.run(
                [sys.executable, "harness/cli.py", "check", "--full", "--format", "json"],
                cwd=str(root),
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(bad_check.returncode, 1, msg=bad_check.stdout)
            bad_payload = json.loads(bad_check.stdout)
            rule_ids = {f["rule_id"] for f in bad_payload["findings"] if f["severity"] == "error"}
            self.assertTrue(any(rid.startswith("L1.DEP.") for rid in rule_ids), msg=rule_ids)
            self.assertTrue(any(rid.startswith("DOC-") for rid in rule_ids), msg=rule_ids)

            (root / "backend/app/models/item.py").write_text(
                '"""Item model."""\n\nVAL: int = 1\n',
                encoding="utf-8",
            )
            doc_file.write_text(
                "# Perf Design\n\nQuery latency is 120 ms [n=5].\n",
                encoding="utf-8",
            )

            good_check = subprocess.run(
                [sys.executable, "harness/cli.py", "check", "--full", "--format", "json"],
                cwd=str(root),
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(good_check.returncode, 0, msg=good_check.stdout + "\n" + good_check.stderr)

            audit_proc = subprocess.run(
                [sys.executable, "harness/cli.py", "audit", "--strict", "--format", "json"],
                cwd=str(root),
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(audit_proc.returncode, 0, msg=audit_proc.stdout + "\n" + audit_proc.stderr)
            audit_payload = json.loads(audit_proc.stdout)
            self.assertEqual(audit_payload["metadata"]["manifest_status"], "verified")

    def test_sample_lab_register_dry_run_migration_and_live_untouched(self) -> None:
        live_before_sha = hashlib.sha256(LIVE_REGISTER_FILE.read_bytes()).hexdigest()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _copy_portable_harness(root)
            entries_dir = root / "evidence" / "entries"
            entries_dir.mkdir(parents=True, exist_ok=True)

            samples = [
                _make_entry(
                    "L001",
                    created_at="2026-08-27",
                    status="superseded",
                    superseded_by="L002",
                    value=446,
                    unit="count",
                    n=1,
                    notes="Regression report compare",
                ),
                _make_entry(
                    "L002",
                    created_at="2026-08-28",
                    status="current",
                    value=118,
                    unit="s",
                    n=1,
                    notes="Full refresh equivalence",
                ),
                _make_entry(
                    "L015",
                    created_at="2026-09-09",
                    status="current",
                    value=1.398,
                    unit="CU-s",
                    n=3,
                    notes="Load test PS v1",
                ),
                _make_entry(
                    "L023",
                    created_at="2026-09-17",
                    status="current",
                    value=110385053,
                    unit="bytes",
                    n=1,
                    notes="PS model size post-sync",
                ),
                _make_entry(
                    "L033",
                    created_at="2026-09-25",
                    status="current",
                    value=170416.6,
                    unit="CU-s",
                    n=1,
                    notes="Refresh CU x10",
                ),
                _make_entry(
                    "L044",
                    created_at="2026-10-23",
                    status="current",
                    baseline_ref="L015",
                    value=8.5,
                    unit="CU-s",
                    n=3,
                    notes="COUNTROWS rewrite",
                ),
            ]
            for idx, item in enumerate(samples):
                (entries_dir / f"{item['id']}.json").write_text(json.dumps(item), encoding="utf-8")
                if idx == 0:
                    continue

            report = run_render(
                root,
                None,
                dry_run=True,
                source_glob_override="evidence/entries/*.json",
                template_override="harness/project/templates/lab-results-register.md.tmpl",
                output_override="docs/reports/lab-results-register.md",
            )
            self.assertTrue(report.ok, msg=report.targets[0].errors if report.targets else "no target")
            rendered = report.targets[0].rendered_text
            for expected_token in ("446 count", "118 s", "1.398 CU-s", "110,385,053 bytes", "170,416.6 CU-s", "8.5 CU-s"):
                self.assertIn(expected_token, rendered)
            row_lines = [ln for ln in rendered.splitlines() if ln.startswith("| L")]
            self.assertEqual(len(row_lines), 6)
            for row in row_lines:
                self.assertEqual(len(row.split("|")), 14)

        live_after_sha = hashlib.sha256(LIVE_REGISTER_FILE.read_bytes()).hexdigest()
        self.assertEqual(live_before_sha, live_after_sha)

    def test_performance_init_and_render_125_entries(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _copy_portable_harness(root)
            (root / "src").mkdir()
            (root / "src" / "app.py").write_text("X = 1\n", encoding="utf-8")

            t0 = time.perf_counter()
            scaffold_repository(root, project_name="perf-repo", sync_hooks_enabled=False)
            init_elapsed = time.perf_counter() - t0
            self.assertLess(init_elapsed, 0.5, msg=f"init took {init_elapsed:.3f}s")

            entries_dir = root / "evidence" / "entries"
            entries_dir.mkdir(parents=True, exist_ok=True)
            entries_list: list[dict[str, object]] = []
            for i in range(125):
                eid = f"L{i + 1:03d}"
                entries_list.append(
                    _make_entry(
                        eid,
                        created_at=f"2026-11-{(i % 28) + 1:02d}",
                        baseline_ref="L001" if i > 0 else None,
                        value=100.0 + i,
                    )
                )
            (entries_dir / "batch.json").write_text(json.dumps(entries_list), encoding="utf-8")

            cfg = load_config(root, force_stdlib_yaml=True)
            out_path = root / "docs" / "reports" / "perf.md"
            run_render(
                root,
                cfg,
                source_glob_override="evidence/entries/*.json",
                template_override="harness/project/templates/lab-results-register.md.tmpl",
                output_override="docs/reports/perf.md",
            )
            self.assertTrue(out_path.is_file())

            t1 = time.perf_counter()
            chk_rep = run_render(
                root,
                cfg,
                check_only=True,
                source_glob_override="evidence/entries/*.json",
                template_override="harness/project/templates/lab-results-register.md.tmpl",
                output_override="docs/reports/perf.md",
            )
            render_elapsed = time.perf_counter() - t1
            self.assertTrue(chk_rep.ok)
            self.assertLess(render_elapsed, 0.5, msg=f"render --check took {render_elapsed:.3f}s")

    def test_bare_stdlib_without_pyyaml(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _copy_portable_harness(root)
            (root / "pyproject.toml").write_text('[project]\nname = "stdlib-only"\n', encoding="utf-8")
            (root / "src").mkdir()
            (root / "src" / "main.py").write_text("VALUE = 1\n", encoding="utf-8")
            entries_dir = root / "evidence" / "entries"
            entries_dir.mkdir(parents=True, exist_ok=True)
            (entries_dir / "L001.yaml").write_text(
                "\n".join(
                    [
                        "id: L001",
                        "subject: model:Demo",
                        "domain: swe-perf",
                        "environment: lab",
                        "status: current",
                        "superseded_by: null",
                        "baseline_ref: null",
                        "metric: latency",
                        "value: 12.5",
                        "unit: ms",
                        "n: 3",
                        "spread: null",
                        "limiter: null",
                        "validity_checks: [errors_zero]",
                        "raw_artifacts:",
                        "  - path: evidence/raw/L001.json",
                        f"    sha256: {_SAMPLE_SHA256}",
                        "method: python bench.py",
                        "git_sha: abc1234",
                        "created_at: 2026-11-01",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )

            with patch.dict(sys.modules, {"yaml": None}):
                rep = scaffold_repository(root, project_name="stdlib-only", sync_hooks_enabled=False)
                self.assertIn("python", rep.profiles_used)

                cfg = load_config(root, force_stdlib_yaml=True)
                out_buf = io.StringIO()
                with patch("sys.stdout", out_buf):
                    r_rep = run_render(
                        root,
                        cfg,
                        dry_run=True,
                        source_glob_override="evidence/entries/*.yaml",
                        template_override="harness/project/templates/lab-results-register.md.tmpl",
                        output_override="docs/reports/reg.md",
                    )
                self.assertTrue(r_rep.ok, msg=r_rep.targets[0].errors if r_rep.targets else "no target")
                self.assertIn("12.5 ms", r_rep.targets[0].rendered_text)


def _count_unescaped_gfm_pipes(line: str) -> int:
    count = 0
    bs_run = 0
    for ch in line:
        if ch == "\\":
            bs_run += 1
        elif ch == "|":
            if bs_run % 2 == 0:
                count += 1
            bs_run = 0
        else:
            bs_run = 0
    return count


class TestTicket10HardeningRegressions(unittest.TestCase):
    def test_finding1_path_containment_rejects_traversal_and_outside_paths(self) -> None:
        with tempfile.TemporaryDirectory() as outer:
            outer_root = Path(outer)
            root = outer_root / "repo"
            root.mkdir()
            _copy_portable_harness(root)
            (root / "src").mkdir()
            (root / "src" / "app.py").write_text("X = 1\n", encoding="utf-8")
            scaffold_repository(root, project_name="contain-demo", profiles=("python",), sync_hooks_enabled=False)

            entries_dir = root / "evidence" / "entries"
            entries_dir.mkdir(parents=True, exist_ok=True)
            (entries_dir / "L001.json").write_text(json.dumps(_make_entry("L001")), encoding="utf-8")

            outside_out = outer_root / "escaped.md"
            outside_tmpl = outer_root / "escaped.tmpl"
            outside_tmpl.write_text("{{ entry_count }}\n", encoding="utf-8")
            outside_schema = outer_root / "escaped.schema.json"
            outside_schema.write_text("{}", encoding="utf-8")
            outside_data = outer_root / "outside_entries"
            outside_data.mkdir()
            (outside_data / "L999.json").write_text(json.dumps(_make_entry("L999")), encoding="utf-8")

            cfg = load_config(root, force_stdlib_yaml=True)

            for bad_out in ("../escaped.md", str(outside_out)):
                rep = run_render(
                    root,
                    cfg,
                    source_glob_override="evidence/entries/*.json",
                    output_override=bad_out,
                )
                self.assertFalse(rep.ok)
                self.assertEqual(rep.targets[0].status, "error")
                self.assertFalse(outside_out.exists())

            for bad_tmpl in ("../escaped.tmpl", str(outside_tmpl)):
                rep = run_render(
                    root,
                    cfg,
                    source_glob_override="evidence/entries/*.json",
                    template_override=bad_tmpl,
                    output_override="docs/reports/reg.md",
                )
                self.assertFalse(rep.ok)
                self.assertEqual(rep.targets[0].status, "error")

            for bad_glob in ("../outside_entries/*.json", str(outside_data / "*.json")):
                rep = run_render(
                    root,
                    cfg,
                    source_glob_override=bad_glob,
                    output_override="docs/reports/reg.md",
                )
                self.assertFalse(rep.ok)
                self.assertEqual(rep.targets[0].status, "error")

            with self.assertRaises(SsotRenderError):
                load_evidence_schema(root, schema_path="../escaped.schema.json")
            with self.assertRaises(SsotRenderError):
                load_evidence_schema(root, schema_path=str(outside_schema))

            # CLI never crashes with traceback on traversal or outside paths
            stderr_buf = io.StringIO()
            stdout_buf = io.StringIO()
            with patch("sys.stdout", stdout_buf), patch("sys.stderr", stderr_buf):
                rc = cli.main(
                    [
                        "--repo-root",
                        str(root),
                        "render",
                        "--source-glob",
                        "../outside_entries/*.json",
                        "--output",
                        "../escaped.md",
                    ]
                )
            self.assertNotEqual(rc, 0)
            self.assertNotIn("Traceback", stderr_buf.getvalue())
            self.assertFalse(outside_out.exists())

            # agents_matrix output outside repo_root is rejected cleanly
            bad_agents_yaml = (root / "harness.yaml").read_text(encoding="utf-8").replace(
                "output: AGENTS.md",
                "output: ../OUTSIDE_AGENTS.md",
            )
            (root / "harness.yaml").write_text(bad_agents_yaml, encoding="utf-8")
            bad_cfg = load_config(root, force_stdlib_yaml=True)
            agents_rep = run_render(root, bad_cfg, target="agents")
            self.assertFalse(agents_rep.ok)
            self.assertEqual(agents_rep.targets[0].status, "error")
            self.assertFalse((outer_root / "OUTSIDE_AGENTS.md").exists())
            drift_findings = SsotRenderDriftCheck().run(CheckContext(repo_root=root, config=bad_cfg))
            self.assertEqual(len(drift_findings), 1)
            self.assertEqual(drift_findings[0].severity, "error")

    def test_finding2_trailing_newline_rejected_for_anchored_patterns(self) -> None:
        bad_cases = [
            ("id", _make_entry("L001\n")),
            (
                "sha256",
                _make_entry(
                    "L001",
                    raw_artifacts=[{"path": "evidence/raw/L001.json", "sha256": ("a" * 64) + "\n"}],
                ),
            ),
            ("git_sha", {**_make_entry("L001"), "git_sha": "abc1234\n"}),
            ("baseline_ref", _make_entry("L002", baseline_ref="L001\n")),
            ("superseded_by", _make_entry("L002", status="superseded", superseded_by="L003\n")),
            ("created_at", _make_entry("L001", created_at="2026-11-01\n")),
        ]
        for label, entry in bad_cases:
            errs = validate_evidence_entry(entry)
            self.assertTrue(errs, msg=f"Expected rejection for trailing newline on {label}")

        yaml_literal = "\n".join(
            [
                "id: |",
                "  L001",
                "subject: model:Demo",
                "domain: perf",
                "environment: lab",
                "status: current",
                "superseded_by: null",
                "baseline_ref: null",
                "metric: latency",
                "value: 10.0",
                "unit: ms",
                "n: 3",
                "spread: null",
                "limiter: null",
                "validity_checks: [ok]",
                "raw_artifacts:",
                "  - path: evidence/raw/L001.json",
                f"    sha256: {_SAMPLE_SHA256}",
                "method: python bench.py",
                "git_sha: abc1234",
                "created_at: 2026-11-01",
            ]
        )
        parsed = parse_yaml_stdlib(yaml_literal)
        self.assertIsInstance(parsed, dict)
        assert isinstance(parsed, dict)
        self.assertTrue(validate_evidence_entry(parsed))

    def test_finding3_collection_graph_self_ref_cycles_null_baseline_and_unit(self) -> None:
        self_base = _make_entry("L001", baseline_ref="L001")
        self.assertTrue(
            any("self-referencing baseline_ref" in e for e in validate_entry_collection([("a.yaml", self_base)], DEFAULT_EVIDENCE_SCHEMA))
        )

        self_sup = _make_entry("L001", status="superseded", superseded_by="L001")
        self.assertTrue(
            any("self-referencing superseded_by" in e for e in validate_entry_collection([("a.yaml", self_sup)], DEFAULT_EVIDENCE_SCHEMA))
        )

        sup_cycle_2 = [
            ("a.yaml", _make_entry("L001", status="superseded", superseded_by="L002")),
            ("b.yaml", _make_entry("L002", status="superseded", superseded_by="L001")),
        ]
        self.assertTrue(
            any("cycle in superseded_by" in e for e in validate_entry_collection(sup_cycle_2, DEFAULT_EVIDENCE_SCHEMA))
        )

        base_cycle_3 = [
            ("a.yaml", _make_entry("L001", baseline_ref="L002")),
            ("b.yaml", _make_entry("L002", baseline_ref="L003")),
            ("c.yaml", _make_entry("L003", baseline_ref="L001")),
        ]
        self.assertTrue(
            any("cycle in baseline_ref" in e for e in validate_entry_collection(base_cycle_3, DEFAULT_EVIDENCE_SCHEMA))
        )

        null_base = _make_entry("L001", status="failed", n=0, value=None, raw_artifacts=[], unit="CU-s")
        child = _make_entry("L002", baseline_ref="L001", value=50.0, unit="CU-s")
        null_errs = validate_entry_collection([("a.yaml", null_base), ("b.yaml", child)], DEFAULT_EVIDENCE_SCHEMA)
        self.assertTrue(any("null value" in e for e in null_errs))

        good_base = _make_entry("L001", value=50.0, unit="CU-s")
        null_child_mismatch = _make_entry(
            "L002",
            status="failed",
            n=0,
            value=None,
            raw_artifacts=[],
            baseline_ref="L001",
            unit="ms",
        )
        unit_errs = validate_entry_collection(
            [("a.yaml", good_base), ("b.yaml", null_child_mismatch)],
            DEFAULT_EVIDENCE_SCHEMA,
        )
        self.assertTrue(any("unit mismatch" in e for e in unit_errs))

    def test_finding4_source_glob_does_not_overwrite_disabled_target(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _copy_portable_harness(root)
            (root / "src").mkdir()
            (root / "src" / "app.py").write_text("X = 1\n", encoding="utf-8")
            scaffold_repository(root, project_name="disabled-demo", profiles=("python",), sync_hooks_enabled=False)

            h_yaml = (root / "harness.yaml").read_text(encoding="utf-8").replace(
                "ssot_renders:",
                "ssot_renders:\n    - id: L1.SSOT.REG\n      generator: markdown_table\n"
                '      source_glob: "evidence/entries/*.yaml"\n'
                '      output: "docs/reports/register.md"\n'
                "      enabled: false",
            )
            (root / "harness.yaml").write_text(h_yaml, encoding="utf-8")

            entries_dir = root / "evidence" / "entries"
            entries_dir.mkdir(parents=True, exist_ok=True)
            (entries_dir / "L001.json").write_text(json.dumps(_make_entry("L001")), encoding="utf-8")

            reg_path = root / "docs" / "reports" / "register.md"
            reg_path.parent.mkdir(parents=True, exist_ok=True)
            reg_path.write_text("SENTINEL DO NOT OVERWRITE\n", encoding="utf-8")

            cfg = load_config(root, force_stdlib_yaml=True)
            rep = run_render(root, cfg, source_glob_override="evidence/entries/*.json")
            self.assertTrue(rep.ok)
            self.assertEqual(rep.targets[0].status, "skipped")
            self.assertEqual(reg_path.read_text(encoding="utf-8"), "SENTINEL DO NOT OVERWRITE\n")

            with patch("sys.stdout", io.StringIO()):
                rc = cli.main(
                    ["--repo-root", str(root), "render", "--source-glob", "evidence/entries/*.json"]
                )
            self.assertEqual(rc, 0)
            self.assertEqual(reg_path.read_text(encoding="utf-8"), "SENTINEL DO NOT OVERWRITE\n")

            # dry_run preview still works
            dry_rep = run_render(root, cfg, dry_run=True, source_glob_override="evidence/entries/*.json")
            self.assertEqual(dry_rep.targets[0].status, "dry_run")
            self.assertEqual(reg_path.read_text(encoding="utf-8"), "SENTINEL DO NOT OVERWRITE\n")

            # explicit include_disabled writes as requested
            inc_rep = run_render(
                root,
                cfg,
                include_disabled=True,
                source_glob_override="evidence/entries/*.json",
            )
            self.assertEqual(inc_rep.targets[0].status, "updated")
            self.assertIn("L001", reg_path.read_text(encoding="utf-8"))

    def test_finding5_core_is_repo_agnostic_and_renders_with_builtin_template(self) -> None:
        core_dir = REPO_ROOT / "harness" / "core"
        for py_file in core_dir.rglob("*.py"):
            txt = py_file.read_text(encoding="utf-8")
            self.assertNotIn("lab-results-register", txt, msg=str(py_file))
            self.assertNotIn("DEFAULT_TEMPLATE_REL", txt, msg=str(py_file))
            self.assertNotIn("fabric-model-analyzer", txt, msg=str(py_file))

        rendered = render_markdown_table([_make_entry("L001")], DEFAULT_MARKDOWN_TEMPLATE)
        self.assertIn("# Evidence Register", rendered)
        self.assertIn("| L001 |", rendered)

    def test_finding6_agents_doc_error_handled_and_custom_output_drift_detected(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _copy_portable_harness(root)
            (root / "src").mkdir()
            (root / "src" / "app.py").write_text("X = 1\n", encoding="utf-8")
            scaffold_repository(root, project_name="agents-demo", profiles=("python",), sync_hooks_enabled=False)

            agents_path = root / "AGENTS.md"
            agents_path.write_text("# Broken\n\n<!-- HARNESS:RULES:START -->\n", encoding="utf-8")
            cfg = load_config(root, force_stdlib_yaml=True)

            for dry in (True, False):
                rep = run_render(root, cfg, target="agents", dry_run=dry)
                self.assertFalse(rep.ok)
                self.assertEqual(rep.targets[0].status, "error")

            with patch("sys.stdout", io.StringIO()), patch("sys.stderr", io.StringIO()):
                rc = cli.main(["--repo-root", str(root), "render", "--target", "agents"])
            self.assertEqual(rc, 1)

            # Custom output path in ssot_renders.agents_matrix must be checked for drift
            custom_yaml = (root / "harness.yaml").read_text(encoding="utf-8").replace(
                "output: AGENTS.md",
                "output: CUSTOM_AGENTS.md",
            )
            (root / "harness.yaml").write_text(custom_yaml, encoding="utf-8")
            custom_cfg = load_config(root, force_stdlib_yaml=True)
            rep_custom = run_render(root, custom_cfg, target="agents")
            self.assertTrue(rep_custom.ok)
            self.assertTrue((root / "CUSTOM_AGENTS.md").is_file())

            custom_text = (root / "CUSTOM_AGENTS.md").read_text(encoding="utf-8")
            (root / "CUSTOM_AGENTS.md").write_text(
                custom_text.replace("Architecture & boundaries", "Tampered row"),
                encoding="utf-8",
            )
            findings = SsotRenderDriftCheck().run(CheckContext(repo_root=root, config=custom_cfg))
            self.assertTrue(any(f.path == "CUSTOM_AGENTS.md" and f.rule_id == "L1.SSOT.DRIFT" for f in findings))

    def test_finding7_gfm_escaping_backticks_and_corrupt_schema_error(self) -> None:
        tmpl = TEMPLATE_FILE.read_text(encoding="utf-8")
        tricky_notes = [
            "a | b",
            r"a \| b",
            r"a \\| b",
            r"a \\\| b",
            "line1\nline2 | trailing\\",
        ]
        entries = [
            _make_entry(
                f"L{idx + 1:03d}",
                notes=note,
                raw_artifacts=[
                    {"path": "evidence/raw/`single`.json", "sha256": _SAMPLE_SHA256},
                    {"path": "evidence/raw/``double``.json", "sha256": _SAMPLE_SHA256},
                ],
            )
            for idx, note in enumerate(tricky_notes)
        ]
        rendered = render_markdown_table(entries, tmpl)
        row_lines = [ln for ln in rendered.splitlines() if ln.startswith("| L")]
        self.assertEqual(len(row_lines), len(tricky_notes))
        for row in row_lines:
            self.assertEqual(_count_unescaped_gfm_pipes(row), 13, msg=f"Broken GFM columns: {row}")
        self.assertIn(r"a \\\| b", rendered)
        self.assertIn(r"a \\\\\| b", rendered)
        self.assertIn(r"a \\\\\\\| b", rendered)
        self.assertIn("`` evidence/raw/`single`.json ``", rendered)
        self.assertIn("``` evidence/raw/``double``.json ```", rendered)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _copy_portable_harness(root)
            schema_file = root / "evidence" / "schema" / "evidence-entry.schema.json"
            schema_file.parent.mkdir(parents=True, exist_ok=True)
            schema_file.write_text("{corrupt json", encoding="utf-8")
            with self.assertRaises(SsotRenderError):
                load_evidence_schema(root)

            stderr_buf = io.StringIO()
            with patch("sys.stdout", io.StringIO()), patch("sys.stderr", stderr_buf):
                rc = cli.main(
                    ["--repo-root", str(root), "render", "--source-glob", "evidence/entries/*.json", "--dry-run"]
                )
            self.assertNotEqual(rc, 0)
            self.assertNotIn("Traceback", stderr_buf.getvalue())

    def test_finding8_init_and_strict_audit_across_all_repo_shapes(self) -> None:
        shapes = ("ts-only", "js-only", "py-only", "mixed-ts-py", "empty")
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            for shape in shapes:
                root = base / shape
                root.mkdir()
                _copy_portable_harness(root)

                if shape == "ts-only":
                    (root / "package.json").write_text('{"name": "ts-app"}\n', encoding="utf-8")
                    (root / "tsconfig.json").write_text('{"compilerOptions": {"strict": true}}\n', encoding="utf-8")
                    (root / "src" / "shared").mkdir(parents=True)
                    (root / "src" / "shared" / "util.ts").write_text("export const x = 1;\n", encoding="utf-8")
                elif shape == "js-only":
                    (root / "package.json").write_text('{"name": "js-app"}\n', encoding="utf-8")
                    (root / "src").mkdir()
                    (root / "src" / "index.js").write_text("export const x = 1;\n", encoding="utf-8")
                elif shape == "py-only":
                    (root / "pyproject.toml").write_text('[project]\nname = "py-app"\n', encoding="utf-8")
                    (root / "src").mkdir()
                    (root / "src" / "app.py").write_text("X = 1\n", encoding="utf-8")
                elif shape == "mixed-ts-py":
                    (root / "pyproject.toml").write_text('[project]\nname = "mix"\n', encoding="utf-8")
                    (root / "package.json").write_text('{"name": "mix-web"}\n', encoding="utf-8")
                    (root / "src").mkdir()
                    (root / "src" / "app.py").write_text("X = 1\n", encoding="utf-8")
                    (root / "web" / "src").mkdir(parents=True)
                    (root / "web" / "src" / "main.tsx").write_text("export const App = () => null;\n", encoding="utf-8")

                detected = detect_repo_stack(root)
                if shape in ("ts-only", "js-only", "empty"):
                    self.assertEqual(detected.python_roots, (), msg=shape)
                    self.assertNotIn("python", detected.profiles, msg=shape)

                init_proc = subprocess.run(
                    [sys.executable, "harness/cli.py", "init"],
                    cwd=str(root),
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(init_proc.returncode, 0, msg=f"{shape}: {init_proc.stderr}")

                audit_proc = subprocess.run(
                    [sys.executable, "harness/cli.py", "audit", "--strict"],
                    cwd=str(root),
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(
                    audit_proc.returncode,
                    0,
                    msg=f"{shape} audit failed:\n{audit_proc.stdout}\n{audit_proc.stderr}",
                )

    def test_finding9_yaml_escaping_whitespace_name_and_ci_provider_idempotency(self) -> None:
        tricky_values = [
            "foo\nbar: baz",
            "True",
            "FALSE",
            "Null",
            "YES",
            "NO",
            "On",
            "Off",
            "y",
            "n",
            "~",
            "1e5",
            "2026-12-10",
            "  leading and trailing  ",
            'quote " and \\ slash \t tab',
        ]
        payload = {"items": tricky_values, "project": {"name": "a\nb: c", "description": "True"}}
        dumped = dump_yaml_stdlib(payload)
        parsed = parse_yaml_stdlib(dumped)
        self.assertEqual(parsed, payload)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "ws-fallback-repo"
            root.mkdir()
            _copy_portable_harness(root)

            with patch("sys.stdout", io.StringIO()):
                rc1 = cli.main(
                    [
                        "--repo-root",
                        str(root),
                        "init",
                        "--name",
                        "   ",
                        "--ci-provider",
                        "ado",
                    ]
                )
            self.assertEqual(rc1, 0)
            cfg = load_config(root, force_stdlib_yaml=True)
            self.assertEqual(cfg.project.name, "ws-fallback-repo")
            self.assertEqual(cfg.hooks.ci_provider, "ado")
            self.assertTrue((root / "azure-pipelines-harness.yml").is_file())
            self.assertFalse((root / ".github" / "workflows" / "harness.yml").exists())

            # Re-running init without --force or --ci-provider preserves ado
            with patch("sys.stdout", io.StringIO()):
                rc2 = cli.main(["--repo-root", str(root), "init"])
            self.assertEqual(rc2, 0)
            self.assertFalse((root / ".github" / "workflows" / "harness.yml").exists())

    def test_finding10_copier_excludes_nonportable_files_and_consumes_all_prompts(self) -> None:
        copier_text = (REPO_ROOT / "copier.yml").read_text(encoding="utf-8")
        copier_data = parse_yaml_stdlib(copier_text)
        self.assertIsInstance(copier_data, dict)
        assert isinstance(copier_data, dict)

        excludes = copier_data.get("_exclude")
        self.assertIsInstance(excludes, list)
        assert isinstance(excludes, list)

        try:
            import pathspec
        except ImportError:
            self.skipTest("pathspec not installed; stdlib-only environment")

        spec = pathspec.GitIgnoreSpec.from_lines([str(p) for p in excludes])
        kept: list[str] = []
        for dirpath, dirnames, filenames in os.walk(REPO_ROOT):
            cur = Path(dirpath)
            rel_dir = "" if cur == REPO_ROOT else cur.relative_to(REPO_ROOT).as_posix() + "/"
            kept_dirs = []
            for d in sorted(dirnames):
                if not spec.match_file(rel_dir + d + "/"):
                    kept_dirs.append(d)
            dirnames[:] = kept_dirs
            for f in sorted(filenames):
                f_rel = rel_dir + f
                if not spec.match_file(f_rel):
                    kept.append(f_rel)

        allowed_exact = {
            "evidence/schema/evidence-entry.schema.json",
            "evidence/schema/task-run-record.schema.json",
            "harness/README.md",
            "harness/VERSION",
            "harness/__init__.py",
            "harness/cli.py",
        }
        for rel in kept:
            is_allowed = (
                rel in allowed_exact
                or rel.startswith("harness/core/")
                or rel.startswith("harness/profiles/")
            )
            self.assertTrue(is_allowed, msg=f"Non-portable file leaked by copier.yml _exclude: {rel}")

        self.assertTrue(allowed_exact.issubset(set(kept)))
        for forbidden in (
            "README.md",
            "AGENT_CONTEXT.md",
            "CLAUDE.local.md",
            "GLOSSARY.md",
            "pyproject.toml",
            "copier.yml",
            "harness.yaml",
            "AGENTS.md",
        ):
            self.assertNotIn(forbidden, kept)

        tasks_text = "\n".join(str(t) for t in copier_data.get("_tasks", []))
        reserved_keys = {"_min_copier_version", "_answers_file", "_exclude", "_skip_if_exists", "_tasks", "_message_after_copy"}
        prompt_keys = [k for k in copier_data.keys() if k not in reserved_keys]
        for key in prompt_keys:
            self.assertIn(key, tasks_text, msg=f"Dead copier.yml prompt not consumed in _tasks: {key}")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _copy_portable_harness(root)
            with patch("sys.stdout", io.StringIO()):
                rc = cli.main(
                    [
                        "--repo-root",
                        str(root),
                        "init",
                        "--name",
                        "copier-app",
                        "--description",
                        "Copied app guardrails",
                        "--profiles",
                        "python,docs-reports",
                        "--ci-provider",
                        "github",
                        "--immutable-extra",
                        "config/**,docs/spec/**",
                        "--enable-ssot-ledger",
                    ]
                )
            self.assertEqual(rc, 0)
            cfg = load_config(root, force_stdlib_yaml=True)
            self.assertEqual(cfg.project.name, "copier-app")
            self.assertEqual(cfg.project.description, "Copied app guardrails")
            self.assertIn("config/**", cfg.anti_tamper.immutable_paths)
            self.assertIn("docs/spec/**", cfg.anti_tamper.immutable_paths)
            renders = cfg.layer1_arch.get("ssot_renders", [])
            self.assertTrue(any(r.get("id") == "L1.SSOT.EVIDENCE_REGISTER" for r in renders))

    def test_round2_init_enable_ssot_ledger_passes_check_full_and_preserves_edits(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _copy_portable_harness(root)
            (root / "docs").mkdir()
            (root / "src").mkdir()
            (root / "src" / "app.py").write_text("X = 1\n", encoding="utf-8")

            dry_rep = scaffold_repository(root, enable_ssot_ledger=True, dry_run=True, sync_hooks_enabled=False)
            self.assertTrue(dry_rep.dry_run)
            self.assertFalse((root / "docs" / "reports" / "evidence-register.md").exists())

            init_proc = subprocess.run(
                [sys.executable, "harness/cli.py", "init", "--enable-ssot-ledger"],
                cwd=str(root),
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(init_proc.returncode, 0, msg=init_proc.stdout + "\n" + init_proc.stderr)
            reg_file = root / "docs" / "reports" / "evidence-register.md"
            self.assertTrue(reg_file.is_file())

            chk_proc = subprocess.run(
                [sys.executable, "harness/cli.py", "check", "--full"],
                cwd=str(root),
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(chk_proc.returncode, 0, msg=chk_proc.stdout + "\n" + chk_proc.stderr)

            aud_proc = subprocess.run(
                [sys.executable, "harness/cli.py", "audit", "--strict"],
                cwd=str(root),
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(aud_proc.returncode, 0, msg=aud_proc.stdout + "\n" + aud_proc.stderr)

            # Re-run without --force preserves existing evidence-register.md
            original_text = reg_file.read_text(encoding="utf-8")
            reg_file.write_text(original_text + "<!-- keep me -->\n", encoding="utf-8")
            rep_rerun = scaffold_repository(root, enable_ssot_ledger=True, sync_hooks_enabled=False)
            statuses_rerun = {f.path: f.status for f in rep_rerun.files}
            self.assertEqual(statuses_rerun["docs/reports/evidence-register.md"], "skipped (exists)")
            self.assertIn("<!-- keep me -->", reg_file.read_text(encoding="utf-8"))

            # Re-run with --force overwrites it
            rep_force = scaffold_repository(root, enable_ssot_ledger=True, force=True, sync_hooks_enabled=False)
            statuses_force = {f.path: f.status for f in rep_force.files}
            self.assertEqual(statuses_force["docs/reports/evidence-register.md"], "overwritten")
            self.assertNotIn("<!-- keep me -->", reg_file.read_text(encoding="utf-8"))

    def test_round2_rejects_directory_and_repo_root_targets(self) -> None:
        with tempfile.TemporaryDirectory() as outer:
            outer_root = Path(outer)
            root = outer_root / "repo"
            root.mkdir()
            _copy_portable_harness(root)
            (root / "docs").mkdir()
            (root / "src").mkdir()
            (root / "src" / "app.py").write_text("X = 1\n", encoding="utf-8")
            scaffold_repository(root, project_name="dir-guard", profiles=("python",), sync_hooks_enabled=False)

            entries_dir = root / "evidence" / "entries"
            entries_dir.mkdir(parents=True, exist_ok=True)
            (entries_dir / "L001.json").write_text(json.dumps(_make_entry("L001")), encoding="utf-8")

            cfg = load_config(root, force_stdlib_yaml=True)
            before_outer = sorted(p.name for p in outer_root.iterdir())

            for bad_out in (".", "docs", "docs/"):
                rep = run_render(
                    root,
                    cfg,
                    source_glob_override="evidence/entries/*.json",
                    output_override=bad_out,
                )
                self.assertFalse(rep.ok, msg=f"Expected failure for output={bad_out!r}")
                self.assertEqual(rep.targets[0].status, "error")

                stderr_buf = io.StringIO()
                with patch("sys.stdout", io.StringIO()), patch("sys.stderr", stderr_buf):
                    rc = cli.main(
                        [
                            "--repo-root",
                            str(root),
                            "render",
                            "--source-glob",
                            "evidence/entries/*.json",
                            "--output",
                            bad_out,
                        ]
                    )
                self.assertNotEqual(rc, 0)
                self.assertNotIn("Traceback", stderr_buf.getvalue())

            # Parent-is-a-file OSError on write returns clean error outcome
            oserr_rep = run_render(
                root,
                cfg,
                source_glob_override="evidence/entries/*.json",
                output_override="src/app.py/register.md",
            )
            self.assertFalse(oserr_rep.ok)
            self.assertEqual(oserr_rep.targets[0].status, "error")

            with self.assertRaises(SsotRenderError):
                load_evidence_schema(root, schema_path=".")
            with self.assertRaises(SsotRenderError):
                load_evidence_schema(root, schema_path="docs")

            bad_agents_yaml = (root / "harness.yaml").read_text(encoding="utf-8").replace(
                "output: AGENTS.md",
                "output: docs",
            )
            (root / "harness.yaml").write_text(bad_agents_yaml, encoding="utf-8")
            bad_cfg = load_config(root, force_stdlib_yaml=True)
            agents_rep = run_render(root, bad_cfg, target="agents")
            self.assertFalse(agents_rep.ok)
            self.assertEqual(agents_rep.targets[0].status, "error")
            drift_findings = SsotRenderDriftCheck().run(CheckContext(repo_root=root, config=bad_cfg))
            self.assertEqual(len(drift_findings), 1)
            self.assertEqual(drift_findings[0].severity, "error")

            after_outer = sorted(p.name for p in outer_root.iterdir())
            self.assertEqual(before_outer, after_outer)

    def test_round2_yaml_11_underscore_numbers_and_sexagesimal_quoted(self) -> None:
        try:
            import yaml
        except ImportError:
            self.skipTest("PyYAML not installed; stdlib-only environment")

        underscore_values = [
            "1_000",
            "1_000.5",
            "-2_500",
            "+1_000",
            "0x1_a",
            "0o7_7",
            "0b1_0",
            "12:30",
        ]
        payload = {"items": underscore_values, "project": {"name": "1_000", "alt": "1_000.5"}}
        dumped = dump_yaml_stdlib(payload)
        self.assertEqual(parse_yaml_stdlib(dumped), payload)
        self.assertEqual(yaml.safe_load(dumped), payload)

        for project_name in ("1_000", "1_000.5"):
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                _copy_portable_harness(root)
                (root / "src").mkdir()
                (root / "src" / "app.py").write_text("X = 1\n", encoding="utf-8")

                init_proc = subprocess.run(
                    [sys.executable, "harness/cli.py", "init", "--name", project_name],
                    cwd=str(root),
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(init_proc.returncode, 0, msg=init_proc.stderr)

                yaml_text = (root / "harness.yaml").read_text(encoding="utf-8")
                pyyaml_doc = yaml.safe_load(yaml_text)
                stdlib_doc = parse_yaml_stdlib(yaml_text)
                self.assertIsInstance(pyyaml_doc["project"]["name"], str)
                self.assertEqual(pyyaml_doc["project"]["name"], project_name)
                self.assertIsInstance(stdlib_doc["project"]["name"], str)
                self.assertEqual(stdlib_doc["project"]["name"], project_name)

                cfg = load_config(root, force_stdlib_yaml=False)
                self.assertEqual(cfg.project.name, project_name)

                chk_proc = subprocess.run(
                    [sys.executable, "harness/cli.py", "check", "--fast"],
                    cwd=str(root),
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(chk_proc.returncode, 0, msg=chk_proc.stdout + "\n" + chk_proc.stderr)

                aud_proc = subprocess.run(
                    [sys.executable, "harness/cli.py", "audit", "--strict"],
                    cwd=str(root),
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(aud_proc.returncode, 0, msg=aud_proc.stdout + "\n" + aud_proc.stderr)

    def test_round2_invalid_schema_regex_raises_clean_ssot_render_error(self) -> None:
        bad_schema = {
            "type": "object",
            "properties": {
                "id": {"type": "string", "pattern": "[unclosed"},
            },
        }
        with self.assertRaises(SsotRenderError):
            validate_evidence_entry(_make_entry("L001"), schema=bad_schema)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _copy_portable_harness(root)
            schema_file = root / "evidence" / "schema" / "evidence-entry.schema.json"
            schema_file.parent.mkdir(parents=True, exist_ok=True)
            schema_file.write_text(json.dumps(bad_schema), encoding="utf-8")

            entries_dir = root / "evidence" / "entries"
            entries_dir.mkdir(parents=True, exist_ok=True)
            (entries_dir / "L001.json").write_text(json.dumps(_make_entry("L001")), encoding="utf-8")

            rep = run_render(
                root,
                None,
                source_glob_override="evidence/entries/*.json",
                output_override="docs/reports/reg.md",
            )
            self.assertFalse(rep.ok)
            self.assertEqual(rep.targets[0].status, "error")
            self.assertTrue(any("Invalid schema regex pattern" in e for e in rep.targets[0].errors))

            stderr_buf = io.StringIO()
            with patch("sys.stdout", io.StringIO()), patch("sys.stderr", stderr_buf):
                rc = cli.main(
                    [
                        "--repo-root",
                        str(root),
                        "render",
                        "--source-glob",
                        "evidence/entries/*.json",
                        "--output",
                        "docs/reports/reg.md",
                    ]
                )
            self.assertNotEqual(rc, 0)
            self.assertNotIn("Traceback", stderr_buf.getvalue())


if __name__ == "__main__":
    unittest.main()
