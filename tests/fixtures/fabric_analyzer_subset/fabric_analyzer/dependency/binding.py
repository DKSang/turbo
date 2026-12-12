"""Decide which reports belong to which model.

This is a small amount of logic with a large failure mode. A report that fails to match is
not an error anywhere - the model simply gets analysed without it, and every field that
report uses becomes a cleanup candidate. The run reports success. So the matching lives in
one place, states its precedence, and always hands back what it could not place.

Precedence, strongest evidence first:

1. The semantic model id from the report's connection string, against a supplied id map.
   Unambiguous when available, but the map has to come from outside - a definition folder
   does not know its own Fabric id.
2. The `initial catalog` name from the same connection string. Weaker, because two
   workspaces can hold models of the same name, but it is what a definition folder can
   actually be matched on.
3. The `byPath` reference, for a report bound to a model in the same project folder.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Iterable

from ..pbir.models import ReportInventory

MATCH_BY_ID = "semantic_model_id"
MATCH_BY_NAME = "initial_catalog_name"
MATCH_BY_PATH = "dataset_path"


@dataclass
class BindingResult:
    """Which reports went with which model, and which went nowhere."""
    by_model: dict[str, list[ReportInventory]] = field(default_factory=dict)
    how: dict[str, str] = field(default_factory=dict)          # report name -> match kind
    unmatched: list[ReportInventory] = field(default_factory=list)

    def for_model(self, model_name: str) -> list[ReportInventory]:
        return self.by_model.get(model_name, [])

    def to_dict(self) -> dict[str, Any]:
        return {
            "matched": {model: sorted(r.name for r in reports)
                        for model, reports in sorted(self.by_model.items())},
            "matched_by": dict(sorted(self.how.items())),
            "unmatched": sorted(r.name for r in self.unmatched),
        }


def _path_name(value: str) -> str:
    if not value:
        return ""
    return Path(value).name.replace(".SemanticModel", "")


def match(model_names: Iterable[str],
          reports: Iterable[ReportInventory],
          model_ids: dict[str, str] | None = None) -> BindingResult:
    """Assign each report to at most one model, and keep the leftovers."""
    model_ids = model_ids or {}
    names = list(model_names)
    by_id = {model_id: name for name, model_id in model_ids.items() if model_id}
    result = BindingResult(by_model={name: [] for name in names})

    for report in reports:
        target, how = None, ""

        if report.semantic_model_id and report.semantic_model_id in by_id:
            candidate = by_id[report.semantic_model_id]
            if candidate in result.by_model:
                target, how = candidate, MATCH_BY_ID

        # An id that resolves to nothing is not a reason to give up: without an id map, or
        # with a stale one, the name is the only evidence left and it is usually right.
        if target is None and report.semantic_model_name in result.by_model:
            target, how = report.semantic_model_name, MATCH_BY_NAME

        if target is None:
            candidate = _path_name(report.binding_value) \
                if report.binding_kind == "byPath" else ""
            if candidate in result.by_model:
                target, how = candidate, MATCH_BY_PATH

        if target is None:
            result.unmatched.append(report)
            continue

        result.by_model[target].append(report)
        result.how[report.name] = how

    return result


def describe_unmatched(result: BindingResult) -> str:
    """A line worth printing loudly, because the alternative is silence."""
    if not result.unmatched:
        return ""
    names = ", ".join(sorted(r.name for r in result.unmatched))
    return (f"{len(result.unmatched)} report(s) matched no model and were not analysed: "
            f"{names}. Every field they use will be reported as having no report "
            "dependency, so check the model ids and the connection strings before reading "
            "any usage number from this run.")
