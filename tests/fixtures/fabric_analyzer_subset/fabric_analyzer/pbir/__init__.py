"""Phase C - report parsing.

The pipeline, in order:

    detector             which format is on disk, and safe JSON reading
    legacy_parser        one consolidated report.json  -> ReportInventory
    enhanced_parser      one file per page and visual  -> ReportInventory
    reference_extractor  model references out of any query fragment
    normalizer           ReportInventory -> report_inventory.json
    validator            ReportInventory -> report_parse_summary.json

`parse_report` runs all of it and is the only entry point most callers need.

The architectural rule the spec sets, and the reason the two parsers exist separately:
**Phase C understands report serialization formats; Phase D and later do not.** Both parsers
produce the same objects, so `report_inventory.json` never reveals which one ran.
"""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any

from . import (detector, enhanced_parser, legacy_parser, models, normalizer,
               reference_extractor, validator)
from .detector import FORMAT_ENHANCED, FORMAT_LEGACY, PbirParseError, detect_format
from .models import ReportInventory
from .normalizer import SCHEMA_VERSION, to_dict
from .validator import ReportParseSummary, validate

__all__ = [
    "detector", "enhanced_parser", "legacy_parser", "models", "normalizer",
    "reference_extractor", "validator",
    "ReportInventory", "ReportParseSummary", "ReportParseResult", "PbirParseError",
    "SCHEMA_VERSION", "FORMAT_ENHANCED", "FORMAT_LEGACY",
    "parse_report", "detect_format", "to_dict", "validate",
]


@dataclass
class ReportParseResult:
    """Everything one run of Phase C produced."""

    inventory: ReportInventory
    summary: ReportParseSummary

    @property
    def ok(self) -> bool:
        return self.summary.ok

    def inventory_dict(self) -> dict[str, Any]:
        return to_dict(self.inventory)

    def summary_dict(self) -> dict[str, Any]:
        return self.summary.to_dict()


def parse_report(report_root: Path | str,
                 extraction_method: str = "") -> ReportParseResult:
    """Read, parse, normalize and validate one `.Report` folder, in either format."""
    report_root = Path(report_root)
    kind = detect_format(report_root)
    if kind == FORMAT_ENHANCED:
        inventory = enhanced_parser.parse(report_root, extraction_method)
    elif kind == FORMAT_LEGACY:
        inventory = legacy_parser.parse(report_root, extraction_method)
    else:
        raise PbirParseError(
            f"{report_root} holds neither a definition/ folder nor a report.json, so it is "
            "not a report definition this parser recognises")
    return ReportParseResult(inventory=inventory, summary=validate(inventory))
