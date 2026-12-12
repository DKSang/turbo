"""Unit tests for Layer 2 doc_evidence builtin checks (Ticket 02)."""

from __future__ import annotations

import hashlib
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from harness.core.config import load_config
from harness.core.layer2_static.builtins.doc_evidence import CHECKS, DocEvidenceCheck
from harness.core.runner import discover_checks, run_checks
from harness.core.schema import CheckPlugin

REPO_ROOT = Path(__file__).resolve().parents[3]  # engine root (this repo)
TARGET_REPO = REPO_ROOT / "tests" / "fixtures" / "target_repo"  # stand-in target repo owning harness.yaml


def _write(root: Path, rel: str, content: str) -> Path:
    target = root / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8", newline="\n")
    return target


def _git(cwd: Path, *args: str) -> None:
    subprocess.run(
        ["git", *args],
        cwd=str(cwd),
        capture_output=True,
        check=True,
    )


def _init_git_repo(root: Path) -> None:
    _git(root, "init")
    _git(root, "config", "user.email", "test@example.com")
    _git(root, "config", "user.name", "Test User")


def _base_harness_yaml(extra_doc_evidence: str = "") -> str:
    return (
        "schema_version: 1\n"
        "project:\n"
        "  name: demo-docs\n"
        "layer2_static:\n"
        "  doc_evidence:\n"
        '    paths: ["docs/reports/**/*.md", "docs/design/**/*.md", "docs/adrs/**/*.md"]\n'
        '    register_paths: ["docs/reports/register.md"]\n'
        '    evidence_entries_glob: "evidence/entries/*.yaml"\n'
        "    canonical_model_names:\n"
        '      register_path: "docs/reports/register.md"\n'
        '      allowed_models: ["PS設定データ", "商圏客数データ（タイプ）", "稼働玉利データ"]\n'
        '      forbid_abbreviations_in_model_col: ["PS", "商圏", "稼働"]\n'
        "    append_only_tables:\n"
        '      - path: "docs/reports/register.md"\n'
        '        immutable_columns: ["ID", "Ngày", "Model", "Versions", "Số chính"]\n'
        '        supersede_token: "superseded →"\n'
        "    lab_vs_customer_guard:\n"
        '      lab_paths: ["docs/reports/**/*.md"]\n'
        "      forbid_lab_savings_claim_without_estimate_tag: true\n"
        + extra_doc_evidence
    )


def _sample_register(*rows: str) -> str:
    header = (
        "# Register\n\n"
        "## Lab Results\n\n"
        "| ID | Ngày | Model | Versions | Loại test | Data state | Method/tool | Số chính | Kết luận | Nguồn | Trạng thái |\n"
        "|---|---|---|---|---|---|---|---|---|---|---|\n"
    )
    return header + "\n".join(rows) + "\n"


class TestDocEvidenceDiscoveryAndProfiles(unittest.TestCase):
    def test_plugin_protocol_auto_discovery_and_stdlib_only(self) -> None:
        self.assertTrue(len(CHECKS) >= 1)
        for plugin in CHECKS:
            self.assertIsInstance(plugin, CheckPlugin)
            self.assertEqual(plugin.layer, "L2_STATIC")
            self.assertEqual(plugin.scope, "docs")
            self.assertTrue(plugin.fast)

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            (root / "harness/profiles").mkdir(parents=True)
            shutil.copy2(REPO_ROOT / "harness/profiles/base.yaml", root / "harness/profiles/base.yaml")
            shutil.copy2(
                REPO_ROOT / "harness/profiles/docs-reports.yaml",
                root / "harness/profiles/docs-reports.yaml",
            )
            _write(
                root,
                "harness.yaml",
                (
                    "schema_version: 1\n"
                    "project:\n"
                    "  name: portable-doc-repo\n"
                    "extends:\n"
                    "  - harness/profiles/base.yaml\n"
                    "  - harness/profiles/docs-reports.yaml\n"
                ),
            )
            _write(
                root,
                "docs/clean.md",
                "---\ndoc_class: rfc\nstatus: proposed\n---\n\n# Plan\n\nLatency target is 40 -> 10 (-75%) [ESTIMATE].\n",
            )

            with patch.dict(sys.modules, {"yaml": None}):
                cfg = load_config(root)
                discovered = discover_checks(
                    root,
                    cfg,
                    packages=("harness.core.layer2_static.builtins",),
                    project_rules_dir=root / "no_rules",
                )
                ids = [p.id for p in discovered]
                self.assertIn("l2.doc_evidence", ids)
                res = run_checks(
                    root,
                    cfg,
                    mode="full",
                    scope="docs",
                    tier=2,
                    plugins=[DocEvidenceCheck()],
                )
                self.assertTrue(res.passed, [f.to_dict() for f in res.findings])


