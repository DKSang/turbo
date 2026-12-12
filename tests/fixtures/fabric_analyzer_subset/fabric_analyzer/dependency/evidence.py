"""Turn a signal back into a sentence a reader can check.

Phase D task D7. Every signal has to be traceable, and the shape of the trace differs by
signal: a report reference leads back to a page and a visual, a structural one to a
relationship, a security one to a role. A reader asking "why can't I delete this column?"
needs the answer in the form its dependency actually takes.
"""
from __future__ import annotations

from typing import Any

from .graph import (EDGE_DAX, EDGE_DIRECT_REPORT, EDGE_FIELD_PARAMETER, EDGE_SECURITY,
                    EDGE_STRUCTURAL, DependencyGraph)

MAX_CHAINS = 3


def explain(graph: DependencyGraph, object_id: str) -> list[dict[str, Any]]:
    """Why this object is required, one entry per distinct reason."""
    incoming = graph.incoming()
    reasons: list[dict[str, Any]] = []
    seen: set[tuple] = set()

    for edge in incoming.get(object_id, ()):
        key = (edge.edge_type, edge.source)
        if key in seen:
            continue
        seen.add(key)
        reasons.append({
            "dependency_type": edge.edge_type,
            "via": graph.nodes[edge.source].label if edge.source in graph.nodes
            else edge.source,
            "evidence": edge.evidence,
            "summary": _sentence(edge.edge_type, graph, edge),
        })

    # An object required only through a chain has no direct incoming edge from a report, so
    # spell the chain out - "Amount <- Total Revenue <- visual X" is the whole answer.
    chains = graph.paths_to(object_id, limit=MAX_CHAINS)
    for chain in chains:
        if len(chain) < 2:
            continue
        labels = [graph.nodes[e.source].label if e.source in graph.nodes else e.source
                  for e in chain]
        labels.append(graph.nodes[object_id].label if object_id in graph.nodes
                      else object_id)
        reasons.append({
            "dependency_type": "chain",
            "via": " -> ".join(labels),
            "evidence": {"edge_types": [e.edge_type for e in chain]},
            "summary": " -> ".join(labels),
        })

    return reasons


def _sentence(edge_type: str, graph: DependencyGraph, edge) -> str:
    evidence = edge.evidence
    label = graph.nodes[edge.source].label if edge.source in graph.nodes else edge.source
    if edge_type == EDGE_DIRECT_REPORT:
        role = evidence.get("role", "")
        return f"used by {label}" + (f" ({role})" if role else "")
    if edge_type == EDGE_STRUCTURAL:
        state = "" if evidence.get("active", True) else " (inactive relationship)"
        return f"relationship endpoint: {evidence.get('endpoints', label)}{state}"
    if edge_type == EDGE_SECURITY:
        return (f"referenced by role {evidence.get('role', '')!r} filtering "
                f"{evidence.get('table', '')}")
    if edge_type == EDGE_FIELD_PARAMETER:
        return (f"offered by field parameter {evidence.get('field_parameter', '')} - a "
                "reader can select it, so no visual has to name it")
    if edge_type == EDGE_DAX:
        return f"used by the DAX of {evidence.get('expression_owner', label)}"
    return f"referenced by {label}"
