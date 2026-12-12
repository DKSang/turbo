"""Pull model references out of arbitrary report query fragments.

Both report formats express a reference to a model object the same way - a `Column`,
`Measure` or `HierarchyLevel` node holding a `Property` and a `SourceRef` - so one extractor
serves both. What differs is only where those nodes sit, and that is the parsers' problem.

The extractor walks whatever fragment it is handed rather than following a fixed path,
because the spec (C4) is explicit that references occur in more places than the visual field
well: filters, sorting, conditional formatting and tooltip configuration all carry them, and
several of those are nested inside structures whose shape varies by visual type. Walking
finds them; a path-based reader quietly misses them, and a missed reference reads downstream
as an unused field.

Nothing here guesses. A node that names a property but no resolvable table becomes an
unresolved reference with a reason, never a reference to a plausible table.
"""
from __future__ import annotations

from typing import Any, Iterator

from .models import Evidence, Reference

# The node names Power BI uses for a reference to a model object.
FIELD_NODES = {
    "Column": "column",
    "Measure": "measure",
    "HierarchyLevel": "hierarchy_level",
}
AGGREGATION_NODE = "Aggregation"

# `Aggregation.Function` is an integer in the serialized form.
AGGREGATION_NAMES = {
    0: "Sum", 1: "Avg", 2: "Min", 3: "Max", 4: "Count", 5: "CountNonNull",
    6: "Median", 7: "StandardDeviation", 8: "Variance",
}


def walk(value: Any) -> Iterator[dict]:
    """Every dict anywhere inside a JSON structure, including the root."""
    if isinstance(value, dict):
        yield value
        for item in value.values():
            yield from walk(item)
    elif isinstance(value, list):
        for item in value:
            yield from walk(item)


def resolve_entity(node: dict, aliases: dict[str, str]) -> tuple[str, str]:
    """Find the table a field expression points at.

    Enhanced PBIR names the table directly in `SourceRef.Entity`. PBIR-Legacy names a query
    alias in `SourceRef.Source` which the visual's `From` clause maps back to a table -
    hence the alias map. Returns (table, reason) with an empty reason on success.
    """
    for candidate in walk(node):
        source_ref = candidate.get("SourceRef")
        if not isinstance(source_ref, dict):
            continue
        entity = source_ref.get("Entity")
        if entity:
            return str(entity), ""
        alias = source_ref.get("Source")
        if alias:
            resolved = aliases.get(str(alias))
            if resolved:
                return resolved, ""
            return "", f"query alias {alias!r} has no entry in the visual's From clause"
    return "", "no SourceRef found beside the property"


def extract(node: Any, evidence: Evidence,
            aliases: dict[str, str] | None = None) -> list[Reference]:
    """Every model reference inside one fragment, in a stable order."""
    aliases = aliases or {}
    found: list[Reference] = []
    seen: set[tuple] = set()

    def record(reference: Reference) -> None:
        key = (*reference.identity, reference.aggregation, reference.resolved)
        if key not in seen:
            seen.add(key)
            found.append(reference)

    # Dicts already accounted for as the inside of an aggregation. Without this the walk
    # reaches the wrapped column again on its own and records it a second time, unaggregated -
    # one field would look like two, and a `SUM(Sales[Amount])` would appear beside a bare
    # `Sales[Amount]` that the report never asked for.
    consumed: set[int] = set()

    for candidate in walk(node):
        if id(candidate) in consumed:
            continue

        inner_aggregation = candidate.get(AGGREGATION_NODE)
        if isinstance(inner_aggregation, dict):
            function = inner_aggregation.get("Function")
            aggregation = AGGREGATION_NAMES.get(function, str(function or ""))
            expression = inner_aggregation.get("Expression")
            for wrapped in extract(expression, evidence, aliases):
                wrapped.aggregation = aggregation
                record(wrapped)
            consumed.update(id(d) for d in walk(inner_aggregation))
            continue

        for node_name, object_type in FIELD_NODES.items():
            inner = candidate.get(node_name)
            if not isinstance(inner, dict):
                continue
            prop = inner.get("Property") or inner.get("Level")
            if not prop:
                continue
            table, reason = resolve_entity(inner, aliases)
            record(Reference(
                object_type=object_type,
                table=table,
                name=str(prop),
                evidence=evidence,
                resolved=not reason,
                reason=reason,
            ))

    return found


def extract_projection(node: Any, evidence: Evidence, well: str, ordinal: int,
                       query_ref: str = "",
                       aliases: dict[str, str] | None = None) -> list[Reference]:
    """References inside one projection entry, stamped with the well they sit in.

    A thin wrapper over :func:`extract` rather than a second extractor: the node shapes are
    identical, and only the caller knows which well it is walking. Keeping :func:`extract`
    untouched matters - it is what still finds sorts, conditional formats, tooltip
    configuration and filter cards, all of which genuinely have no well and correctly come
    back with an empty one.
    """
    references = extract(node, evidence, aliases)
    for reference in references:
        reference.well = well
        reference.well_ordinal = ordinal
        if query_ref:
            reference.query_ref = query_ref
    return references


def alias_map(prototype: Any) -> dict[str, str]:
    """Build the alias -> table map from a legacy visual's `From` clause."""
    if not isinstance(prototype, dict):
        return {}
    return {
        str(entry.get("Name")): str(entry.get("Entity"))
        for entry in (prototype.get("From") or [])
        if isinstance(entry, dict) and entry.get("Name") and entry.get("Entity")
    }
