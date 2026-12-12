"""Check a parsed report for completeness and report what is wrong with it.

Phase C task C7, and the same standard Phase B holds itself to: nothing significant may
disappear without being reported. A report whose visuals were silently dropped still parses,
still produces a plausible inventory, and quietly turns every field those visuals used into
a cleanup candidate downstream - which is the most expensive failure this analyzer can have.

Errors mean the inventory should not be joined to a model. Warnings mean it is usable but
incomplete.
"""
from __future__ import annotations

from collections import Counter
from dataclasses import dataclass, field
from typing import Any

from .models import ReportInventory

STATUS_SUCCESS = "success"
STATUS_WARNINGS = "success_with_warnings"
STATUS_FAILED = "failed"


@dataclass
class Issue:
    code: str
    message: str
    source_path: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {"code": self.code, "message": self.message,
                "source_path": self.source_path}


@dataclass
class ReportParseSummary:
    status: str = STATUS_SUCCESS
    pbir_format: str = ""
    counts: dict[str, int] = field(default_factory=dict)
    warnings: list[Issue] = field(default_factory=list)
    errors: list[Issue] = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return not self.errors

    def to_dict(self) -> dict[str, Any]:
        return {
            "status": self.status,
            "pbir_format": self.pbir_format,
            **self.counts,
            "warning_count": len(self.warnings),
            "error_count": len(self.errors),
            "warnings": [w.to_dict() for w in self.warnings],
            "errors": [e.to_dict() for e in self.errors],
        }


def validate(inventory: ReportInventory) -> ReportParseSummary:
    summary = ReportParseSummary(
        pbir_format=inventory.pbir_format,
        counts=inventory.counts(),
    )

    _carry_parse_warnings(inventory, summary)
    _check_empty(inventory, summary)
    _check_binding(inventory, summary)
    _check_duplicates(inventory, summary)
    _check_references(inventory, summary)
    _check_orphan_visuals(inventory, summary)

    summary.errors.sort(key=lambda i: (i.code, i.source_path, i.message))
    summary.warnings.sort(key=lambda i: (i.code, i.source_path, i.message))
    summary.status = (
        STATUS_FAILED if summary.errors
        else STATUS_WARNINGS if summary.warnings
        else STATUS_SUCCESS
    )
    return summary


def _carry_parse_warnings(inventory: ReportInventory,
                          summary: ReportParseSummary) -> None:
    for warning in inventory.warnings:
        summary.warnings.append(Issue(warning.code, warning.message, warning.source_path))


def _check_empty(inventory: ReportInventory, summary: ReportParseSummary) -> None:
    if not inventory.pages:
        summary.errors.append(Issue(
            "no_pages",
            "The inventory contains no pages. Either the report really is empty, or the "
            "parser failed to find its page structure."))
        return
    if not inventory.all_visuals:
        summary.errors.append(Issue(
            "no_visuals",
            "The report has pages but no visuals. Treating this as usable would mark every "
            "model object it consumes as unreferenced."))


def _check_binding(inventory: ReportInventory, summary: ReportParseSummary) -> None:
    """Without a binding, nothing downstream can tell which model to join against."""
    if not inventory.binding_kind:
        summary.errors.append(Issue(
            "binding_unresolved",
            "The report declares no semantic model. Phase D cannot join a report to a model "
            "it cannot name."))
        return
    if inventory.binding_kind == "byConnection" and not inventory.semantic_model_id:
        summary.warnings.append(Issue(
            "binding_id_missing",
            "The connection string names no semanticmodelid; the join will have to fall "
            "back to matching by name."))


def _check_duplicates(inventory: ReportInventory, summary: ReportParseSummary) -> None:
    """Page ids must be unique in the report; visual ids only within their page.

    Power BI scopes a visual name to its page, and reuses names freely across pages - a
    report built from a page template has `detailsNavTitle` on every page. So a visual is
    identified by the pair, and only a collision inside one page is a real ambiguity.
    """
    for name, count in sorted(Counter(p.id for p in inventory.pages).items()):
        if count > 1:
            summary.errors.append(Issue(
                "duplicate_identifier",
                f"page id {name!r} appears {count} times; references cannot be traced to a "
                "single page"))

    for page in inventory.pages:
        for name, count in sorted(Counter(v.id for v in page.visuals).items()):
            if count > 1:
                summary.errors.append(Issue(
                    "duplicate_identifier",
                    f"page {page.id!r} has {count} visuals named {name!r}; references "
                    "cannot be traced to a single visual",
                    page.source_path))


def _check_references(inventory: ReportInventory, summary: ReportParseSummary) -> None:
    for reference in inventory.all_references:
        if reference.resolved:
            continue
        summary.warnings.append(Issue(
            "reference_unresolved",
            f"{reference.evidence.role} reference to {reference.name!r} could not be tied to "
            f"a table ({reference.reason})",
            reference.evidence.source_path))


def _check_orphan_visuals(inventory: ReportInventory,
                          summary: ReportParseSummary) -> None:
    """A page of visuals that reference nothing is usually a parse failure, not a design.

    Text boxes, shapes and images legitimately reference no model object, so a few are
    expected. A page where *every* visual is like that is the signature of a config block
    the parser could not decode - worth surfacing, because the report still looks fine.
    """
    for page in inventory.pages:
        if not page.visuals:
            continue
        if any(v.is_data_visual for v in page.visuals):
            continue
        summary.warnings.append(Issue(
            "page_references_nothing",
            f"page {page.id!r} has {len(page.visuals)} visual(s) and no model reference at "
            "all; check whether the parser could read them",
            page.source_path))
