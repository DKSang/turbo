"""Phase D - dependency and usage analysis.

Joins one Phase B model inventory to the Phase C report inventories bound to it, and answers
the question the whole exercise exists for:

    Which tables, columns and measures does something actually need?

The pipeline, in order:

    resolver    model + reports -> a graph of typed dependency edges
    graph       the graph itself, and cycle-safe traversal over it
    classifier  edges -> independent usage signals -> derived cleanup status
    evidence    a signal -> the sentence explaining it
    validator   the join itself -> dependency_summary.json

Two rules are worth restating because everything here is built to preserve them. Usage
signals are **independent facts**, never collapsed into one label. And no output of this
phase ever says an object is unused or safe to delete - `external_usage_unknown` is always
true, so the strongest available statement is `potential_cleanup_candidate`.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from ..pbir.models import ReportInventory
from ..tmdl.models import ModelInventory
from . import binding, classifier, evidence, graph, resolver, validator
from .binding import BindingResult, describe_unmatched, match
from .classifier import SIGNALS, STATUS_CANDIDATE, STATUS_PROTECTED, ObjectUsage, classify
from .graph import DependencyGraph, object_id
from .resolver import UnresolvedReport, build_graph
from .validator import DependencySummary, validate

SCHEMA_VERSION = "1.0"

__all__ = [
    "binding", "classifier", "evidence", "graph", "resolver", "validator",
    "BindingResult", "match", "describe_unmatched",
    "DependencyGraph", "DependencySummary", "DependencyResult", "ObjectUsage",
    "SCHEMA_VERSION", "SIGNALS", "STATUS_CANDIDATE", "STATUS_PROTECTED",
    "analyse", "classify", "build_graph", "validate", "object_id",
]

# How far the report inventory can be trusted. `definition` means it was read from a real
# report definition; anything else travels with every finding derived from it, because a
# caveat printed once at the top of a report does not survive someone quoting one line of it.
QUALITY_DEFINITION = "definition"


@dataclass
class DependencyResult:
    model_name: str
    dependency_graph: DependencyGraph
    objects: list[ObjectUsage]
    summary: DependencySummary
    unresolved: list[UnresolvedReport] = field(default_factory=list)
    evidence_quality: str = QUALITY_DEFINITION

    @property
    def ok(self) -> bool:
        return self.summary.ok

    def graph_dict(self) -> dict[str, Any]:
        return {
            "schema_version": SCHEMA_VERSION,
            "model_name": self.model_name,
            "evidence_quality": self.evidence_quality,
            **self.dependency_graph.to_dict(),
        }

    def usage_dict(self) -> dict[str, Any]:
        return {
            "schema_version": SCHEMA_VERSION,
            "model_name": self.model_name,
            "evidence_quality": self.evidence_quality,
            "_note": (
                "usage signals are independent and may overlap; cleanup_status is derived. "
                "potential_cleanup_candidate never means safe to delete - external usage "
                "(Excel, XMLA, unscanned reports) is not observable from these files."),
            "usage_summary": classifier.summarize(self.objects),
            "objects": [o.to_dict() for o in self.objects],
            "unresolved_report_references": [u.to_dict() for u in self.unresolved],
        }

    def summary_dict(self) -> dict[str, Any]:
        return {"schema_version": SCHEMA_VERSION, **self.summary.to_dict()}

    def explain(self, identifier: str) -> list[dict[str, Any]]:
        return evidence.explain(self.dependency_graph, identifier)


def _quality_of(reports: list[ReportInventory]) -> str:
    """The weakest evidence among the joined reports decides the run's quality."""
    methods = {r.extraction_method for r in reports if r.extraction_method}
    degraded = sorted(m for m in methods if "synthetic" in m or "pdf" in m)
    return degraded[0] if degraded else QUALITY_DEFINITION


def analyse(model: ModelInventory,
            reports: list[ReportInventory]) -> DependencyResult:
    """Join one model to its reports and set usage signals on every object."""
    builder = build_graph(model, reports)
    objects = classify(model, builder.graph, builder.tainted)

    summary = DependencySummary(
        model_name=model.model.name or "",
        reports_joined=len(reports),
        report_names=sorted(r.name for r in reports),
        evidence_quality=_quality_of(reports),
        counts=classifier.summarize(objects),
    )
    validate(model, reports, objects, builder.unresolved, summary)

    return DependencyResult(
        model_name=summary.model_name,
        dependency_graph=builder.graph,
        objects=objects,
        summary=summary,
        unresolved=builder.unresolved,
        evidence_quality=summary.evidence_quality,
    )
