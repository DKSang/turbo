"""Normalized report objects - Phase C's domain model.

The whole point of Phase C is that these types carry no trace of which serialization format
they came from. `report_inventory.json` is built from them, and Phase D onwards reads only
that, so a report exported as PBIR-Legacy and the same report exported as enhanced PBIR must
produce equal objects here.

One thing every reference keeps is its evidence: which page, which visual, which file, and
what part of that file it was found in. A finding that says a column is used is worth little
if nobody can check where.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

# Where in a report a reference was found. Phase D treats every one of these as a direct
# report reference, but the distinction survives into the evidence so a reader can tell a
# field shown in a chart from one that only sits in a filter card.
ROLE_VISUAL_FIELD = "visual_field"
ROLE_FILTER = "filter"
ROLE_SORT = "sort"
ROLE_CONDITIONAL_FORMAT = "conditional_format"
ROLE_TOOLTIP = "tooltip"
ROLE_DRILL = "drill"
#: A field a bookmark restores. Bookmarks carry the full visual state they were saved with, so a
#: column can be referenced there and nowhere else - and it is then invisible to a render comparison
#: too, because a bookmark only fires when someone clicks it. Measured on the customer's reports: one
#: field on `plan_cleanup`'s removal list is referenced only here.
ROLE_BOOKMARK = "bookmark"

FILTER_LEVEL_REPORT = "report"
FILTER_LEVEL_PAGE = "page"
FILTER_LEVEL_VISUAL = "visual"

# The projection well a field sits in: Category, Y, Values, Rows, Legend, Tooltips and so on.
# `role` above says *where in the file* a reference was found; the well says *what the visual
# does with it*, and no amount of reading `role` recovers it. The distinction is what makes
# report performance analysable at all: a column in `Values` on a matrix is a serialised
# column in every row of the result, and a column in `Tooltips` is a query that fires on hover
# rather than on page open. Both are `visual_field` today.
#
# Empty is a real value, not a gap. Sorting, conditional formatting, tooltip configuration and
# filter cards genuinely have no well, and the blind walk that finds them is correct to leave
# this empty rather than invent one.
WELL_NONE = ""


@dataclass(frozen=True)
class Evidence:
    """Where a reference came from. Frozen so it can key a set."""
    page_id: str = ""
    visual_id: str = ""
    source_path: str = ""
    role: str = ROLE_VISUAL_FIELD

    def to_dict(self) -> dict[str, Any]:
        return {
            "page_id": self.page_id,
            "visual_id": self.visual_id,
            "source_path": self.source_path,
            "role": self.role,
        }


@dataclass
class Reference:
    """One model object a report points at."""
    object_type: str          # column | measure | hierarchy_level | unknown
    table: str
    name: str
    aggregation: str = ""
    evidence: Evidence = field(default_factory=Evidence)
    resolved: bool = True
    reason: str = ""          # why it is unresolved, when it is
    # Schema 1.1. Empty / -1 mean "not in a projection well", which is the correct answer
    # for a sort, a conditional format or a filter card - not a missing value.
    well: str = WELL_NONE
    well_ordinal: int = -1
    query_ref: str = ""

    @property
    def qualified(self) -> str:
        return f"{self.table}[{self.name}]" if self.table else f"[{self.name}]"

    @property
    def identity(self) -> tuple[str, str, str]:
        return (self.object_type, self.table, self.name)

    @property
    def dedupe_key(self) -> tuple[str, str, str, str, str]:
        """Identity for collapsing repeats **within one visual**.

        The well is part of it, and that fixes a bug rather than adding a feature. One column
        legitimately appears in two wells of the same visual - a field used as `Category` and
        again in `Tooltips` - and keying on identity alone silently dropped the second. The
        field then looked like one use where the visual makes two, and the tooltip well, the
        one that fires on hover, was the copy that disappeared.
        """
        return (*self.identity, self.aggregation, self.well)

    @property
    def in_projection(self) -> bool:
        return self.well != WELL_NONE

    def to_dict(self) -> dict[str, Any]:
        return {
            "object_type": self.object_type,
            "table": self.table,
            "name": self.name,
            "qualified": self.qualified,
            "aggregation": self.aggregation,
            "resolved": self.resolved,
            "reason": self.reason,
            "well": self.well,
            "well_ordinal": self.well_ordinal,
            "query_ref": self.query_ref,
            "source": self.evidence.to_dict(),
        }


@dataclass
class Filter:
    """A filter card, at report, page or visual level."""
    name: str
    level: str
    filter_type: str = ""
    hidden: bool = False
    references: list[Reference] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "level": self.level,
            "filter_type": self.filter_type,
            "hidden": self.hidden,
            "references": [r.to_dict() for r in self.references],
        }


@dataclass
class Visual:
    id: str
    visual_type: str = ""
    title: str = ""
    page_id: str = ""
    x: float = 0
    y: float = 0
    z: float = 0
    width: float = 0
    height: float = 0
    source_path: str = ""
    references: list[Reference] = field(default_factory=list)
    filters: list[Filter] = field(default_factory=list)

    @property
    def is_slicer(self) -> bool:
        return self.visual_type in {"slicer", "advancedSlicerVisual"}

    @property
    def is_data_visual(self) -> bool:
        """Shapes, textboxes and images carry no model reference at all.

        Kept as it was, deliberately. It is a proxy - a visual with only a filter card and no
        projection satisfies it - and several artifacts and tests are already written against
        the count it produces. :attr:`fires_query` is the precise question and the one report
        cost is computed from; changing this one would have silently moved a published number.
        """
        return bool(self.references) or bool(self.filters)

    @property
    def projection_references(self) -> list[Reference]:
        """Fields the visual actually plots, as opposed to sorts or formats by."""
        return [r for r in self.references if r.in_projection]

    @property
    def fires_query(self) -> bool:
        """Whether opening the page makes this visual ask the model something.

        A visual with a field in any projection well sends at least one DAX query when its
        page opens. A shape, a textbox and an image send none. That is the mechanism report
        cost rests on, and it is why the well had to be parsed before the cost could be
        counted: before schema 1.1 a sort-only reference was indistinguishable from a plotted
        one, so every count was an upper bound with no way to tighten it.
        """
        return bool(self.projection_references)

    @property
    def wells(self) -> dict[str, int]:
        """Field count per well, e.g. ``{"Category": 1, "Values": 15}``."""
        out: dict[str, int] = {}
        for reference in self.projection_references:
            out[reference.well] = out.get(reference.well, 0) + 1
        return dict(sorted(out.items()))

    @property
    def all_references(self) -> list[Reference]:
        return self.references + [r for f in self.filters for r in f.references]

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "type": self.visual_type,
            "title": self.title,
            "is_slicer": self.is_slicer,
            "fires_query": self.fires_query,
            "wells": self.wells,
            "position": {"x": self.x, "y": self.y, "z": self.z,
                         "width": self.width, "height": self.height},
            "source_path": self.source_path,
            "references": [r.to_dict() for r in self.references],
            "filters": [f.to_dict() for f in self.filters],
        }


@dataclass
class Page:
    id: str
    name: str = ""
    display_name: str = ""
    ordinal: int = 0
    hidden: bool = False
    width: float = 0
    height: float = 0
    source_path: str = ""
    visuals: list[Visual] = field(default_factory=list)
    filters: list[Filter] = field(default_factory=list)

    @property
    def all_references(self) -> list[Reference]:
        return ([r for v in self.visuals for r in v.all_references]
                + [r for f in self.filters for r in f.references])

    @property
    def query_visuals(self) -> list[Visual]:
        return [v for v in self.visuals if v.fires_query]

    @property
    def query_count(self) -> int:
        """Queries this page fires when it opens, counted as one per plotting visual.

        A **lower bound**, and the docstring says so because the number will be quoted. One
        visual can issue more than one query - a matrix with subtotals, a chart with a
        secondary axis, a visual with its own visual-level filter - so the true count is at
        least this. It is not an estimate of CU: it is a count of requests, tied to capacity
        cost by mechanism rather than by a coefficient we would have to invent.
        """
        return len(self.query_visuals)

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "display_name": self.display_name,
            "ordinal": self.ordinal,
            "hidden": self.hidden,
            "query_count": self.query_count,
            "size": {"width": self.width, "height": self.height},
            "source_path": self.source_path,
            "visuals": [v.to_dict() for v in self.visuals],
            "filters": [f.to_dict() for f in self.filters],
        }


@dataclass
class Bookmark:
    name: str
    display_name: str = ""
    source_path: str = ""
    #: The fields the bookmark restores. Empty until this was added; a bookmark used to carry its
    #: name and its path and nothing about what it points at, so `used_fields` could not see it.
    references: list["Reference"] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {"name": self.name, "display_name": self.display_name,
                "source_path": self.source_path,
                "references": [r.to_dict() for r in self.references]}


@dataclass
class ParseWarning:
    code: str
    message: str
    source_path: str = ""


@dataclass
class ReportInventory:
    """The normalized report - the contract Phase D consumes."""

    pbir_format: str = ""             # PBIR | PBIR-Legacy
    extraction_method: str = ""
    root: str = ""
    name: str = ""
    binding_kind: str = ""            # byPath | byConnection
    binding_value: str = ""
    semantic_model_id: str = ""
    semantic_model_name: str = ""
    active_page: str = ""
    pages: list[Page] = field(default_factory=list)
    report_filters: list[Filter] = field(default_factory=list)
    bookmarks: list[Bookmark] = field(default_factory=list)
    static_resources: list[str] = field(default_factory=list)
    warnings: list[ParseWarning] = field(default_factory=list)

    @property
    def all_visuals(self) -> list[Visual]:
        return [v for p in self.pages for v in p.visuals]

    @property
    def all_references(self) -> list[Reference]:
        # Bookmarks included. A field referenced only by a bookmark is a field a report uses, and
        # leaving it out made it look unreferenced to every consumer of `used_fields` - which is the
        # set `plan_cleanup` decides removals from.
        return ([r for p in self.pages for r in p.all_references]
                + [r for f in self.report_filters for r in f.references]
                + [r for b in self.bookmarks for r in b.references])

    @property
    def used_fields(self) -> set[str]:
        return {r.qualified for r in self.all_references if r.resolved}

    def counts(self) -> dict[str, int]:
        visuals = self.all_visuals
        references = self.all_references
        return {
            "pages": len(self.pages),
            "hidden_pages": sum(1 for p in self.pages if p.hidden),
            "visuals": len(visuals),
            "data_visuals": sum(1 for v in visuals if v.is_data_visual),
            "query_visuals": sum(1 for v in visuals if v.fires_query),
            "page_open_queries": sum(p.query_count for p in self.pages),
            "slicers": sum(1 for v in visuals if v.is_slicer),
            "distinct_visual_types": len({v.visual_type for v in visuals if v.visual_type}),
            "filters": (len(self.report_filters)
                        + sum(len(p.filters) for p in self.pages)
                        + sum(len(v.filters) for v in visuals)),
            "bookmarks": len(self.bookmarks),
            "model_references": len(references),
            "distinct_model_references": len({r.identity for r in references}),
            "unresolved_references": sum(1 for r in references if not r.resolved),
        }

    def warn(self, code: str, message: str, source_path: str = "") -> None:
        self.warnings.append(ParseWarning(code, message, source_path))
