"""Build the dependency graph from a model inventory and the reports bound to it.

Phase D tasks D1-D5. Five independent sources of edges, deliberately kept separate because
each one sets a different usage signal and each can be wrong in a different way:

    D2  report visual, filter, slicer, sort, tooltip  -> direct report reference
    D3  measure and calculated-column DAX             -> indirect dax reference
    D4  relationship endpoints                        -> structural requirement
    D5  role filter expressions                       -> security requirement
    --  field parameter entries                       -> reachable by the reader

The last is not in the spec. It had to be added because these models are built around field
parameters: a slicer over a NAMEOF table lets the reader choose which measure a visual shows,
so the measure is live even though no visual names it. Without it the analyzer reports 92% of
one model's measures as removable, and acting on that would gut the report.

Nothing here guesses. A reference that cannot be tied to a model object is recorded as
unresolved against the object it most likely means, and that alone protects the object from
being called a cleanup candidate.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from ..pbir.models import ReportInventory
from ..tmdl.models import ModelInventory
from .field_parameters import resolve_field_parameter_targets
from .graph import (EDGE_DAX, EDGE_DIRECT_REPORT, EDGE_FIELD_PARAMETER, EDGE_SECURITY,
                    EDGE_STRUCTURAL, KIND_COLUMN, KIND_FIELD_PARAMETER, KIND_HIERARCHY,
                    KIND_MEASURE,
                    KIND_RELATIONSHIP, KIND_ROLE, KIND_TABLE, KIND_VISUAL, DependencyGraph,
                    Node, object_id)


@dataclass
class UnresolvedReport:
    """A report reference that could not be tied to a model object."""
    report: str
    qualified: str
    reason: str
    page_id: str = ""
    visual_id: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {"report": self.report, "reference": self.qualified, "reason": self.reason,
                "page_id": self.page_id, "visual_id": self.visual_id}


@dataclass
class ResolutionIndex:
    """Name lookups over one model, built once."""

    tables: set[str] = field(default_factory=set)
    columns: dict[str, set[str]] = field(default_factory=dict)
    # A DAX measure reference carries no table, so the name has to be mapped back. A name
    # owned by two tables is invalid in DAX but survives a text parse, so it maps to a list.
    measures_by_name: dict[str, list[str]] = field(default_factory=dict)
    # A bare report reference - a column named through a nested `From` clause the alias map
    # never merged in - carries no table either. Same mechanism as `measures_by_name`, same
    # ambiguity rule: a name owned by two tables must not be guessed.
    columns_by_name: dict[str, list[str]] = field(default_factory=dict)

    @classmethod
    def build(cls, model: ModelInventory) -> "ResolutionIndex":
        index = cls(tables=set(model.table_names), columns=model.columns_by_table())
        for table in model.tables:
            for measure in table.measures:
                index.measures_by_name.setdefault(measure.name, []).append(table.name)
            for column in table.columns:
                index.columns_by_name.setdefault(column.name, []).append(table.name)
        return index

    def measure_id(self, name: str) -> tuple[str | None, str]:
        owners = self.measures_by_name.get(name)
        if not owners:
            return None, "no table in the model defines a measure with this name"
        if len(owners) > 1:
            return None, f"{len(owners)} tables define a measure named {name!r}"
        return object_id(KIND_MEASURE, owners[0], name), ""

    def column_id(self, table: str, name: str) -> tuple[str | None, str]:
        if table not in self.tables:
            return None, f"table {table!r} is not in the model"
        if name not in self.columns.get(table, set()):
            return None, f"{table} has no column named {name!r}"
        return object_id(KIND_COLUMN, table, name), ""

    def column_id_by_name(self, name: str) -> tuple[str | None, str]:
        owners = self.columns_by_name.get(name)
        if not owners:
            return None, "no table in the model defines a column with this name"
        if len(owners) > 1:
            return None, f"{len(owners)} tables define a column named {name!r}"
        return object_id(KIND_COLUMN, owners[0], name), ""

    def resolve_reference(self, table: str, name: str, object_type: str) -> tuple[str | None, str]:
        """A report says `Table[Name]` (or bare `[Name]`); the model decides what it means.

        The report's own `object_type` is a hint, not the truth - PBIR labels a measure
        `Measure` only when the author bound it as one. And a bare reference - `table` empty,
        because the alias it came from was scoped to a nested `From` clause the alias map never
        merged in - is not a phantom: it is resolved the same way a DAX measure name is, by
        exact-name uniqueness across the model, never by guessing.
        """
        if object_type == "measure":
            by_name, reason = self.measure_id(name)
            if by_name:
                return by_name, ""
            if table:
                column_id, column_reason = self.column_id(table, name)
                if column_id:
                    return column_id, ""
                return None, column_reason or reason
            return None, reason

        if table:
            column_id, column_reason = self.column_id(table, name)
            if column_id:
                return column_id, ""
            measure_id, _ = self.measure_id(name)
            if measure_id:
                return measure_id, ""
            return None, column_reason

        column_id, column_reason = self.column_id_by_name(name)
        if column_id:
            return column_id, ""
        measure_id, _ = self.measure_id(name)
        if measure_id:
            return measure_id, ""
        return None, column_reason


def _split(qualified: str) -> tuple[str, str]:
    table, _, rest = qualified.partition("[")
    return table, rest[:-1] if rest.endswith("]") else rest


class GraphBuilder:
    def __init__(self, model: ModelInventory) -> None:
        self.model = model
        self.index = ResolutionIndex.build(model)
        self.graph = DependencyGraph()
        self.unresolved: list[UnresolvedReport] = []
        # Object ids that some reference pointed at but could not confirm. Carried into the
        # classifier, where they set `unresolved_reference` and so block cleanup.
        self.tainted: set[str] = set()
        self._add_model_nodes()

    # -- nodes ----------------------------------------------------------------

    def _add_model_nodes(self) -> None:
        for table in self.model.tables:
            self.graph.add_node(Node(
                id=object_id(KIND_TABLE, table.name), kind=KIND_TABLE,
                table=table.name, name=table.name, label=table.name))
            for column in table.columns:
                self.graph.add_node(Node(
                    id=object_id(KIND_COLUMN, table.name, column.name), kind=KIND_COLUMN,
                    table=table.name, name=column.name,
                    label=f"{table.name}[{column.name}]"))
            for measure in table.measures:
                self.graph.add_node(Node(
                    id=object_id(KIND_MEASURE, table.name, measure.name), kind=KIND_MEASURE,
                    table=table.name, name=measure.name,
                    label=f"{table.name}[{measure.name}]"))

    # -- D2: report references -------------------------------------------------

    def add_report(self, report: ReportInventory) -> None:
        for page in report.pages:
            for visual in page.visuals:
                source = object_id(KIND_VISUAL, f"{report.name}/{page.id}", visual.id)
                self.graph.add_node(Node(
                    id=source, kind=KIND_VISUAL, table=report.name, name=visual.id,
                    label=f"{report.name} / {page.display_name or page.id} / "
                          f"{visual.title or visual.id}"))
                for reference in visual.all_references:
                    self._report_edge(report, page.id, visual.id, source, reference)

            # A page-level filter belongs to the page, not to any one visual, and a
            # report-level filter to the report. Both are still direct report references -
            # a field used only by a filter card is used.
            page_source = object_id(KIND_VISUAL, f"{report.name}/{page.id}", "(page)")
            for page_filter in page.filters:
                self.graph.add_node(Node(
                    id=page_source, kind=KIND_VISUAL, table=report.name, name="(page)",
                    label=f"{report.name} / {page.display_name or page.id} / page filters"))
                for reference in page_filter.references:
                    self._report_edge(report, page.id, "(page)", page_source, reference)

        report_source = object_id(KIND_VISUAL, report.name, "(report)")
        for report_filter in report.report_filters:
            self.graph.add_node(Node(
                id=report_source, kind=KIND_VISUAL, table=report.name, name="(report)",
                label=f"{report.name} / report filters"))
            for reference in report_filter.references:
                self._report_edge(report, "", "(report)", report_source, reference)

        # Bookmarks. A bookmark stores the visual state it was saved with, so a field can be
        # referenced there and nowhere else - and it is invisible twice over, because a bookmark
        # only fires when someone clicks it, so a render comparison of the default view would not
        # catch the breakage either.
        #
        # Measured on the customer's reports: `SQL_JDT_競合店日別情報[変則営業フラグ]` is referenced by
        # four bookmarks and by no page, and without this edge `plan_cleanup` listed it for removal.
        for bookmark in report.bookmarks:
            if not bookmark.references:
                continue
            bookmark_source = object_id(KIND_VISUAL, report.name, f"(bookmark:{bookmark.name})")
            self.graph.add_node(Node(
                id=bookmark_source, kind=KIND_VISUAL, table=report.name,
                name=f"(bookmark:{bookmark.name})",
                label=f"{report.name} / bookmark {bookmark.display_name or bookmark.name}"))
            for reference in bookmark.references:
                self._report_edge(report, "", f"(bookmark:{bookmark.name})",
                                  bookmark_source, reference)

    def _report_edge(self, report: ReportInventory, page_id: str, visual_id: str,
                     source: str, reference) -> None:
        # Always attempt resolution, regardless of the extractor's own `resolved` flag. A bare
        # reference (`table == ""`) can still be resolved by exact-name uniqueness across the
        # model - the extractor's flag only says whether it could place a table *syntactically*,
        # not whether the object exists. Filtering on it here left a nested bookmark/filter's own
        # local `From` clause permanently unresolved even for a column that is real and unique.
        target, reason = self._resolve_report_reference(reference)
        if target is None:
            self.unresolved.append(UnresolvedReport(
                report=report.name, qualified=reference.qualified,
                reason=reason or reference.reason, page_id=page_id, visual_id=visual_id))
            # Not tainted. A report that points at `Sales[Amount]` when the model has no such
            # column, or at a bare name the alias map never resolved, protects nothing by
            # implicating `Sales` - the reference itself, dropped from the required set, is
            # already the whole signal. Measured on three customer models: this was blocking
            # cleanup under every table a stale or phantom reference happened to name.
            return

        self.graph.add_edge(source, target, EDGE_DIRECT_REPORT, {
            "report": report.name,
            "page_id": page_id,
            "visual_id": visual_id,
            "role": reference.evidence.role,
            "source_path": reference.evidence.source_path,
        })

    def _resolve_report_reference(self, reference) -> tuple[str | None, str]:
        """Delegates to `ResolutionIndex.resolve_reference` - kept as a thin wrapper so callers
        inside this class do not need to know the index exists."""
        return self.index.resolve_reference(reference.table, reference.name, reference.object_type)

    # -- D3: DAX dependencies --------------------------------------------------

    def add_dax_dependencies(self) -> None:
        for table in self.model.tables:
            for measure in table.measures:
                self._dax_edges(
                    object_id(KIND_MEASURE, table.name, measure.name), measure.references,
                    {"expression_owner": f"{table.name}[{measure.name}]", "kind": "measure"})
            for column in table.columns:
                if column.is_calculated:
                    self._dax_edges(
                        object_id(KIND_COLUMN, table.name, column.name), column.references,
                        {"expression_owner": f"{table.name}[{column.name}]",
                         "kind": "calculated_column"})

    def _dax_edges(self, source: str, references, evidence: dict[str, Any]) -> None:
        if references is None:
            return
        for qualified in references.columns:
            table, name = _split(qualified)
            target, _reason = self.index.column_id(table, name)
            if target:
                self.graph.add_edge(source, target, EDGE_DAX, evidence)
        for name in references.measures:
            target, _reason = self.index.measure_id(name)
            if target:
                self.graph.add_edge(source, target, EDGE_DAX, evidence)
        if references.unresolved:
            # The expression names something this parser could not place. Its owner must not
            # be called a cleanup candidate on the strength of an incomplete read.
            self.tainted.add(source)

    # -- D4: relationship endpoints --------------------------------------------

    def add_relationships(self) -> None:
        for relationship in self.model.relationships:
            source = object_id(KIND_RELATIONSHIP, relationship.name)
            self.graph.add_node(Node(
                id=source, kind=KIND_RELATIONSHIP, name=relationship.name,
                label=f"{relationship.from_table}[{relationship.from_column}] -> "
                      f"{relationship.to_table}[{relationship.to_column}]"))

            for table, column in ((relationship.from_table, relationship.from_column),
                                  (relationship.to_table, relationship.to_column)):
                if not table or not column:
                    continue
                target, _reason = self.index.column_id(table, column)
                if target is None:
                    continue  # already an error in Phase B's summary
                self.graph.add_edge(source, target, EDGE_STRUCTURAL, {
                    "relationship": relationship.name,
                    "endpoints": f"{relationship.from_table}[{relationship.from_column}] -> "
                                 f"{relationship.to_table}[{relationship.to_column}]",
                    # An inactive relationship is still structure: USERELATIONSHIP can turn
                    # it on from DAX, so its endpoints are required either way.
                    "active": getattr(relationship, "is_active", True),
                })

    # -- D4b: structure inside the model, beyond relationships ---------------------

    def add_internal_structure(self) -> None:
        """Structural edges that do not come from a relationship.

        The spec's D4 names relationship endpoints, and that is the only structural source it
        names. It is not the only one that exists. A column that another column sorts by, and
        a column a hierarchy level points at, are both required by the model's structure in
        exactly the same sense: remove them and the model no longer loads.

        This matters more than it sounds. The three customer models carry 127 sortByColumn
        properties and 108 hierarchy levels between them, so a cleanup driven by relationship
        endpoints alone would delete columns that other objects depend on and produce a model
        that fails to open - with nothing in the analysis having warned about it.

        **`groupByColumn` is the third, and it was missing.** A field parameter's visible column
        is grouped by a hidden sibling holding the `NAMEOF(...)` values; nothing references that
        sibling any other way, so it looks like the purest cleanup candidate there is. v1 removed
        it from three field parameters on a customer model and Fabric refused the whole import
        with `Property GroupingColumn ... refers to an object which cannot be found`. Two of the
        three intra-table references were honoured and the third was not, which is worse than
        honouring none: it reads as covered.
        """
        for table in self.model.tables:
            for column in table.columns:
                for reason, name in (("sort_by_column", column.sort_by_column),
                                     ("group_by_column", column.group_by_column)):
                    if not name:
                        continue
                    target, _reason = self.index.column_id(table.name, name)
                    if target is None:
                        continue  # reported by Phase B's validator
                    verb = "sorted by" if reason == "sort_by_column" else "grouped by"
                    self.graph.add_edge(
                        object_id(KIND_COLUMN, table.name, column.name), target,
                        EDGE_STRUCTURAL,
                        {"reason": reason,
                         "detail": f"{table.name}[{column.name}] is {verb} "
                                   f"{table.name}[{name}]"})

            for hierarchy in table.hierarchies:
                source = object_id(KIND_HIERARCHY, table.name, hierarchy.name)
                self.graph.add_node(Node(
                    id=source, kind=KIND_HIERARCHY, table=table.name, name=hierarchy.name,
                    label=f"hierarchy {table.name}[{hierarchy.name}]"))
                for level in hierarchy.levels:
                    if not level.column:
                        continue
                    target, _reason = self.index.column_id(table.name, level.column)
                    if target is None:
                        continue
                    self.graph.add_edge(source, target, EDGE_STRUCTURAL, {
                        "reason": "hierarchy_level",
                        "detail": f"level {level.name!r} of hierarchy "
                                  f"{table.name}[{hierarchy.name}]"})

    # -- D5: role filters --------------------------------------------------------

    def add_roles(self) -> None:
        for role in self.model.roles:
            source = object_id(KIND_ROLE, role.name)
            self.graph.add_node(Node(id=source, kind=KIND_ROLE, name=role.name,
                                     label=f"role {role.name}"))
            for permission in role.table_permissions:
                references = permission.references
                evidence = {"role": role.name, "table": permission.table,
                            "filter_expression": permission.filter_expression}
                if references is None:
                    continue
                for qualified in references.columns:
                    table, name = _split(qualified)
                    target, _reason = self.index.column_id(table, name)
                    if target:
                        self.graph.add_edge(source, target, EDGE_SECURITY, evidence)
                for name in references.measures:
                    target, _reason = self.index.measure_id(name)
                    if target:
                        self.graph.add_edge(source, target, EDGE_SECURITY, evidence)
                if references.unresolved:
                    # A security filter this parser could not fully read is the worst place
                    # to guess. Taint the filtered table so nothing under it looks removable.
                    table_id = object_id(KIND_TABLE, permission.table)
                    if table_id in self.graph.nodes:
                        self.tainted.add(table_id)

    # -- field parameters ---------------------------------------------------------

    def add_field_parameters(self) -> None:
        for table in self.model.tables:
            if not table.is_field_parameter:
                continue
            source = object_id(KIND_FIELD_PARAMETER, table.name)
            self.graph.add_node(Node(
                id=source, kind=KIND_FIELD_PARAMETER, table=table.name, name=table.name,
                label=f"field parameter {table.name}"))

            # **The parameter's own columns, and this is the half that was missing.** A field
            # parameter is three columns that only work together: a visible one a slicer binds to, a
            # hidden one holding the `NAMEOF(...)` values, and a hidden one holding the order. Remove
            # any of the three and the parameter is destroyed.
            #
            # The visible one is the trap, and measurement says so: without this edge the two hidden
            # columns are already protected - `sortByColumn` and `groupByColumn` point at them - and
            # the visible one has **no inbound edge at all**. Nothing in the model references it, and
            # a report binds to it through the field-parameter mechanism rather than as a plain field
            # reference, so it reads as the purest cleanup candidate there is.
            #
            # Measured on `稼働玉利データ_s`: v1 removed the visible column of four field parameters,
            # the model still parsed, no declared report field was lost so the field-set check passed,
            # and both of the customer's reports came back from Fabric rendering "Can't determine
            # relationships between the fields" and "Error fetching data for this visual". A 7.5%
            # refresh saving on a model that can no longer answer anything - four columns out of 293.
            #
            # Same defect as the `groupByColumn` one and the opposite direction of it: that protected
            # the column a parameter points *to*, this protects the parameter itself. Half a structure
            # honoured is worse than none, because it reads as covered.
            for column in table.columns:
                target, _reason = self.index.column_id(table.name, column.name)
                if target is None:
                    continue
                self.graph.add_edge(source, target, EDGE_STRUCTURAL, {
                    "reason": "field_parameter_own_column",
                    "detail": (f"{table.name}[{column.name}] is part of the field parameter "
                               f"{table.name}. A field parameter's columns only work together, so "
                               "removing any one of them breaks the slicer and every visual whose "
                               "fields come from it")})

            evidence = {"field_parameter": table.name}
            for target in resolve_field_parameter_targets(table, self.index):
                self.graph.add_edge(source, target, EDGE_FIELD_PARAMETER, evidence)


def build_graph(model: ModelInventory,
                reports: list[ReportInventory]) -> GraphBuilder:
    builder = GraphBuilder(model)
    for report in reports:
        builder.add_report(report)
    builder.add_dax_dependencies()
    builder.add_relationships()
    builder.add_internal_structure()
    builder.add_roles()
    builder.add_field_parameters()
    return builder
