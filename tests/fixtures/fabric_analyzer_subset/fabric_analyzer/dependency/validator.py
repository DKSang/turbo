"""Check that the join between a model and its reports is sound enough to trust.

Phase D's failure mode is quiet and expensive: if the reports were joined to the wrong
model, or none were joined at all, every object comes out a cleanup candidate and the run
still looks successful. These checks exist to make that impossible to miss.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from ..pbir.models import ReportInventory
from ..tmdl.models import ModelInventory
from .classifier import STATUS_CANDIDATE, ObjectUsage
from .resolver import UnresolvedReport

STATUS_SUCCESS = "success"
STATUS_WARNINGS = "success_with_warnings"
STATUS_FAILED = "failed"

# Above this share of objects with no detected dependency, the likeliest explanation is that
# the join is wrong rather than that the model is mostly dead. Chosen high on purpose: a
# genuinely bloated model does exist, so this warns rather than fails.
SUSPICIOUS_CANDIDATE_SHARE = 0.9


@dataclass
class Issue:
    code: str
    message: str

    def to_dict(self) -> dict[str, Any]:
        return {"code": self.code, "message": self.message}


@dataclass
class DependencySummary:
    status: str = STATUS_SUCCESS
    model_name: str = ""
    reports_joined: int = 0
    report_names: list[str] = field(default_factory=list)
    evidence_quality: str = ""
    counts: dict[str, Any] = field(default_factory=dict)
    warnings: list[Issue] = field(default_factory=list)
    errors: list[Issue] = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return not self.errors

    def to_dict(self) -> dict[str, Any]:
        return {
            "status": self.status,
            "model_name": self.model_name,
            "reports_joined": self.reports_joined,
            "report_names": self.report_names,
            "evidence_quality": self.evidence_quality,
            "usage_summary": self.counts,
            "warning_count": len(self.warnings),
            "error_count": len(self.errors),
            "warnings": [w.to_dict() for w in self.warnings],
            "errors": [e.to_dict() for e in self.errors],
        }


def validate(model: ModelInventory, reports: list[ReportInventory],
             objects: list[ObjectUsage], unresolved: list[UnresolvedReport],
             summary: DependencySummary) -> DependencySummary:
    if not reports:
        summary.errors.append(Issue(
            "no_reports_joined",
            "No report was joined to this model. Every object would be reported as having "
            "no detected dependency, which says nothing about the model and everything "
            "about the input."))

    for report in reports:
        if not report.semantic_model_id and not report.semantic_model_name:
            summary.warnings.append(Issue(
                "report_binding_unnamed",
                f"report {report.name!r} names no semantic model; it was joined on the "
                "caller's say-so rather than on its own binding"))

    for entry in unresolved:
        summary.warnings.append(Issue(
            "report_reference_unresolved",
            f"{entry.report}: {entry.qualified} could not be matched to a model object "
            f"({entry.reason})"))

    counted = [o for o in objects if not o.excluded_from_cleanup]
    candidates = [o for o in counted if o.cleanup_status == STATUS_CANDIDATE]
    if counted and len(candidates) / len(counted) >= SUSPICIOUS_CANDIDATE_SHARE:
        summary.warnings.append(Issue(
            "almost_everything_is_a_candidate",
            f"{len(candidates)} of {len(counted)} objects have no detected dependency "
            f"({len(candidates) / len(counted):.0%}). Before reading that as a bloated "
            "model, check that the right reports were joined and that the report inventory "
            "is complete."))

    if summary.evidence_quality and summary.evidence_quality != "definition":
        summary.warnings.append(Issue(
            "evidence_quality_degraded",
            f"the report inventory came from {summary.evidence_quality}, not from a report "
            "definition. Field bindings are inferred, and filters, hidden pages and tooltip "
            "bindings are absent - all of which make an object look less used than it is. "
            "Do not act on a cleanup finding from this run."))

    summary.errors.sort(key=lambda i: (i.code, i.message))
    summary.warnings.sort(key=lambda i: (i.code, i.message))
    summary.status = (
        STATUS_FAILED if summary.errors
        else STATUS_WARNINGS if summary.warnings
        else STATUS_SUCCESS
    )
    return summary
