"""Which objects a variant changed are reachable only through a state a render comparison never
exercises.

``render_compare.py`` exports one PDF per report, in its default state. Two states it never
touches, both real dependency edges already carried by the graph this module reads:

* a **bookmark** - it stores the visual state it was saved with, so a column can be referenced
  there and nowhere else, and a bookmark only fires when someone clicks it;
* a **field parameter** entry - a slicer swaps which measure or column a visual shows, and the
  default render exercises only whichever entry is selected by default.

This does not run anything. It reads the same dependency graph the offline gates already build
and says, about the objects a variant actually changed, which of them a green render comparison
does not mean what it looks like it means. See ``render_compare.py``'s own docstring for the
render-side limits this is the model-side half of.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Iterable

from ..pbir.models import ROLE_BOOKMARK
from .graph import EDGE_DIRECT_REPORT, EDGE_FIELD_PARAMETER, DependencyGraph

_EVIDENCE_LIMIT = 2


@dataclass
class BlindSpot:
    """One changed object a render comparison could not have exercised, and why."""

    object_id: str
    reason: str
    evidence: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {"object": self.object_id, "reason": self.reason, "evidence": self.evidence}


@dataclass
class BlindSpotReport:
    """The blind spots found among a set of changed objects."""

    bookmark_only: list[BlindSpot] = field(default_factory=list)
    field_parameter_only: list[BlindSpot] = field(default_factory=list)

    @property
    def is_empty(self) -> bool:
        return not self.bookmark_only and not self.field_parameter_only

    def to_dict(self) -> dict[str, Any]:
        return {
            "bookmark_only_objects_changed": [b.to_dict() for b in self.bookmark_only],
            "field_parameter_only_objects_changed": [b.to_dict() for b in self.field_parameter_only],
        }


def _evidence_for(graph: DependencyGraph, object_id: str) -> list[str]:
    """A short, human-readable chain per path, for a reader who asks "why does this say that?"."""
    lines: list[str] = []
    for chain in graph.paths_to(object_id, limit=_EVIDENCE_LIMIT):
        lines.append(" -> ".join(f"{edge.source} ({edge.edge_type})" for edge in chain)
                     + f" -> {object_id}")
    return lines


def blind_spots(graph: DependencyGraph, changed_object_ids: Iterable[str]) -> BlindSpotReport:
    """Of ``changed_object_ids``, which ones a default-page render comparison cannot see change.

    Two independent checks, not mutually exclusive - an object can carry both facts at once:

    * ``bookmark_only`` - every ``EDGE_DIRECT_REPORT`` edge into the object has
      ``evidence["role"] == "bookmark"`` (and there is at least one such edge).
    * ``field_parameter_only`` - the object is one of a field parameter's ``NAMEOF(...)``
      targets (``EDGE_FIELD_PARAMETER``) and has no ``EDGE_DIRECT_REPORT`` edge whose role is
      anything other than ``bookmark``.

    An object reachable through a real visual, filter, sort, tooltip or drill is flagged by
    neither - the render comparison's default-page export does exercise that state.
    """
    report = BlindSpotReport()
    incoming_direct = graph.incoming((EDGE_DIRECT_REPORT,))
    field_parameter_targets = graph.targets_of(EDGE_FIELD_PARAMETER)

    for object_id in sorted(set(changed_object_ids)):
        direct_edges = incoming_direct.get(object_id, [])
        roles = {edge.evidence.get("role") for edge in direct_edges}
        has_non_bookmark_reference = bool(roles - {ROLE_BOOKMARK})

        if direct_edges and not has_non_bookmark_reference:
            report.bookmark_only.append(
                BlindSpot(object_id, "bookmark_only", _evidence_for(graph, object_id)))

        if object_id in field_parameter_targets and not has_non_bookmark_reference:
            report.field_parameter_only.append(
                BlindSpot(object_id, "field_parameter_only", _evidence_for(graph, object_id)))

    return report
