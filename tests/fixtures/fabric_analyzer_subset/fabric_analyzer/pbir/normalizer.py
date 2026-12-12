"""Serialize a ReportInventory into `report_inventory.json`.

The schema is versioned for the same reason Phase B's is: Phase D reads it, Phase F compares
two of them, and both need to know whether what they are holding is a shape they understand.

Ordering is deterministic throughout - pages by their declared order, visuals by position on
the page, references by identity - so two runs over unchanged input produce byte-identical
output and a Git diff shows only real change.
"""
from __future__ import annotations

from typing import Any

from .models import ReportInventory, Visual

SCHEMA_VERSION = "1.1"


def _visual_key(visual: Visual) -> tuple:
    """Reading order: down the page, then across, then by id so ties are stable."""
    return (visual.y, visual.x, visual.id)


def _references(items) -> list[dict[str, Any]]:
    # The well is in the sort key because it is in the dedupe key: one field can now
    # legitimately appear twice in a visual, once per well, and without it here the two
    # entries would order arbitrarily and the output would stop being byte-deterministic.
    return [r.to_dict() for r in sorted(items, key=lambda r: (
        r.object_type, r.table, r.name, r.aggregation, r.well, r.well_ordinal,
        r.evidence.role))]


def to_dict(inventory: ReportInventory) -> dict[str, Any]:
    pages = []
    for page in sorted(inventory.pages, key=lambda p: (p.ordinal, p.id)):
        entry = page.to_dict()
        entry["visuals"] = []
        for visual in sorted(page.visuals, key=_visual_key):
            visual_entry = visual.to_dict()
            visual_entry["references"] = _references(visual.references)
            entry["visuals"].append(visual_entry)
        pages.append(entry)

    return {
        "schema_version": SCHEMA_VERSION,
        "source": {
            "pbir_format": inventory.pbir_format,
            "extraction_method": inventory.extraction_method,
            "root": inventory.root,
        },
        "report": {
            "name": inventory.name,
            "binding_kind": inventory.binding_kind,
            "binding_value": inventory.binding_value,
            "semantic_model_id": inventory.semantic_model_id,
            "semantic_model_name": inventory.semantic_model_name,
            "active_page": inventory.active_page,
        },
        "counts": inventory.counts(),
        "pages": pages,
        "report_filters": [f.to_dict() for f in inventory.report_filters],
        "bookmarks": [b.to_dict() for b in inventory.bookmarks],
        "static_resources": inventory.static_resources,
        # A flat index of every distinct model object the report points at, with the places
        # it was found. Phase D joins on this; the nested structure above is for tracing a
        # finding back to a page and a visual.
        "model_references": _model_reference_index(inventory),
    }


def _model_reference_index(inventory: ReportInventory) -> list[dict[str, Any]]:
    grouped: dict[tuple, dict[str, Any]] = {}
    for reference in inventory.all_references:
        entry = grouped.setdefault(reference.identity, {
            "object_type": reference.object_type,
            "table": reference.table,
            "name": reference.name,
            "qualified": reference.qualified,
            "resolved": reference.resolved,
            "reason": reference.reason,
            "occurrences": [],
        })
        # One unresolved occurrence taints the object: a reader must see that at least one
        # place pointing at it could not be tied down.
        if not reference.resolved:
            entry["resolved"] = False
            entry["reason"] = entry["reason"] or reference.reason
        entry["occurrences"].append(reference.evidence.to_dict())

    for entry in grouped.values():
        entry["occurrences"].sort(
            key=lambda o: (o["page_id"], o["visual_id"], o["role"], o["source_path"]))
        entry["occurrence_count"] = len(entry["occurrences"])

    return [grouped[key] for key in sorted(grouped)]