class TestRegisterSchemaRules(unittest.TestCase):
    def test_doc_reg_001_broken_columns_control_char_and_valid_escaped_pipes(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            _write(root, "harness.yaml", _base_harness_yaml())
            clean_row = (
                "| L001 | 2026-11-18 | PS設定データ | v2 vs v2-r2 | equiv | lab | script "
                "| 100 ms | PASS | evidence/raw/l001.json | current |"
            )
            extra_col_row = (
                "| L084 | 2026-11-18 | PS設定データ | v2 | reg | lab | tool "
                "| 42 diff | note 1 | extra col | evidence/raw/l084.json | current |"
            )
            unescaped_pipe_row = (
                "| L085 | 2026-11-18 | PS設定データ | v2 | reg | lab | tool "
                "| A|B vs B|A | PASS | evidence/raw/l085.json | current |"
            )
            ctrl_break_row_1 = (
                "| L089 | 2026-11-19 | 稼働玉利データ | v2-r2 | struct | lab | tool "
                "| 0 err | worktree F:\x0cma-wt | evidence/raw/l089.json | current |"
            )
            ctrl_break_row_2 = (
                "| L090 | 2026-11-20 | 稼働玉利データ | v2-r2 | equiv | lab | tool "
                "| PASS | ok | evidence/raw/l090.json | current (worktree F:\x0cma-wt) |"
            )
            escaped_pipe_row = (
                r"| L095 | 2026-11-20 | PS設定データ | v2-r2 | equiv | lab | tool "
                r"| (\|Δ\| <= 5e-5) | PASS | evidence/raw/l095.json | current |"
            )
            _write(
                root,
                "docs/reports/register.md",
                _sample_register(
                    clean_row,
                    extra_col_row,
                    unescaped_pipe_row,
                    ctrl_break_row_1,
                    ctrl_break_row_2,
                    escaped_pipe_row,
                ),
            )
            cfg = load_config(root)
            res = run_checks(root, cfg, mode="full", scope="docs", tier=2, plugins=[DocEvidenceCheck()])
            reg001 = [f for f in res.findings if f.rule_id == "DOC-REG-001"]
            msgs = "\n".join(f.message for f in reg001)
            self.assertEqual(len(reg001), 4, msgs)
            for expected_id in ("L084", "L085", "L089", "L090"):
                self.assertIn(expected_id, msgs)
            self.assertNotIn("L001", msgs)
            self.assertNotIn("L095", msgs)

    def test_doc_reg_002_status_enum_negative_and_positive(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            _write(root, "harness.yaml", _base_harness_yaml())
            rows = [
                "| L001 | 2026-11-18 | PS設定データ | v2 | equiv | lab | t | 10 ms | ok | raw/a.json | current |",
                "| L002 | 2026-11-18 | PS設定データ | v2 | equiv | lab | t | 10 ms | ok | raw/b.json | superseded → L001 |",
                "| L003 | 2026-11-18 | PS設定データ | v2 | equiv | lab | t | 10 ms | ok | raw/c.json | doubtful (n=1) |",
                "| L004 | 2026-11-18 | PS設定データ | v2 | equiv | lab | t | 10 ms | ok | raw/d.json | chưa rõ |",
                "| L097 | 2026-11-23 | PS設定データ | v2 | equiv | lab | t | 10 ms | ok | raw/e.json | hiện hành |",
                "| L107 | 2026-11-24 | 稼働玉利データ | v2 | cu | lab | t | 10 CU-s | ok | raw/f.json | S1: superseded → L117; S2 current |",
            ]
            _write(root, "docs/reports/register.md", _sample_register(*rows))
            cfg = load_config(root)
            res = run_checks(root, cfg, mode="full", scope="docs", tier=2, plugins=[DocEvidenceCheck()])
            reg002 = [f for f in res.findings if f.rule_id == "DOC-REG-002"]
            self.assertEqual(len(reg002), 2, [f.message for f in reg002])
            joined = "\n".join(f.message for f in reg002)
            self.assertIn("L097", joined)
            self.assertIn("L107", joined)

    def test_doc_reg_003_canonical_model_names_negative_and_positive(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            _write(root, "harness.yaml", _base_harness_yaml())
            rows = [
                "| L001 | 2026-11-18 | PS設定データ | v2 | equiv | lab | t | 10 ms | ok | raw/a.json | current |",
                "| L002 | 2026-11-18 | 商圏客数データ（タイプ） | v2 | equiv | lab | t | 10 ms | ok | raw/b.json | current |",
                "| L003 | 2026-11-18 | 稼働玉利データ | v2 | equiv | lab | t | 10 ms | ok | raw/c.json | current |",
                "| L007 | 2026-11-18 | cả 3 model | v2 | equiv | lab | t | 10 ms | ok | raw/d.json | current |",
                "| L070 | 2026-11-18 | 稼働玉利データ (稼働 v2) | v2 | equiv | lab | t | 10 ms | ok | raw/e.json | current |",
                "| L084 | 2026-11-18 | PS設定データ / 商圏客数データ | v2 | equiv | lab | t | 10 ms | ok | raw/f.json | current |",
                "| L085 | 2026-11-18 | PS | v2 | equiv | lab | t | 10 ms | ok | raw/g.json | current |",
            ]
            _write(root, "docs/reports/register.md", _sample_register(*rows))
            cfg = load_config(root)
            res = run_checks(root, cfg, mode="full", scope="docs", tier=2, plugins=[DocEvidenceCheck()])
            reg003 = [f for f in res.findings if f.rule_id == "DOC-REG-003"]
            self.assertEqual(len(reg003), 4, [f.message for f in reg003])
            joined = "\n".join(f.message for f in reg003)
            for rid in ("L007", "L070", "L084", "L085"):
                self.assertIn(rid, joined)
            for clean_id in ("L001", "L002", "L003"):
                self.assertNotIn(clean_id, joined)

    def test_doc_reg_004_append_only_git_diff_mutation_vs_valid_supersede(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            _init_git_repo(root)
            _write(root, "harness.yaml", _base_harness_yaml())
            row1 = "| L001 | 2026-11-18 | PS設定データ | v0 vs v1 | cu | lab | t | 40.0 CU-s | baseline | raw/l001.json | current |"
            _write(root, "docs/reports/register.md", _sample_register(row1))
            _git(root, "add", ".")
            _git(root, "commit", "-m", "initial register")

            # Valid append + status-only supersede passes
            row1_sup = "| L001 | 2026-11-18 | PS設定データ | v0 vs v1 | cu | lab | t | 40.0 CU-s | baseline | raw/l001.json | superseded → L002 |"
            row2_new = "| L002 | 2026-11-19 | PS設定データ | v0 vs v2 | cu | lab | t | 30.0 CU-s | rerun | raw/l002.json | current |"
            _write(root, "docs/reports/register.md", _sample_register(row1_sup, row2_new))
            cfg = load_config(root)
            res_ok = run_checks(root, cfg, mode="full", scope="docs", tier=2, plugins=[DocEvidenceCheck()])
            self.assertEqual([f for f in res_ok.findings if f.rule_id == "DOC-REG-004"], [])

            # Mutating immutable numeric cell Số chính in place fails DOC-REG-004
            row1_mut = "| L001 | 2026-11-18 | PS設定データ | v0 vs v1 | cu | lab | t | 12.0 CU-s | baseline | raw/l001.json | current |"
            _write(root, "docs/reports/register.md", _sample_register(row1_mut))
            res_bad = run_checks(root, cfg, mode="full", scope="docs", tier=2, plugins=[DocEvidenceCheck()])
            reg004 = [f for f in res_bad.findings if f.rule_id == "DOC-REG-004"]
            self.assertEqual(len(reg004), 1, [f.message for f in reg004])
            self.assertIn("L001", reg004[0].message)
            self.assertIn("Số chính", reg004[0].message)

    def test_sharded_yaml_entries_validation_and_provenance(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            _write(root, "harness.yaml", _base_harness_yaml())
            raw_bytes = b'{"p50": 33.0}\n'
            raw_file = root / "evidence/raw/E-002.json"
            raw_file.parent.mkdir(parents=True, exist_ok=True)
            raw_file.write_bytes(raw_bytes)
            good_sha = hashlib.sha256(raw_bytes).hexdigest()

            _write(
                root,
                "evidence/entries/E-002.yaml",
                (
                    "id: E-002\n"
                    "subject: cli:export\n"
                    "environment: lab\n"
                    "status: current\n"
                    "superseded_by: null\n"
                    "metric: p50_latency\n"
                    "value: 33.0\n"
                    "unit: ms\n"
                    "n: 5\n"
                    "raw_artifacts:\n"
                    '  - path: "evidence/raw/E-002.json"\n'
                    f'    sha256: "{good_sha}"\n'
                ),
            )
            _write(
                root,
                "evidence/entries/E-003.yaml",
                (
                    "id: E-003\n"
                    "status: current\n"
                    "metric: p50_latency\n"
                    "value: 20.0\n"
                    "unit: ms\n"
                    "raw_artifacts:\n"
                    '  - path: "evidence/raw/missing.json"\n'
                ),
            )
            _write(
                root,
                "docs/design/summary.md",
                "# Summary\n\nExport latency is 33.0 ms [E-002].\nMissing entry is 10.0 ms [E-999].\n",
            )

            with patch.dict(sys.modules, {"yaml": None}):
                cfg = load_config(root)
                res = run_checks(root, cfg, mode="full", scope="docs", tier=2, plugins=[DocEvidenceCheck()])
            by_rule = [(f.rule_id, f.path, f.message) for f in res.findings]
            self.assertTrue(any(r == "DOC-EV-003" and "E-003" in m for r, _p, m in by_rule), by_rule)
            self.assertTrue(any(r == "DOC-EV-001" and "E-999" in m for r, _p, m in by_rule), by_rule)
            self.assertFalse(any("E-002" in m for _r, _p, m in by_rule), by_rule)


class TestEvidenceProvenanceBareNumbersMathAndDocClass(unittest.TestCase):
    def test_doc_ev_001_002_003_unknown_superseded_and_missing_raw(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            _write(root, "harness.yaml", _base_harness_yaml())
            rows = [
                "| L045 | 2026-10-23 | 稼働玉利データ | v1 | equiv | lab | t | 4.3 CU-s | ok | raw/l045.json | current |",
                "| L062 | 2026-11-13 | PS設定データ | v2-r2 | cu | lab | t | 75,600 CU-s | fail | raw/l062.json | superseded → L066 |",
                "| L029 | 2026-11-01 | 商圏客数データ（タイプ） | v2 | cu | lab | t | +19.0% | suspect | raw/l029.json | doubtful |",
                "| L125 | 2026-12-08 | PS設定データ | v4 | cu | lab | t | 18.75 CU-s | ok | docs/design/spec.md *(chưa kèm file raw)* | current |",
            ]
            _write(root, "docs/reports/register.md", _sample_register(*rows))
            _write(
                root,
                "docs/design/spec.md",
                (
                    "# Design\n\n"
                    "Valid current run L045 showed 4.3 CU-s.\n"
                    "Unregistered run `L128` showed 526.8 CU-s.\n"
                    "Stale run L062 used 75,600 CU-s.\n"
                    "Decimal run L029 added +19.0%.\n"
                    "Caveated run L062 (đã superseded, không dùng) is excluded.\n"
                    "Caveated run L029 [DOUBTFUL] is excluded.\n"
                    "Run L125 measured 18.75 CU-s.\n\n"
                    "```text\n"
                    "L999 inside code fence must be ignored.\n"
                    "```\n\n"
                    "## Historical\n\n"
                    "Old run L062 and L029 are documented here for archive.\n"
                ),
            )
            cfg = load_config(root)
            res = run_checks(root, cfg, mode="full", scope="docs", tier=2, plugins=[DocEvidenceCheck()])
            spec_findings = [f for f in res.findings if f.path == "docs/design/spec.md"]
            rules_lines = [(f.rule_id, f.line) for f in spec_findings]
            self.assertIn(("DOC-EV-001", 4), rules_lines)
            self.assertIn(("DOC-EV-002", 5), rules_lines)
            self.assertIn(("DOC-EV-002", 6), rules_lines)
            self.assertNotIn(("DOC-EV-002", 7), rules_lines)
            self.assertNotIn(("DOC-EV-002", 8), rules_lines)
            self.assertIn(("DOC-EV-003", 9), rules_lines)
            # Historical section lines 16+ and code fence L999 must not fail
            self.assertFalse(any(ln is not None and ln >= 11 for _r, ln in rules_lines), spec_findings)

    def test_doc_num_001_bare_metrics_and_false_positive_exclusions(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            _write(root, "harness.yaml", _base_harness_yaml())
            rows = [
                "| L001 | 2026-11-18 | PS設定データ | v2 | cu | lab | t | 18.75 CU-s | ok | raw/l001.json | current |",
            ]
            _write(root, "docs/reports/register.md", _sample_register(*rows))
            _write(
                root,
                "docs/design/metrics.md",
                (
                    "# 50% Heading Ignored\n\n"
                    "Bare claim reduces latency by 45% and uses 253 ms.\n"
                    "Grounded by ID: latency is 18.75 CU-s (L001).\n"
                    "Grounded by tag: projected savings 30% [ESTIMATE].\n"
                    "Grounded by hypothesis: cache cuts 200 ms [HYPOTHESIS].\n"
                    "Grounded by sample tag: latency 120 ms [n=5].\n"
                    "Grounded by raw path: verify/runs/run1/out.json measured 15 MB.\n"
                    "Dates 2026-12-09, versions v1-r2, IDs #7842, thresholds <= 1.15×, parity khớp 100% pass.\n"
                    'Quoted bucket "12%-" and formula example 64 × 30 = 1,920 CU(s) pass.\n\n'
                    "| Metric (52.8 MB header ignored) | Value |\n"
                    "|---|---|\n"
                    "| Bare row | 42.5 CU-s |\n"
                    "| Grounded row | 18.75 CU-s (L001) |\n\n"
                    "```python\n"
                    "latency_ms = '999 ms'\n"
                    "```\n"
                ),
            )
            cfg = load_config(root)
            res = run_checks(root, cfg, mode="full", scope="docs", tier=2, plugins=[DocEvidenceCheck()])
            num_findings = [
                f for f in res.findings if f.path == "docs/design/metrics.md" and f.rule_id == "DOC-NUM-001"
            ]
            self.assertEqual([f.line for f in num_findings], [3, 14], [(f.line, f.message) for f in num_findings])

    def test_doc_math_001_002_003_arithmetic_units_and_lab_extrapolation(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            _write(root, "harness.yaml", _base_harness_yaml())
            rows = [
                "| L001 | 2026-11-18 | PS設定データ | v2 | cu | lab | t | 10 CU-s | ok | raw/l001.json | current |",
            ]
            _write(root, "docs/reports/register.md", _sample_register(*rows))
            _write(
                root,
                "docs/reports/bench.md",
                (
                    "# Benchmark\n\n"
                    "Bad delta: 40 -> 10 (-400%) (L001).\n"
                    "Good delta: 40 -> 10 (-75%) (L001).\n"
                    "Good decimal delta: 34.99 → 18.75 CU-s (-46.4%) (L001).\n"
                    "Bad tight decimal delta: 100.0 -> 50.0 (-49.5%) (L001).\n"
                    "Bad mixed CU units: 53.8 CU-s -> 53,040 CU-ms (L001).\n"
                    "Good same CU units: 53.8 CU-s -> 41.2 CU-s (L001).\n"
                    "Good unit conversion note: 1 CU-s = 1,000 CU-ms [CONST].\n"
                    "Bad extrapolation: Lab run L001 will save 40% in production on customer tenant.\n"
                    "Good tagged extrapolation: Lab run L001 will save 40% in production [ESTIMATE].\n"
                    "Good warning banner: Lab measurements never prove savings in production [CONST].\n"
                ),
            )
            cfg = load_config(root)
            res = run_checks(root, cfg, mode="full", scope="docs", tier=2, plugins=[DocEvidenceCheck()])
            bench_findings = [f for f in res.findings if f.path == "docs/reports/bench.md"]
            got = [(f.rule_id, f.line) for f in bench_findings]
            self.assertIn(("DOC-MATH-001", 3), got)
            self.assertNotIn(("DOC-MATH-001", 4), got)
            self.assertNotIn(("DOC-MATH-001", 5), got)
            self.assertIn(("DOC-MATH-001", 6), got)
            self.assertIn(("DOC-MATH-002", 7), got)
            self.assertNotIn(("DOC-MATH-002", 8), got)
            self.assertNotIn(("DOC-MATH-002", 9), got)
            self.assertIn(("DOC-MATH-003", 10), got)
            self.assertNotIn(("DOC-MATH-003", 11), got)
            self.assertNotIn(("DOC-MATH-003", 12), got)

    def test_doc_state_003_rfc_code_fences_and_accepted_adr_immutability(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            _init_git_repo(root)
            _write(root, "harness.yaml", _base_harness_yaml())

            _write(
                root,
                "docs/design/rfc-bad.md",
                (
                    "---\n"
                    "doc_class: rfc\n"
                    "status: proposed\n"
                    "---\n\n"
                    "# Proposal\n\n"
                    "```sql\nSELECT 1;\n```\n\n"
                    "```dax\nM = SUM(T[X])\n```\n\n"
                    "```python\nprint('hi')\n```\n\n"
                    "```sql-sketch\nSELECT 1;\n```\n\n"
                    "```pseudocode\nreturn ok\n```\n"
                ),
            )
            adr_initial = (
                "---\n"
                "doc_class: adr\n"
                "status: accepted\n"
                "id: ADR-001\n"
                "superseded_by: null\n"
                "---\n\n"
                "# Decision\n\n"
                "Use pure stdlib YAML parser.\n"
            )
            _write(root, "docs/adrs/001-stdlib-yaml.md", adr_initial)
            _git(root, "add", ".")
            _git(root, "commit", "-m", "commit rfc and accepted adr")

            # Frontmatter-only supersede on accepted ADR is ALLOWED
            adr_superseded = (
                "---\n"
                "doc_class: adr\n"
                "status: superseded\n"
                "id: ADR-001\n"
                "superseded_by: ADR-002\n"
                "---\n\n"
                "# Decision\n\n"
                "Use pure stdlib YAML parser.\n"
            )
            _write(root, "docs/adrs/001-stdlib-yaml.md", adr_superseded)
            cfg = load_config(root)
            res = run_checks(root, cfg, mode="full", scope="docs", tier=2, plugins=[DocEvidenceCheck()])
            rfc_hits = [f for f in res.findings if f.path == "docs/design/rfc-bad.md" and f.rule_id == "DOC-STATE-003"]
            self.assertEqual([f.line for f in rfc_hits], [8, 12, 16], [(f.line, f.message) for f in rfc_hits])
            adr_hits_ok = [f for f in res.findings if f.path == "docs/adrs/001-stdlib-yaml.md"]
            self.assertEqual(adr_hits_ok, [])

            # Editing body prose of accepted ADR MUST fail DOC-STATE-003
            adr_edited_body = adr_initial.replace("pure stdlib YAML parser", "rewritten history")
            _write(root, "docs/adrs/001-stdlib-yaml.md", adr_edited_body)
            res2 = run_checks(root, cfg, mode="full", scope="docs", tier=2, plugins=[DocEvidenceCheck()])
            adr_hits_bad = [
                f for f in res2.findings if f.path == "docs/adrs/001-stdlib-yaml.md" and f.rule_id == "DOC-STATE-003"
            ]
            self.assertEqual(len(adr_hits_bad), 1, [f.message for f in adr_hits_bad])

    def test_sentence_ending_ids_detected_while_filenames_excluded(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            _write(root, "harness.yaml", _base_harness_yaml())
            rows = [
                "| L001 | 2026-11-18 | PS設定データ | v2 | cu | lab | t | 10 CU-s | ok | raw/a.json | current |",
                "| L062 | 2026-11-18 | PS設定データ | v2 | cu | lab | t | 75,600 CU-s | fail | raw/b.json | superseded → L001 |",
                "| L125 | 2026-11-18 | PS設定データ | v2 | cu | lab | t | 18 CU-s | ok | spec (chưa kèm file raw) | current |",
            ]
            _write(root, "docs/reports/register.md", _sample_register(*rows))
            _write(
                root,
                "docs/design/enddot.md",
                (
                    "# Sentence-ending IDs\n\n"
                    "Valid ID at sentence end: latency is 10 CU-s in L001.\n"
                    "Unregistered ID at sentence end: see L128.\n"
                    "Superseded ID at sentence end: confirmed by L062.\n"
                    "Missing-raw ID at sentence end: verified in L125.\n"
                    "Filename stays excluded: check artifact L999.json for details.\n"
                ),
            )
            cfg = load_config(root)
            res = run_checks(root, cfg, mode="full", scope="docs", tier=2, plugins=[DocEvidenceCheck()])
            hits = [(f.rule_id, f.line) for f in res.findings if f.path == "docs/design/enddot.md"]
            self.assertEqual(
                hits,
                [("DOC-EV-001", 4), ("DOC-EV-002", 5), ("DOC-EV-003", 6)],
                [(f.rule_id, f.line, f.message) for f in res.findings if f.path == "docs/design/enddot.md"],
            )

    def test_inline_triple_backticks_do_not_open_code_fence(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            _write(root, "harness.yaml", _base_harness_yaml())
            rows = [
                "| L001 | 2026-11-18 | PS設定データ | v2 | cu | lab | t | 10 CU-s | ok | raw/a.json | current |",
            ]
            _write(root, "docs/reports/register.md", _sample_register(*rows))
            _write(
                root,
                "docs/design/fence.md",
                (
                    "# Fence\n\n"
                    "```inline``` starts the line.\n"
                    "Unregistered L999 measured 999 ms with 40 -> 10 (-400%).\n"
                    "~~~text\n"
                    "L888 inside tilde fence is ignored.\n"
                    "~~~\n"
                ),
            )
            cfg = load_config(root)
            res = run_checks(root, cfg, mode="full", scope="docs", tier=2, plugins=[DocEvidenceCheck()])
            hits = [(f.rule_id, f.line) for f in res.findings if f.path == "docs/design/fence.md"]
            self.assertIn(("DOC-EV-001", 4), hits)
            self.assertIn(("DOC-MATH-001", 4), hits)
            self.assertFalse(any(ln is not None and ln >= 5 for _r, ln in hits), hits)

    def test_doc_state_003_accepted_adr_immutability_hardening(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            _init_git_repo(root)
            _write(root, "harness.yaml", _base_harness_yaml())
            adr = (
                "---\n"
                "doc_class: adr\n"
                "status: accepted\n"
                "id: ADR-001\n"
                "superseded_by: null\n"
                "---\n\n"
                "# ADR\n\n"
                "Original decision.\n"
            )
            _write(root, "docs/adrs/001.md", adr)
            _write(root, "docs/adrs/002-clean.md", adr.replace("ADR-001", "ADR-002"))
            _git(root, "add", ".")
            _git(root, "commit", "-m", "init adrs")
            cfg = load_config(root)

            # Unmodified repo must NOT invoke _git_show_head
            with patch("harness.core.layer2_static.builtins.doc_evidence._git_show_head") as mock_show:
                res_clean = run_checks(root, cfg, mode="full", scope="docs", tier=2, plugins=[DocEvidenceCheck()])
                self.assertEqual(res_clean.findings, ())
                mock_show.assert_not_called()

            # 1) Changing doc_class + body fails
            _write(
                root,
                "docs/adrs/001.md",
                adr.replace("doc_class: adr", "doc_class: note").replace("Original", "Rewritten"),
            )
            res1 = run_checks(root, cfg, mode="full", scope="docs", tier=2, plugins=[DocEvidenceCheck()])
            self.assertTrue(
                any(f.rule_id == "DOC-STATE-003" and f.path == "docs/adrs/001.md" for f in res1.findings),
                res1.findings,
            )

            # 2) Stripping frontmatter fails
            _write(root, "docs/adrs/001.md", "# ADR\n\nRewritten without frontmatter.\n")
            res2 = run_checks(root, cfg, mode="full", scope="docs", tier=2, plugins=[DocEvidenceCheck()])
            self.assertTrue(
                any(f.rule_id == "DOC-STATE-003" and f.path == "docs/adrs/001.md" for f in res2.findings),
                res2.findings,
            )

            # 3) Downgrading status to draft fails
            _write(root, "docs/adrs/001.md", adr.replace("status: accepted", "status: draft"))
            res3 = run_checks(root, cfg, mode="full", scope="docs", tier=2, plugins=[DocEvidenceCheck()])
            self.assertTrue(
                any(f.rule_id == "DOC-STATE-003" and f.path == "docs/adrs/001.md" for f in res3.findings),
                res3.findings,
            )

            # 4) Superseding without superseded_by fails
            _write(root, "docs/adrs/001.md", adr.replace("status: accepted", "status: superseded"))
            res4 = run_checks(root, cfg, mode="full", scope="docs", tier=2, plugins=[DocEvidenceCheck()])
            self.assertTrue(
                any(f.rule_id == "DOC-STATE-003" and f.path == "docs/adrs/001.md" for f in res4.findings),
                res4.findings,
            )

            # 5) Changing unrelated frontmatter key while superseding fails
            _write(
                root,
                "docs/adrs/001.md",
                adr.replace("status: accepted", "status: superseded")
                .replace("superseded_by: null", "superseded_by: ADR-003")
                .replace("id: ADR-001", "id: ADR-999"),
            )
            res5 = run_checks(root, cfg, mode="full", scope="docs", tier=2, plugins=[DocEvidenceCheck()])
            self.assertTrue(
                any(f.rule_id == "DOC-STATE-003" and f.path == "docs/adrs/001.md" for f in res5.findings),
                res5.findings,
            )

            # 6) Valid supersede with non-empty superseded_by and intact body passes
            _write(
                root,
                "docs/adrs/001.md",
                adr.replace("status: accepted", "status: superseded").replace(
                    "superseded_by: null", "superseded_by: ADR-003"
                ),
            )
            res6 = run_checks(root, cfg, mode="full", scope="docs", tier=2, plugins=[DocEvidenceCheck()])
            self.assertEqual([f for f in res6.findings if f.path == "docs/adrs/001.md"], [])

    def test_doc_ev_002_tight_caveat_scoping_and_compound_statuses(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            _write(root, "harness.yaml", _base_harness_yaml())
            rows = [
                "| L001 | 2026-11-18 | PS設定データ | v2 | cu | lab | t | 10 CU-s | ok | raw/a.json | current |",
                "| L062 | 2026-11-18 | PS設定データ | v2 | cu | lab | t | 75,600 CU-s | fail | raw/b.json | superseded → L001 |",
                "| L029 | 2026-11-18 | PS設定データ | v2 | cu | lab | t | +19% | suspect | raw/c.json | doubtful |",
                "| L077 | 2026-11-18 | 稼働玉利データ | v2 | cu | lab | t | 20 CU-s | mix | raw/e.json | current — lab only, doubtful (n=1) |",
                "| L107 | 2026-11-24 | 稼働玉利データ | v2 | cu | lab | t | 10 CU-s | ok | raw/f.json | S1: superseded → L001; S2 current |",
            ]
            _write(root, "docs/reports/register.md", _sample_register(*rows))
            _write(
                root,
                "docs/design/ev2.md",
                (
                    "# Report\n\n"
                    "Không dùng TREATAS, L062 đo được 75,600 CU-s trên lab.\n"
                    "Bước này bỏ qua cache nên L062 đo 75,600 CU-s.\n"
                    "L062 superseded, therefore we rely on L029 (+19%).\n"
                    "L077 confirmed 20 CU-s.\n"
                    "L107 confirmed 10 CU-s.\n"
                    "Valid caveat 1: L062 (superseded → L001).\n"
                    "Valid caveat 2: không dùng L062 đã superseded.\n"
                    "Valid caveat 3: không dùng `~75,600 CU-s` ở `L062` đã `superseded`.\n\n"
                    "## Thay thế cột bằng khóa nguyên\n\n"
                    "Theo L062, chi phí là 75,600 CU-s.\n"
                ),
            )
            cfg = load_config(root)
            res = run_checks(root, cfg, mode="full", scope="docs", tier=2, plugins=[DocEvidenceCheck()])
            # DOC-REG-002 strictness preserved: L107 flagged, L077 starts with current
            reg002 = [f.message for f in res.findings if f.rule_id == "DOC-REG-002"]
            self.assertTrue(any("L107" in m for m in reg002), reg002)
            self.assertFalse(any("L077" in m for m in reg002), reg002)

            ev2_hits = [
                (f.line, f.message)
                for f in res.findings
                if f.path == "docs/design/ev2.md" and f.rule_id == "DOC-EV-002"
            ]
            self.assertEqual([ln for ln, _m in ev2_hits], [3, 4, 5, 6, 7, 14], ev2_hits)
            # Line 5 must flag L029 (NOT L062)
            line5_msg = next(m for ln, m in ev2_hits if ln == 5)
            self.assertIn("L029", line5_msg)
            self.assertNotIn("L062", line5_msg)

    def test_doc_math_backtick_leading_signed_zero_case_and_extrapolation(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            _write(root, "harness.yaml", _base_harness_yaml())
            rows = [
                "| L001 | 2026-11-18 | PS設定データ | v2 | cu | lab | t | 10 CU-s | ok | raw/a.json | current |",
            ]
            _write(root, "docs/reports/register.md", _sample_register(*rows))
            _write(
                root,
                "docs/reports/m.md",
                (
                    "# Math\n\n"
                    "Backticked leading bad: `-50.0%` (`102.2 → 76.3 CU-s`) (L001).\n"
                    "Backticked leading good: `-25.3%` (`102.2 → 76.3 CU-s`) (L001).\n"
                    "Negative-to-negative bad: -40 -> -10 (+999%) (L001).\n"
                    "Negative-to-negative good: -40 -> -10 (+75%) (L001).\n"
                    "Div by zero bad: 0 -> 10 (+999%) (L001).\n"
                    "Lowercase cu-ms table: | 53.8 CU-s | 53,040 cu-ms | (L001)\n"
                    "Lowercase cu-ms prose: 53.8 cu-s versus 53,040 cu-ms (L001).\n"
                    "VN extrap bad: Chạy lab L001 giúp tiết kiệm 40% cho khách hàng.\n"
                    "EN extrap bad: Lab run L001 saves 40% for customers.\n"
                    "VN extrap tagged good: Chạy lab L001 giúp tiết kiệm 40% cho khách hàng [ESTIMATE].\n"
                ),
            )
            cfg = load_config(root)
            res = run_checks(root, cfg, mode="full", scope="docs", tier=2, plugins=[DocEvidenceCheck()])
            got = [(f.rule_id, f.line) for f in res.findings if f.path == "docs/reports/m.md"]
            self.assertEqual(
                got,
                [
                    ("DOC-MATH-001", 3),
                    ("DOC-MATH-001", 5),
                    ("DOC-MATH-001", 7),
                    ("DOC-MATH-002", 8),
                    ("DOC-MATH-002", 9),
                    ("DOC-MATH-003", 10),
                    ("DOC-MATH-003", 11),
                ],
                [(f.rule_id, f.line, f.message) for f in res.findings if f.path == "docs/reports/m.md"],
            )


if __name__ == "__main__":
    unittest.main()
