"""Set usage signals per model object, and derive cleanup status from them.

Phase D task D6, and the part of Phase D that is easiest to get subtly wrong. Three rules
from the spec shape everything here:

  * Signals are **independent**. An object can be directly referenced *and* a relationship
    endpoint at once; collapsing that into one priority-ordered label throws away whichever
    fact loses.
  * `external_usage_unknown` is **always true**. Nothing in a TMDL or PBIR file can prove
    that no Excel workbook, XMLA client or unscanned report uses an object.
  * Cleanup eligibility is **derived**, never a signal of its own, and never called "safe to
    delete".

There is a seventh signal here that the spec does not have: `field_parameter_reachable`. It
is kept separate rather than folded into `direct_report_reference` because the two are
genuinely different facts - one means a visual shows the object, the other means the reader
can choose to show it. Both protect the object; only the first proves anyone looked at it.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from ..tmdl.models import ModelInventory
from .graph import (EDGE_DAX, EDGE_DIRECT_REPORT, EDGE_FIELD_PARAMETER, EDGE_SECURITY,
                    EDGE_STRUCTURAL, KIND_COLUMN, KIND_MEASURE, KIND_TABLE, DependencyGraph,
                    object_id)

SIGNALS = (
    "direct_report_reference",
    "indirect_dax_reference",
    "structural_requirement",
    "security_requirement",
    "field_parameter_reachable",
    "unresolved_reference",
)

STATUS_PROTECTED = "protected_by_detected_dependency"
STATUS_CANDIDATE = "potential_cleanup_candidate"

# Objects Power BI generates rather than an author writing them. They are never referenced
# by anything, so every one would land in the candidate list and bury the findings that
# matter. They are excluded from the per-object candidate counts and reported once, at model
# level, because the remedy is a single setting rather than a hundred deletions.
EXCLUSION_AUTO_DATE = "auto_date_time_generated"

DISPLAY = {
    "direct_report_reference": "Directly referenced",
    "indirect_dax_reference": "Indirectly referenced",
    "structural_requirement": "Structurally required",
    "security_requirement": "Security required",
    "field_parameter_reachable": "Reachable through a field parameter",
    "unresolved_reference": "Unresolved reference",
}


@dataclass
class ObjectUsage:
    object_id: str
    kind: str
    table: str
    name: str
    usage: dict[str, bool] = field(default_factory=dict)
    cleanup_eligible: bool = False
    cleanup_status: str = STATUS_CANDIDATE
    excluded_from_cleanup: str = ""

    @property
    def display_status(self) -> list[str]:
        return [DISPLAY[s] for s in SIGNALS if self.usage.get(s)]

    def to_dict(self) -> dict[str, Any]:
        return {
            "object_id": self.object_id,
            "kind": self.kind,
            "table": self.table,
            "name": self.name,
            "usage": {**self.usage, "external_usage_unknown": True},
            "cleanup_eligible": self.cleanup_eligible,
            "cleanup_status": self.cleanup_status,
            "excluded_from_cleanup": self.excluded_from_cleanup,
            "display_status": self.display_status,
        }


def classify(model: ModelInventory, graph: DependencyGraph,
             tainted: set[str]) -> list[ObjectUsage]:
    direct = graph.targets_of(EDGE_DIRECT_REPORT)
    structural = graph.targets_of(EDGE_STRUCTURAL)
    security = graph.targets_of(EDGE_SECURITY)
    field_parameter = graph.targets_of(EDGE_FIELD_PARAMETER)

    # An object is indirectly required when a live object's DAX needs it. "Live" has to
    # include the security and field-parameter roots as well as the report ones: a measure
    # offered by a field parameter needs its columns just as much as one drawn in a visual.
    # Using "referenced by any DAX at all" instead would let a chain of dead measures
    # protect each other for ever, and nothing would ever be a candidate.
    #
    # It also has to include the structural roots. A calculated column that is itself a
    # relationship endpoint, a sortByColumn, a groupByColumn or a hierarchy-level target is
    # exactly as live as one a report or a security role names, and its own DAX inputs must
    # inherit that liveness the same way - otherwise the calculated column survives while the
    # raw columns feeding it get deleted, breaking the calculated column (and, when it is a
    # relationship key, the relationship) even though nothing else in the model changed. The
    # motivating shape: a calculated column concatenating several raw columns into a synthetic
    # key, with that calculated column used as a relationship's fromColumn/toColumn.
    roots = direct | security | field_parameter | structural
    indirect = graph.reachable(roots, [EDGE_DAX])

    auto_date_tables = {t.name for t in model.tables if t.is_auto_date_table}

    results: list[ObjectUsage] = []
    for table in model.tables:
        table_id = object_id(KIND_TABLE, table.name)
        members: list[ObjectUsage] = []

        for column in table.columns:
            members.append(_usage(
                object_id(KIND_COLUMN, table.name, column.name), KIND_COLUMN,
                table.name, column.name, direct, indirect, structural, security,
                field_parameter, tainted))
        for measure in table.measures:
            members.append(_usage(
                object_id(KIND_MEASURE, table.name, measure.name), KIND_MEASURE,
                table.name, measure.name, direct, indirect, structural, security,
                field_parameter, tainted))

        # A table is required when anything in it is, or when a reference names the table
        # itself. Deriving it rather than resolving table references separately keeps the
        # two from disagreeing.
        table_usage = _usage(table_id, KIND_TABLE, table.name, table.name,
                             direct, indirect, structural, security, field_parameter,
                             tainted)
        for signal in SIGNALS:
            if any(m.usage[signal] for m in members):
                table_usage.usage[signal] = True
        _derive(table_usage)

        for entry in [table_usage, *members]:
            if table.name in auto_date_tables:
                entry.excluded_from_cleanup = EXCLUSION_AUTO_DATE
            results.append(entry)

    results.sort(key=lambda o: o.object_id)
    return results


def _usage(identifier: str, kind: str, table: str, name: str,
           direct: set[str], indirect: set[str], structural: set[str],
           security: set[str], field_parameter: set[str],
           tainted: set[str]) -> ObjectUsage:
    entry = ObjectUsage(object_id=identifier, kind=kind, table=table, name=name)
    entry.usage = {
        "direct_report_reference": identifier in direct,
        "indirect_dax_reference": identifier in indirect,
        "structural_requirement": identifier in structural,
        "security_requirement": identifier in security,
        "field_parameter_reachable": identifier in field_parameter,
        "unresolved_reference": identifier in tainted,
    }
    _derive(entry)
    return entry


def _derive(entry: ObjectUsage) -> None:
    entry.cleanup_eligible = not any(entry.usage[s] for s in SIGNALS)
    entry.cleanup_status = STATUS_CANDIDATE if entry.cleanup_eligible else STATUS_PROTECTED


def summarize(objects: list[ObjectUsage]) -> dict[str, Any]:
    """Two differently shaped counts per object kind, never merged.

    Signal counts overlap and do not add up to the total; cleanup counts are mutually
    exclusive and must. Presenting them as one set of percentages, which is the natural
    thing to do, states something false in both directions.
    """
    out: dict[str, Any] = {
        "_note": "usage_signals overlap and are not additive; cleanup_status is mutually "
                 "exclusive and sums to total minus excluded.",
    }
    for kind in (KIND_TABLE, KIND_COLUMN, KIND_MEASURE):
        group = [o for o in objects if o.kind == kind]
        counted = [o for o in group if not o.excluded_from_cleanup]
        excluded = [o for o in group if o.excluded_from_cleanup]
        out[f"{kind}s"] = {
            "total": len(group),
            "usage_signals": {s: sum(1 for o in group if o.usage[s]) for s in SIGNALS},
            "cleanup_status": {
                STATUS_PROTECTED: sum(1 for o in counted
                                      if o.cleanup_status == STATUS_PROTECTED),
                STATUS_CANDIDATE: sum(1 for o in counted
                                      if o.cleanup_status == STATUS_CANDIDATE),
            },
            "excluded": {
                "count": len(excluded),
                "reasons": sorted({o.excluded_from_cleanup for o in excluded}),
            },
        }
    return out
