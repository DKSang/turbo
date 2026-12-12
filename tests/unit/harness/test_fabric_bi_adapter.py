"""Unit tests for Ticket 06: Layer 2 offline Fabric BI adapter and reusable profile."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from harness.core.config import load_config, load_structured_file
from harness.core.layer2_static.adapters import fabric_bi
from harness.core.layer2_static.adapters.fabric_bi import (
    CHECKS,
    FabricBiCodeCheck,
    FabricBiDocSymbolsCheck,
    extract_culture_qa_live_bindings,
    probe_doc_symbols,
)
from harness.core.runner import discover_checks, run_checks
from harness.core.schema import CheckContext, HarnessConfig, ProjectConfig

REPO_ROOT = Path(__file__).resolve().parents[3]  # engine root (this repo)
TARGET_REPO = REPO_ROOT / "tests" / "fixtures" / "target_repo"  # stand-in target repo owning harness.yaml
# The adapter parses models through the target repo's `fabric_analyzer`; use the test-only subset.
_FABRIC_ANALYZER_SUBSET = str(REPO_ROOT / "tests" / "fixtures" / "fabric_analyzer_subset")
if _FABRIC_ANALYZER_SUBSET not in sys.path:
    sys.path.insert(0, _FABRIC_ANALYZER_SUBSET)


def _write_text(path: Path, content: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    return path


def _make_config(
    *,
    fabric_bi_cfg: dict[str, object] | None = None,
) -> HarnessConfig:
    layer2: dict[str, object] = {}
    if fabric_bi_cfg is not None:
        layer2["fabric_bi"] = fabric_bi_cfg
    return HarnessConfig(
        schema_version=1,
        project=ProjectConfig(name="test-bi-repo"),
        layer2_static=layer2,
    )


def _create_minimal_clean_model(model_dir: Path) -> Path:
    _write_text(
        model_dir / "definition" / "model.tmdl",
        "model Model\n\tculture: en-US\n\tdefaultMode: import\n\nref table Sales\nref table DimProduct\n",
    )
    _write_text(
        model_dir / "definition" / "tables" / "Sales.tmdl",
        (
            "table Sales\n"
            "\tcolumn ProductKey\n"
            "\t\tdataType: int64\n"
            "\t\tsourceColumn: ProductKey\n"
            "\tcolumn Amount\n"
            "\t\tdataType: double\n"
            "\t\tsourceColumn: Amount\n"
            "\tmeasure TotalAmount = SUM('Sales'[Amount])\n"
            "\tmeasure AvgAmount = AVERAGE('Sales'[Amount])\n"
        ),
    )
    _write_text(
        model_dir / "definition" / "tables" / "DimProduct.tmdl",
        (
            "table DimProduct\n"
            "\tcolumn ProductKey\n"
            "\t\tdataType: int64\n"
            "\t\tsourceColumn: ProductKey\n"
            "\tcolumn ProductName\n"
            "\t\tdataType: string\n"
            "\t\tsourceColumn: ProductName\n"
        ),
    )
    _write_text(
        model_dir / "definition" / "relationships.tmdl",
        (
            "relationship rel_sales_prod\n"
            "\tfromColumn: Sales.ProductKey\n"
            "\ttoColumn: DimProduct.ProductKey\n"
        ),
    )
    return model_dir


def _create_enhanced_report(
    report_dir: Path,
    *,
    bookmarks: dict[str, dict[str, object]] | None = None,
    visual_parents: dict[str, str] | None = None,
    duplicate_visual_id: bool = False,
) -> Path:
    _write_text(
        report_dir / "definition.pbir",
        json.dumps(
            {
                "version": "4.0",
                "datasetReference": {"byPath": {"path": "../Clean.SemanticModel"}},
            }
        ),
    )
    _write_text(
        report_dir / "definition" / "report.json",
        json.dumps({"themeCollection": {}}),
    )
    _write_text(
        report_dir / "definition" / "pages" / "pages.json",
        json.dumps({"pageOrder": ["page1"], "activePageName": "page1"}),
    )
    _write_text(
        report_dir / "definition" / "pages" / "page1" / "page.json",
        json.dumps({"name": "page1", "displayName": "Overview", "width": 1280, "height": 720}),
    )

    visual_payload = {
        "name": "vis_main",
        "position": {"x": 0, "y": 0, "z": 0, "width": 400, "height": 300},
        "visual": {
            "visualType": "card",
            "query": {
                "queryState": {
                    "Values": {
                        "projections": [
                            {
                                "field": {
                                    "Measure": {
                                        "Expression": {"SourceRef": {"Entity": "Sales"}},
                                        "Property": "TotalAmount",
                                    }
                                }
                            }
                        ]
                    }
                }
            },
        },
    }
    _write_text(
        report_dir / "definition" / "pages" / "page1" / "visuals" / "vis_main" / "visual.json",
        json.dumps(visual_payload),
    )

    if duplicate_visual_id:
        _write_text(
            report_dir / "definition" / "pages" / "page1" / "visuals" / "vis_dup" / "visual.json",
            json.dumps(visual_payload),
        )

    for vid, parent_group in (visual_parents or {}).items():
        _write_text(
            report_dir / "definition" / "pages" / "page1" / "visuals" / vid / "visual.json",
            json.dumps(
                {
                    "name": vid,
                    "parentGroupName": parent_group,
                    "visual": {"visualType": "slicer"},
                }
            ),
        )

    if bookmarks:
        for bname, payload in bookmarks.items():
            _write_text(
                report_dir / "definition" / "bookmarks" / f"{bname}.bookmark.json",
                json.dumps(payload),
            )
    return report_dir


class TestFabricBiAdapter(unittest.TestCase):
    def test_clean_repo_semantic_model_fixtures_emit_zero_errors(self) -> None:
        cfg = _make_config(
            fabric_bi_cfg={
                "model_roots": ["tests/fixtures/semantic_models"],
                "external_tools_enabled": False,
            }
        )
        result = run_checks(
            TARGET_REPO,
            cfg,
            mode="full",
            scope="all",
            tier=2,
            plugins=CHECKS,
        )
        self.assertTrue(result.passed)
        self.assertEqual(result.errors_count, 0)
        self.assertEqual(result.warnings_count, 0)

    def test_plugin_auto_discovery_registers_fabric_bi_checks(self) -> None:
        cfg = _make_config(fabric_bi_cfg={"enabled": True})
        plugins = discover_checks(
            REPO_ROOT,
            cfg,
            packages=("harness.core.layer2_static.adapters",),
        )
        plugin_ids = {plugin.id for plugin in plugins}
        self.assertIn("fabric_bi", plugin_ids)
        self.assertIn("fabric_bi_doc_symbols", plugin_ids)

    def test_tmdl_structural_errors_and_dangling_nameof_caught_as_bi_tmdl_001(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            model_dir = _create_minimal_clean_model(root / "models" / "Broken.SemanticModel")

            _write_text(
                model_dir / "definition" / "tables" / "Sales.tmdl",
                (
                    "table Sales\n"
                    "\tcolumn ProductKey\n"
                    "\t\tdataType: int64\n"
                    "\t\tsourceColumn: ProductKey\n"
                    "\tcolumn Amount\n"
                    "\t\tdataType: double\n"
                    "\t\tsourceColumn: Amount\n"
                    "\t\tsortByColumn: MissingSortCol\n"
                    "\tmeasure TotalAmount = SUM('Sales'[Amount])\n"
                    "\tmeasure Amount = SUM('Sales'[Amount])\n"
                ),
            )
            _write_text(
                model_dir / "definition" / "relationships.tmdl",
                (
                    "relationship rel_broken\n"
                    "\tfromColumn: Sales.ProductKey\n"
                    "\ttoColumn: GhostDim.ProductKey\n"
                ),
            )
            _write_text(
                model_dir / "definition" / "roles" / "Viewer.tmdl",
                "role Viewer\n\tmodelPermission: read\n\ttablePermission GhostRoleTable = TRUE()\n",
            )
            _write_text(
                model_dir / "definition" / "tables" / "P_Metric.tmdl",
                (
                    "table P_Metric\n"
                    "\tcolumn P_Metric\n"
                    "\t\tdataType: string\n"
                    "\t\tsourceColumn: [Value1]\n"
                    "\t\trelatedColumnDetails\n"
                    "\t\t\tgroupByColumn: MissingGroupCol\n"
                    "\tpartition P_Metric = calculated\n"
                    "\t\tmode: import\n"
                    "\t\tsource =\n"
                    "\t\t\t{\n"
                    '\t\t\t\t("Total", NAMEOF(\'Sales\'[TotalAmount]), 0),\n'
                    '\t\t\t\t("Ghost", NAMEOF(\'Sales\'[DeletedMeasure]), 1)\n'
                    "\t\t\t}\n"
                ),
            )
            _write_text(
                model_dir / "definition" / "model.tmdl",
                "model Model\n\tculture: en-US\n\nref table Sales\nref table DimProduct\nref table P_Metric\n",
            )

            cfg = _make_config(
                fabric_bi_cfg={
                    "model_roots": ["models"],
                    "external_tools_enabled": False,
                }
            )
            result = run_checks(root, cfg, mode="full", scope="code", tier=2, plugins=CHECKS)
            tmdl_msgs = [f.message for f in result.findings if f.rule_id == "BI-TMDL-001"]

            self.assertFalse(result.passed)
            self.assertTrue(any("sort_by_column_unresolved" in m for m in tmdl_msgs))
            self.assertTrue(any("group_by_column_unresolved" in m for m in tmdl_msgs))
            self.assertTrue(any("duplicate_identifier" in m for m in tmdl_msgs))
            self.assertTrue(any("relationship_endpoint_unresolved" in m for m in tmdl_msgs))
            self.assertTrue(any("role_table_permission_unresolved" in m for m in tmdl_msgs))
            self.assertTrue(any("DeletedMeasure" in m and "NAMEOF" in m for m in tmdl_msgs))
            self.assertFalse(any("TotalAmount" in m and "NAMEOF" in m for m in tmdl_msgs))

    def test_dax_rules_catch_currency_average_fe_traps_treatas_and_bridge_iscrossfiltered(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            model_dir = root / "models" / "DaxAudit.SemanticModel"
            _write_text(
                model_dir / "definition" / "model.tmdl",
                (
                    "model Model\n\tculture: en-US\n\n"
                    "ref table FactSales\n"
                    "ref table DimStore\n"
                    "ref table DimProduct\n"
                    "ref table BridgeStoreEvent\n"
                    "ref table Calendar\n"
                ),
            )
            _write_text(
                model_dir / "definition" / "tables" / "DimStore.tmdl",
                "table DimStore\n\tcolumn StoreKey\n\t\tdataType: int64\n\t\tsourceColumn: StoreKey\n",
            )
            _write_text(
                model_dir / "definition" / "tables" / "DimProduct.tmdl",
                "table DimProduct\n\tcolumn ProductKey\n\t\tdataType: int64\n\t\tsourceColumn: ProductKey\n",
            )
            _write_text(
                model_dir / "definition" / "tables" / "BridgeStoreEvent.tmdl",
                (
                    "table BridgeStoreEvent\n"
                    "\tcolumn EventKey\n\t\tdataType: int64\n\t\tsourceColumn: EventKey\n"
                    "\tcolumn StoreKey\n\t\tdataType: int64\n\t\tsourceColumn: StoreKey\n"
                ),
            )
            _write_text(
                model_dir / "definition" / "tables" / "Calendar.tmdl",
                (
                    "table Calendar\n"
                    "\tdataCategory: Time\n"
                    "\tcolumn DateKey\n\t\tdataType: dateTime\n\t\tsourceColumn: DateKey\n"
                ),
            )
            _write_text(
                model_dir / "definition" / "relationships.tmdl",
                (
                    "relationship r1\n\tfromColumn: FactSales.EventKey\n\ttoColumn: BridgeStoreEvent.EventKey\n\n"
                    "relationship r2\n\tfromColumn: BridgeStoreEvent.StoreKey\n\ttoColumn: DimStore.StoreKey\n\n"
                    "relationship r3\n\tfromColumn: FactSales.ProductKey\n\ttoColumn: DimProduct.ProductKey\n\n"
                    "relationship r4\n\tfromColumn: FactSales.DateKey\n\ttoColumn: Calendar.DateKey\n"
                ),
            )
            _write_text(
                model_dir / "definition" / "tables" / "FactSales.tmdl",
                (
                    "table FactSales\n"
                    "\tcolumn EventKey\n\t\tdataType: int64\n\t\tsourceColumn: EventKey\n"
                    "\tcolumn ProductKey\n\t\tdataType: int64\n\t\tsourceColumn: ProductKey\n"
                    "\tcolumn DateKey\n\t\tdataType: dateTime\n\t\tsourceColumn: DateKey\n"
                    "\tcolumn UnitCurrency\n\t\tdataType: decimal\n\t\tsourceColumn: UnitCurrency\n"
                    "\tcolumn UnitDouble\n\t\tdataType: double\n\t\tsourceColumn: UnitDouble\n"
                    "\tmeasure M_BadAvgCurrency = AVERAGE('FactSales'[UnitCurrency])\n"
                    "\tmeasure M_GoodAvgDouble =\n"
                    "\t\t-- AVERAGE('FactSales'[UnitCurrency]) in comment must be ignored\n"
                    "\t\tAVERAGE('FactSales'[UnitDouble])\n"
                    "\tmeasure M_BadFeTrap =\n"
                    "\t\tVAR n = COUNTROWS(SUMMARIZE('FactSales', 'DimStore'[StoreKey]))\n"
                    "\t\tVAR t = ADDCOLUMNS(VALUES('Calendar'[DateKey]), \"@x\", SUM('FactSales'[UnitDouble]))\n"
                    "\t\tRETURN DIVIDE(SUMX(t, [@x]), n)\n"
                    "\tmeasure M_BadTreatas = CALCULATE(SUM('FactSales'[UnitDouble]), TREATAS(VALUES('DimStore'[StoreKey]), 'FactSales'[EventKey]))\n"
                    "\tmeasure M_BadBridgeCross = IF(ISCROSSFILTERED('BridgeStoreEvent'), 1, 0)\n"
                    "\tmeasure M_BadCalendarCross = IF(ISCROSSFILTERED('Calendar'), 1, 0)\n"
                    "\tmeasure M_SafeLeafCross = IF(ISCROSSFILTERED('DimProduct'), 1, 0)\n"
                ),
            )

            cfg = _make_config(
                fabric_bi_cfg={
                    "model_roots": ["models"],
                    "external_tools_enabled": False,
                }
            )
            result = run_checks(root, cfg, mode="full", scope="code", tier=2, plugins=CHECKS)
            by_rule: dict[str, list[str]] = {}
            for finding in result.findings:
                by_rule.setdefault(finding.rule_id, []).append(finding.message)

            self.assertEqual(len(by_rule.get("BI-DAX-001", [])), 1)
            self.assertIn("UnitCurrency", by_rule["BI-DAX-001"][0])
            self.assertEqual(len(by_rule.get("BI-DAX-002", [])), 2)
            self.assertTrue(any("COUNTROWS(SUMMARIZE" in m for m in by_rule["BI-DAX-002"]))
            self.assertTrue(any("ADDCOLUMNS(VALUES" in m for m in by_rule["BI-DAX-002"]))

            dax003 = by_rule.get("BI-DAX-003", [])
            self.assertEqual(len(dax003), 3)
            self.assertTrue(any("TREATAS" in m and "M_BadTreatas" in m for m in dax003))
            self.assertTrue(any("BridgeStoreEvent" in m for m in dax003))
            self.assertTrue(any("Calendar" in m for m in dax003))
            self.assertFalse(any("DimProduct" in m for m in dax003))

    def test_pbir_bookmarks_catch_never_effective_and_honor_parent_groups(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _create_enhanced_report(
                root / "reports" / "Sample.Report",
                visual_parents={"vis_child_in_group": "grp_active"},
                bookmarks={
                    "bm_bad": {
                        "name": "bm_bad",
                        "displayName": "Bad Individual Toggle",
                        "options": {
                            "applyOnlyToTargetVisuals": True,
                            "targetVisualNames": ["vis_main"],
                        },
                        "explorationState": {
                            "sections": {
                                "page1": {
                                    "visualContainers": {
                                        "vis_main": {"singleVisual": {"visualType": "card"}},
                                        "vis_untargeted_slicer": {"filters": {"byExpr": []}},
                                    }
                                }
                            }
                        },
                    },
                    "bm_clean_group": {
                        "name": "bm_clean_group",
                        "displayName": "Clean Grouped Toggle",
                        "options": {
                            "applyOnlyToTargetVisuals": True,
                            "targetVisualNames": ["vis_main", "grp_active"],
                        },
                        "explorationState": {
                            "sections": {
                                "page1": {
                                    "visualContainers": {
                                        "vis_main": {},
                                        "vis_child_in_group": {"singleVisual": {"visualType": "slicer"}},
                                    }
                                }
                            }
                        },
                    },
                },
            )

            cfg = _make_config(
                fabric_bi_cfg={
                    "model_roots": ["reports"],
                    "external_tools_enabled": False,
                }
            )
            result = run_checks(root, cfg, mode="full", scope="code", tier=2, plugins=CHECKS)
            pbir002 = [f for f in result.findings if f.rule_id == "BI-PBIR-002"]
            self.assertEqual(len(pbir002), 1)
            self.assertIn("NEVER-EFFECTIVE", pbir002[0].message)
            self.assertIn("vis_untargeted_slicer", pbir002[0].message)
            self.assertNotIn("bm_clean_group", pbir002[0].path)

    def test_pbir_structural_error_and_legacy_bookmark_never_effective(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _create_enhanced_report(
                root / "reports" / "DupVisual.Report",
                duplicate_visual_id=True,
            )

            legacy_dir = root / "reports" / "Legacy.Report"
            _write_text(
                legacy_dir / "definition.pbir",
                json.dumps(
                    {
                        "version": "1.0",
                        "datasetReference": {"byPath": {"path": "../Clean.SemanticModel"}},
                    }
                ),
            )
            legacy_config = {
                "bookmarks": [
                    {
                        "name": "bm_legacy",
                        "displayName": "Legacy Bookmark",
                        "options": {
                            "applyOnlyToTargetVisuals": True,
                            "targetVisualNames": ["v1"],
                        },
                        "explorationState": {
                            "sections": {
                                "sec1": {
                                    "visualContainers": {
                                        "v1": {},
                                        "v_ghost": {"singleVisual": {"visualType": "slicer"}},
                                    }
                                }
                            }
                        },
                    }
                ]
            }
            _write_text(
                legacy_dir / "report.json",
                json.dumps(
                    {
                        "config": json.dumps(legacy_config),
                        "sections": [
                            {
                                "name": "sec1",
                                "displayName": "Main",
                                "visualContainers": [
                                    {
                                        "config": json.dumps(
                                            {
                                                "name": "v1",
                                                "singleVisual": {
                                                    "visualType": "card",
                                                    "projections": {"Values": [{"queryRef": "Sales.TotalAmount"}]},
                                                    "prototypeQuery": {
                                                        "From": [{"Name": "s", "Entity": "Sales"}],
                                                        "Select": [
                                                            {
                                                                "Measure": {
                                                                    "Expression": {"SourceRef": {"Source": "s"}},
                                                                    "Property": "TotalAmount",
                                                                },
                                                                "Name": "Sales.TotalAmount",
                                                            }
                                                        ],
                                                    },
                                                },
                                            }
                                        )
                                    }
                                ],
                            }
                        ],
                    }
                ),
            )

            cfg = _make_config(
                fabric_bi_cfg={
                    "model_roots": ["reports"],
                    "external_tools_enabled": False,
                }
            )
            result = run_checks(root, cfg, mode="full", scope="code", tier=2, plugins=CHECKS)
            self.assertTrue(
                any(
                    f.rule_id == "BI-PBIR-001" and "duplicate_identifier" in f.message
                    for f in result.findings
                )
            )
            self.assertTrue(
                any(
                    f.rule_id == "BI-PBIR-002" and "v_ghost" in f.message
                    for f in result.findings
                )
            )

    def test_culture_qa_live_binding_guard_emits_info_not_error(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            model_dir = _create_minimal_clean_model(root / "models" / "QaModel.SemanticModel")
            qa_json = {
                "Version": "2.0.0",
                "Language": "ja-JP",
                "Entities": {
                    "Sales_Old.M_OldRevenue": {
                        "Definition": {
                            "Binding": {
                                "ConceptualEntity": "Sales",
                                "ConceptualProperty": "TotalAmount",
                            }
                        },
                        "State": "Generated",
                    }
                },
            }
            _write_text(
                model_dir / "definition" / "cultures" / "ja-JP.tmdl",
                (
                    "culture ja-JP\n"
                    "\tlinguisticMetadata =\n"
                    f"\t\t{json.dumps(qa_json, indent=2)}\n"
                    "\t\tcontentType: json\n"
                ),
            )

            cfg = _make_config(
                fabric_bi_cfg={
                    "model_roots": ["models"],
                    "external_tools_enabled": False,
                }
            )
            result = run_checks(root, cfg, mode="full", scope="code", tier=2, plugins=CHECKS)
            self.assertTrue(result.passed)
            self.assertEqual(result.errors_count, 0)
            qa_findings = [f for f in result.findings if f.rule_id == "BI-TMDL-002"]
            self.assertEqual(len(qa_findings), 1)
            self.assertEqual(qa_findings[0].severity, "info")
            self.assertIn("Sales_Old.M_OldRevenue -> Sales[TotalAmount]", qa_findings[0].message)

            from fabric_analyzer import tmdl

            bindings = extract_culture_qa_live_bindings(
                model_dir, tmdl.parse_model(model_dir).inventory
            )
            self.assertEqual(len(bindings), 1)
            self.assertTrue(bindings[0].aliased)
            self.assertEqual(bindings[0].conceptual_property, "TotalAmount")

    def test_bi_doc_001_probe_and_check_detect_absent_symbols_and_pass_clean_docs(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            model_dir = _create_minimal_clean_model(root / "models" / "Target.SemanticModel")

            bad_doc = _write_text(
                root / "docs" / "design" / "01-bad.md",
                (
                    "# Design\n\n"
                    "Uses `Sales[Amount]` and `Sales[GhostColumn]` and `[TotalAmount]` and `[MissingMeasure]`.\n"
                    "Ignore Python type hints like `list[dict]`, markdown [link](https://example.com), and tags `[ESTIMATE]` `[n=3]`.\n\n"
                    "```python\n"
                    "x: dict[str, int] = row['not_a_table']\n"
                    "```\n\n"
                    "```dax\n"
                    "VAR _v = SUM('Sales'[Amount]) + [MissingMeasure]\n"
                    "```\n"
                ),
            )
            clean_doc = _write_text(
                root / "docs" / "design" / "02-clean.md",
                "# Clean Design\n\nReferences `Sales[Amount]`, `DimProduct[ProductName]`, and `[TotalAmount]`.\n",
            )

            probe = probe_doc_symbols(bad_doc, model_dir, repo_root=root)
            summary = probe.summary()
            self.assertEqual(summary["present_count"], 2)
            self.assertEqual(summary["absent_count"], 2)
            self.assertIn("Sales[Amount]", summary["present_symbols"])
            self.assertIn("[TotalAmount]", summary["present_symbols"])
            self.assertIn("Sales[GhostColumn]", summary["absent_symbols"])
            self.assertIn("[MissingMeasure]", summary["absent_symbols"])

            cfg = _make_config(
                fabric_bi_cfg={
                    "model_roots": ["models"],
                    "doc_symbol_paths": ["docs/design/*.md"],
                    "doc_symbol_target_model": "models/Target.SemanticModel",
                    "external_tools_enabled": False,
                }
            )
            result = run_checks(root, cfg, mode="full", scope="docs", tier=2, plugins=CHECKS)
            self.assertFalse(result.passed)
            bad_errors = [
                f for f in result.findings if f.rule_id == "BI-DOC-001" and f.severity == "error"
            ]
            clean_infos = [
                f
                for f in result.findings
                if f.rule_id == "BI-DOC-001"
                and f.severity == "info"
                and f.path == "docs/design/02-clean.md"
            ]
            self.assertEqual(len(bad_errors), 2)
            self.assertEqual(len(clean_infos), 1)
            self.assertIn("present=3, absent=0", clean_infos[0].message)

            clean_probe = probe_doc_symbols(clean_doc, model_dir, repo_root=root)
            self.assertEqual(len(clean_probe.absent), 0)
            self.assertEqual(len(clean_probe.present), 3)

    def test_fast_mode_skips_unchanged_models_and_scans_only_changed_model(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _create_minimal_clean_model(root / "models" / "Clean.SemanticModel")
            bad_model = _create_minimal_clean_model(root / "models" / "Bad.SemanticModel")
            _write_text(
                bad_model / "definition" / "tables" / "Sales.tmdl",
                (
                    "table Sales\n"
                    "\tcolumn ProductKey\n\t\tdataType: int64\n\t\tsourceColumn: ProductKey\n"
                    "\tcolumn Amount\n\t\tdataType: decimal\n\t\tsourceColumn: Amount\n"
                    "\tmeasure BadAvg = AVERAGE('Sales'[Amount])\n"
                ),
            )

            cfg = _make_config(
                fabric_bi_cfg={
                    "model_roots": ["models"],
                    "external_tools_enabled": False,
                }
            )

            # Fast mode with only a Python file changed skips all BI models.
            res_py_only = run_checks(
                root,
                cfg,
                mode="fast",
                scope="code",
                tier=2,
                changed_files=["src/app.py"],
                plugins=CHECKS,
            )
            self.assertTrue(res_py_only.passed)
            self.assertEqual(len(res_py_only.findings), 0)

            # Fast mode with Clean.SemanticModel changed does not scan Bad.SemanticModel.
            res_clean_changed = run_checks(
                root,
                cfg,
                mode="fast",
                scope="code",
                tier=2,
                changed_files=["models/Clean.SemanticModel/definition/tables/Sales.tmdl"],
                plugins=CHECKS,
            )
            self.assertTrue(res_clean_changed.passed)
            self.assertEqual(len(res_clean_changed.findings), 0)

            # Fast mode with Bad.SemanticModel changed catches BI-DAX-001.
            res_bad_changed = run_checks(
                root,
                cfg,
                mode="fast",
                scope="code",
                tier=2,
                changed_files=["models/Bad.SemanticModel/definition/tables/Sales.tmdl"],
                plugins=CHECKS,
            )
            self.assertFalse(res_bad_changed.passed)
            self.assertEqual(
                [f.rule_id for f in res_bad_changed.findings if f.severity == "error"],
                ["BI-DAX-001"],
            )

    def test_dormant_when_disabled_and_clear_error_when_enabled_without_parser(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            dormant_cfg = _make_config(fabric_bi_cfg=None)
            ctx_dormant = CheckContext(repo_root=root, config=dormant_cfg, mode="full")
            with patch.object(fabric_bi, "_load_fabric_analyzer", return_value=None):
                self.assertEqual(FabricBiCodeCheck().run(ctx_dormant), [])
                self.assertEqual(FabricBiDocSymbolsCheck().run(ctx_dormant), [])

            enabled_cfg = _make_config(
                fabric_bi_cfg={
                    "enabled": True,
                    "model_roots": ["models"],
                    "external_tools_enabled": False,
                }
            )
            ctx_enabled = CheckContext(repo_root=root, config=enabled_cfg, mode="full")
            with patch.object(fabric_bi, "_load_fabric_analyzer", return_value=None):
                findings = FabricBiCodeCheck().run(ctx_enabled)
            self.assertEqual(len(findings), 1)
            self.assertEqual(findings[0].rule_id, "BI-PARSER-001")
            self.assertEqual(findings[0].severity, "error")

    def test_optional_external_bi_tools_invoke_when_present_and_degrade_when_absent(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _create_minimal_clean_model(root / "models" / "Clean.SemanticModel")
            cfg = _make_config(
                fabric_bi_cfg={
                    "model_roots": ["models"],
                    "external_tools_enabled": True,
                    "external_tools": ["pbiplint", "ripbi", "te"],
                }
            )

            with patch.object(fabric_bi.shutil, "which", return_value=None):
                res_absent = run_checks(root, cfg, mode="full", scope="code", tier=2, plugins=CHECKS)
            self.assertTrue(res_absent.passed)
            self.assertEqual(len(res_absent.findings), 0)

            fake_proc = subprocess.CompletedProcess(
                args=["ripbi", "scan", "models/Clean.SemanticModel"],
                returncode=1,
                stdout="Unused measure Sales[LegacyMeasure]\n",
                stderr="",
            )

            def _fake_which(name: str) -> str | None:
                return "/usr/local/bin/ripbi" if name == "ripbi" else None

            with (
                patch.object(fabric_bi.shutil, "which", side_effect=_fake_which),
                patch.object(fabric_bi.subprocess, "run", return_value=fake_proc) as run_mock,
            ):
                res_present = run_checks(root, cfg, mode="full", scope="code", tier=2, plugins=CHECKS)

            run_mock.assert_called_once()
            ext_findings = [f for f in res_present.findings if f.rule_id == "BI-EXT-RIPBI"]
            self.assertEqual(len(ext_findings), 1)
            self.assertEqual(ext_findings[0].severity, "warn")
            self.assertIn("Unused measure", ext_findings[0].message)

    def test_data_fabric_bi_profile_loads_without_pyyaml(self) -> None:
        profile_path = REPO_ROOT / "harness" / "profiles" / "data-fabric-bi.yaml"
        self.assertTrue(profile_path.is_file())

        with patch.dict(sys.modules, {"yaml": None}):
            raw = load_structured_file(profile_path, force_stdlib_yaml=True)
            self.assertEqual(raw["schema_version"], 1)
            fb = raw["layer2_static"]["fabric_bi"]
            self.assertTrue(fb["enabled"])
            self.assertTrue(fb["dax_checks_enabled"])
            self.assertTrue(fb["nameof_checks_enabled"])
            self.assertTrue(fb["bookmark_checks_enabled"])
            self.assertIn("pbiplint", fb["external_tools"])

            with tempfile.TemporaryDirectory() as tmp:
                tmp_root = Path(tmp)
                (tmp_root / "harness" / "profiles").mkdir(parents=True, exist_ok=True)
                (tmp_root / "harness" / "profiles" / "data-fabric-bi.yaml").write_text(
                    profile_path.read_text(encoding="utf-8"),
                    encoding="utf-8",
                )
                _write_text(
                    tmp_root / "harness.yaml",
                    (
                        "schema_version: 1\n"
                        "project:\n"
                        "  name: portable-bi-demo\n"
                        "extends:\n"
                        "  - harness/profiles/data-fabric-bi.yaml\n"
                    ),
                )
                loaded = load_config(tmp_root, force_stdlib_yaml=True)
                self.assertEqual(loaded.project.name, "portable-bi-demo")
                self.assertTrue(loaded.layer2_static["fabric_bi"]["dax_checks_enabled"])
                self.assertIn("**/*.SemanticModel/**", loaded.risk_tiers.tier2_globs)

    def test_case_insensitive_dax_resolution_and_unquoted_japanese_nameof(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            model_dir = root / "models" / "CaseAndJp.SemanticModel"
            _write_text(
                model_dir / "definition" / "model.tmdl",
                (
                    "model Model\n\tculture: ja-JP\n\n"
                    "ref table Fact\n"
                    "ref table Calendar\n"
                    "ref table 売上\n"
                    "ref table P_Param\n"
                ),
            )
            _write_text(
                model_dir / "definition" / "tables" / "Calendar.tmdl",
                (
                    "table Calendar\n"
                    "\tdataCategory: Time\n"
                    "\tcolumn Date\n\t\tdataType: dateTime\n\t\tsourceColumn: Date\n"
                ),
            )
            _write_text(
                model_dir / "definition" / "tables" / "Fact.tmdl",
                (
                    "table Fact\n"
                    "\tcolumn Price\n\t\tdataType: decimal\n\t\tsourceColumn: Price\n"
                    "\tcolumn DoubleCol\n\t\tdataType: double\n\t\tsourceColumn: DoubleCol\n"
                    "\tmeasure M_LowerAvg = AVERAGE('fact'[price])\n"
                    "\tmeasure M_LowerCross = IF(ISCROSSFILTERED('calendar'), 1, 0)\n"
                    "\tmeasure M_MCommented = AVERAGE('Fact'[DoubleCol])\n"
                    "\tpartition Fact = m\n"
                    "\t\tmode: import\n"
                    "\t\tsource =\n"
                    "\t\t\tlet\n"
                    '\t\t\t\t/* {"DoubleCol", Currency.Type} */\n'
                    '\t\t\t\tTyped = Table.TransformColumnTypes(Src, {{"DoubleCol", type number}}) // {"DoubleCol", Currency.Type}\n'
                    "\t\t\tin Typed\n"
                ),
            )
            _write_text(
                model_dir / "definition" / "tables" / "売上.tmdl",
                (
                    "table 売上\n"
                    "\tcolumn 金額\n\t\tdataType: double\n\t\tsourceColumn: 金額\n"
                    "\tmeasure MPZ_BYMin_基準 = SUM('売上'[金額])\n"
                ),
            )
            _write_text(
                model_dir / "definition" / "tables" / "P_Param.tmdl",
                (
                    "table P_Param\n"
                    "\tcolumn P_Param\n\t\tdataType: string\n\t\tsourceColumn: [Value1]\n"
                    "\t\trelatedColumnDetails\n\t\t\tgroupByColumn: 'P_Param Fields'\n"
                    "\tcolumn 'P_Param Fields'\n\t\tdataType: string\n\t\tsourceColumn: [Value2]\n"
                    "\tpartition P_Param = calculated\n\t\tmode: import\n\t\tsource =\n"
                    "\t\t\t{\n"
                    '\t\t\t\t("BareJP", NAMEOF(売上[金額]), 0),\n'
                    '\t\t\t\t("CaseMeas", NAMEOF(\'売上\'[MPZ_BYmin_基準]), 1),\n'
                    '\t\t\t\t("UnqualCaseMeas", NAMEOF([mpz_bymin_基準]), 2)\n'
                    "\t\t\t}\n"
                ),
            )

            cfg = _make_config(
                fabric_bi_cfg={
                    "model_roots": ["models"],
                    "external_tools_enabled": False,
                }
            )
            result = run_checks(root, cfg, mode="full", scope="code", tier=2, plugins=CHECKS)
            tmdl_hits = [f for f in result.findings if f.rule_id == "BI-TMDL-001"]
            dax1_hits = [f for f in result.findings if f.rule_id == "BI-DAX-001"]
            dax3_hits = [f for f in result.findings if f.rule_id == "BI-DAX-003"]

            self.assertEqual(tmdl_hits, [])
            self.assertEqual(len(dax1_hits), 1)
            self.assertIn("M_LowerAvg", dax1_hits[0].message)
            self.assertEqual(len(dax3_hits), 1)
            self.assertIn("M_LowerCross", dax3_hits[0].message)

    def test_dax_002_catches_nested_wrapper_fe_traps_and_ignores_comments_and_quotes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            model_dir = root / "models" / "NestedFe.SemanticModel"
            _write_text(
                model_dir / "definition" / "model.tmdl",
                "model Model\n\tculture: en-US\n\nref table 'Fact (1)'\n",
            )
            _write_text(
                model_dir / "definition" / "tables" / "Fact (1).tmdl",
                (
                    "table 'Fact (1)'\n"
                    "\tcolumn 'Key (A)'\n\t\tdataType: int64\n\t\tsourceColumn: Key\n"
                    "\tmeasure M_NestedCountrows =\n"
                    "\t\tCOUNTROWS(\n"
                    "\t\t\tFILTER(\n"
                    "\t\t\t\tSUMMARIZE('Fact (1)', 'Fact (1)'[Key (A)]),\n"
                    "\t\t\t\t'Fact (1)'[Key (A)] > 0\n"
                    "\t\t\t)\n"
                    "\t\t)\n"
                    "\tmeasure M_NestedAddcolumns =\n"
                    '\t\tADDCOLUMNS(FILTER(VALUES(\'Fact (1)\'[Key (A)]), \'Fact (1)\'[Key (A)] > 0), "@x", 1)\n'
                    "\tmeasure M_SafeSummarizeColumns =\n"
                    "\t\tCOUNTROWS(SUMMARIZECOLUMNS('Fact (1)'[Key (A)]))\n"
                    "\tmeasure M_CommentAndStringOnly =\n"
                    "\t\t-- COUNTROWS(FILTER(SUMMARIZE('Fact (1)', 'Fact (1)'[Key (A)]), TRUE()))\n"
                    '\t\t/* ADDCOLUMNS(FILTER(VALUES(\'Fact (1)\'[Key (A)]), TRUE()), "@x", 1) */\n'
                    '\t\tVAR s = "COUNTROWS(FILTER(SUMMARIZE(a, b)))"\n'
                    "\t\tRETURN DISTINCTCOUNT('Fact (1)'[Key (A)])\n"
                ),
            )

            cfg = _make_config(
                fabric_bi_cfg={
                    "model_roots": ["models"],
                    "external_tools_enabled": False,
                }
            )
            result = run_checks(root, cfg, mode="full", scope="code", tier=2, plugins=CHECKS)
            dax2 = [f for f in result.findings if f.rule_id == "BI-DAX-002"]
            self.assertEqual(len(dax2), 2)
            self.assertTrue(any("M_NestedCountrows" in f.message for f in dax2))
            self.assertTrue(any("M_NestedAddcolumns" in f.message for f in dax2))
            self.assertFalse(any("M_SafeSummarizeColumns" in f.message for f in dax2))
            self.assertFalse(any("M_CommentAndStringOnly" in f.message for f in dax2))

    def test_pbir_nested_legacy_children_and_malformed_enhanced_bookmark_isolation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            rep = _create_enhanced_report(
                root / "reports" / "PartialBroken.Report",
                visual_parents={
                    "grp_in": "grp_out",
                    "v_nested": "grp_in",
                    "v_cyc1": "v_cyc2",
                    "v_cyc2": "v_cyc1",
                },
                bookmarks={
                    "bm_nested_ok": {
                        "name": "bm_nested_ok",
                        "options": {
                            "applyOnlyToTargetVisuals": True,
                            "targetVisualNames": ["grp_out"],
                        },
                        "explorationState": {
                            "sections": {
                                "page1": {"visualContainers": {"v_nested": {"filters": {}}}}
                            }
                        },
                    },
                    "bm_cycle": {
                        "name": "bm_cycle",
                        "options": {
                            "applyOnlyToTargetVisuals": True,
                            "targetVisualNames": ["vis_main"],
                        },
                        "explorationState": {
                            "sections": {
                                "page1": {"visualContainers": {"v_cyc1": {"filters": {}}}}
                            }
                        },
                    },
                    "bm_group_untargeted": {
                        "name": "bm_group_untargeted",
                        "options": {
                            "applyOnlyToTargetVisuals": True,
                            "targetVisualNames": ["vis_main"],
                        },
                        "explorationState": {
                            "sections": {
                                "page1": {
                                    "visualContainers": {"vis_main": {}},
                                    "visualContainerGroups": {"grp_ghost": {"isHidden": True}},
                                }
                            }
                        },
                    },
                },
            )
            _write_text(rep / "definition" / "bookmarks" / "bm_broken.bookmark.json", "{broken")

            legacy_dir = root / "reports" / "LegacyNested.Report"
            _write_text(
                legacy_dir / "definition.pbir",
                json.dumps(
                    {
                        "version": "1.0",
                        "datasetReference": {"byPath": {"path": "../Clean.SemanticModel"}},
                    }
                ),
            )
            legacy_cfg = {
                "bookmarks": [
                    {
                        "name": "folder_root",
                        "displayName": "Folder",
                        "children": [
                            {
                                "name": "bm_nested_child",
                                "displayName": "Nested Child",
                                "options": {
                                    "applyOnlyToTargetVisuals": True,
                                    "targetVisualNames": ["v1"],
                                },
                                "explorationState": {
                                    "sections": {
                                        "s1": {
                                            "visualContainers": {
                                                "v1": {},
                                                "v_ghost_child": {"filters": {}},
                                            }
                                        }
                                    }
                                },
                            }
                        ],
                    }
                ]
            }
            _write_text(
                legacy_dir / "report.json",
                json.dumps(
                    {
                        "config": json.dumps(legacy_cfg),
                        "sections": [
                            {
                                "name": "s1",
                                "displayName": "S1",
                                "visualContainers": [
                                    {
                                        "config": json.dumps(
                                            {"name": "v1", "singleVisual": {"visualType": "card"}}
                                        )
                                    }
                                ],
                            }
                        ],
                    }
                ),
            )

            cfg = _make_config(
                fabric_bi_cfg={
                    "model_roots": ["reports"],
                    "external_tools_enabled": False,
                }
            )
            result = run_checks(root, cfg, mode="full", scope="code", tier=2, plugins=CHECKS)
            pbir1 = [f for f in result.findings if f.rule_id == "BI-PBIR-001"]
            pbir2 = [f for f in result.findings if f.rule_id == "BI-PBIR-002"]

            self.assertTrue(any("bm_broken.bookmark.json" in f.path for f in pbir1))
            self.assertTrue(any("v_cyc1" in f.message for f in pbir2))
            self.assertTrue(any("grp_ghost" in f.message for f in pbir2))
            self.assertTrue(any("v_ghost_child" in f.message for f in pbir2))
            self.assertFalse(any("bm_nested_ok" in f.path for f in pbir2))

    def test_bi_doc_001_resolves_bare_columns_and_filters_non_bi_fences_and_tags(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            model_dir = _create_minimal_clean_model(root / "models" / "Target.SemanticModel")
            _write_text(
                model_dir / "definition" / "model.tmdl",
                "model Model\n\tculture: en-US\n\nref table Sales\nref table DimProduct\nref table fact_sales\n",
            )
            _write_text(
                model_dir / "definition" / "tables" / "fact_sales.tmdl",
                "table fact_sales\n\tcolumn qty\n\t\tdataType: int64\n\t\tsourceColumn: qty\n",
            )

            doc = _write_text(
                root / "docs" / "design" / "fp.md",
                (
                    "# Doc FP Filter\n\n"
                    "Valid symbols: `Sales[Amount]`, `[Amount]`, `[totalamount]`, `fact_sales[qty]`.\n"
                    "Real missing on known snake_case table: `fact_sales[missing_col]`.\n"
                    "Tags: `[ESTIMATE]`, `[n=3]`, `[L125]`, `[C01]`, `[E-01]`, `[v4]`, `[v2-r2]`, `[TBD]`, `[TODO]`, `[INFO]`.\n"
                    "Code indexing: `arr[0]`, `arr[i]`, `row[key]`, `df[col_name]`, `# type: ignore[import-untyped]`, `test_case[param]`.\n\n"
                    "```sql\n"
                    "SELECT A[Col1], [BareSqlCol] FROM dbo.[Sales]\n"
                    "```\n\n"
                    "```m\n"
                    "let x = Row[Field1], y = Record[Field2] in x\n"
                    "```\n\n"
                    "```\n"
                    "[INFO] baseline vs candidate [L125] arr[idx]\n"
                    "```\n\n"
                    "```dax\n"
                    "VAR _a = [TotalAmount] + [Amount]\n"
                    "```\n"
                ),
            )
            probe = probe_doc_symbols(doc, model_dir, repo_root=root)
            present_syms = {h.symbol for h in probe.present}
            absent_syms = [h.symbol for h in probe.absent]

            self.assertIn("Sales[Amount]", present_syms)
            self.assertIn("[Amount]", present_syms)
            self.assertIn("[totalamount]", present_syms)
            self.assertIn("fact_sales[qty]", present_syms)
            self.assertEqual(absent_syms, ["fact_sales[missing_col]"])

    def test_hard_invariant_5_core_and_profile_are_project_agnostic(self) -> None:
        self.assertEqual(
            fabric_bi.DEFAULT_MODEL_ROOTS,
            ("models", "semantic_models", "fabric-items"),
        )
        self.assertEqual(
            fabric_bi.DEFAULT_DATE_OR_BRIDGE_REGEX,
            r"(?i)(calendar|date|bridge|dim_date|dimdate)",
        )
        forbidden_tokens = ("営業企画日", "関係表", "カレンダー", "fabric-items-variant")
        adapter_text = (
            REPO_ROOT / "harness" / "core" / "layer2_static" / "adapters" / "fabric_bi.py"
        ).read_text(encoding="utf-8")
        profile_text = (
            REPO_ROOT / "harness" / "profiles" / "data-fabric-bi.yaml"
        ).read_text(encoding="utf-8")
        for token in forbidden_tokens:
            self.assertNotIn(token, adapter_text)
            self.assertNotIn(token, profile_text)

    def test_multiline_measure_comment_line_offset_and_external_tools_without_analyzer(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            model_dir = root / "models" / "LineOffset.SemanticModel"
            _write_text(
                model_dir / "definition" / "model.tmdl",
                "model Model\n\tculture: en-US\n\nref table Sales\n",
            )
            sales_tmdl = _write_text(
                model_dir / "definition" / "tables" / "Sales.tmdl",
                (
                    "table Sales\n"
                    "\tcolumn CurrencyCol\n"
                    "\t\tdataType: decimal\n"
                    "\t\tsourceColumn: CurrencyCol\n"
                    "\tmeasure M_CommentBeforeReal =\n"
                    "\t\t-- old AVERAGE('Sales'[CurrencyCol])\n"
                    "\t\tAVERAGE('Sales'[CurrencyCol])\n"
                ),
            )
            real_avg_line = next(
                idx
                for idx, ln in enumerate(sales_tmdl.read_text(encoding="utf-8").splitlines(), 1)
                if ln.strip() == "AVERAGE('Sales'[CurrencyCol])"
            )
            cfg = _make_config(
                fabric_bi_cfg={
                    "model_roots": ["models"],
                    "external_tools_enabled": False,
                }
            )
            result = run_checks(root, cfg, mode="full", scope="code", tier=2, plugins=CHECKS)
            dax1 = [f for f in result.findings if f.rule_id == "BI-DAX-001"]
            self.assertEqual(len(dax1), 1)
            self.assertEqual(dax1[0].line, real_avg_line)

            # When fabric_analyzer is absent but an external BI tool exists on PATH, run it.
            ext_cfg = _make_config(
                fabric_bi_cfg={
                    "model_roots": ["models"],
                    "external_tools_enabled": True,
                    "external_tools": ["ripbi"],
                }
            )
            ctx = CheckContext(repo_root=root, config=ext_cfg, mode="full")
            fake_proc = subprocess.CompletedProcess(
                args=["ripbi", "scan", str(model_dir)],
                returncode=1,
                stdout="Rule violation in Sales\n",
                stderr="",
            )
            with (
                patch.object(fabric_bi, "_load_fabric_analyzer", return_value=None),
                patch.object(fabric_bi.shutil, "which", return_value="/usr/local/bin/ripbi"),
                patch.object(fabric_bi.subprocess, "run", return_value=fake_proc) as run_mock,
            ):
                findings = FabricBiCodeCheck().run(ctx)

            run_mock.assert_called_once()
            parser_info = [f for f in findings if f.rule_id == "BI-PARSER-001"]
            ext_hits = [f for f in findings if f.rule_id == "BI-EXT-RIPBI"]
            self.assertEqual(len(parser_info), 1)
            self.assertEqual(parser_info[0].severity, "info")
            self.assertEqual(len(ext_hits), 1)
            self.assertEqual(ext_hits[0].severity, "warn")


if __name__ == "__main__":
    unittest.main()
