"""Map a parsed TMDL tree onto the normalized inventory, then serialize it.

Phase B task B3. Two responsibilities, deliberately in one place because they
share the schema conventions:

* build a `ModelInventory` from `ParsedDocument`s, reporting anything not
  understood instead of dropping it;
* serialize that inventory to the versioned `model_inventory.json` shape.

The reporting half is the important part. Every property and child block the
mapper uses is marked consumed; whatever remains is emitted as an
`unsupported_construct` warning naming the file and line. That way a TMDL feature
this parser has never seen shows up in `parse_summary.json` rather than silently
disappearing from the inventory.
"""
from __future__ import annotations

from typing import Any

from .dax import DaxReferences, ResolutionContext, extract_references
from .models import (
    Annotation,
    Column,
    Culture,
    Hierarchy,
    Level,
    Measure,
    ModelInventory,
    NamedExpression,
    ParseWarning,
    Partition,
    PartitionSource,
    Perspective,
    PerspectiveTable,
    Relationship,
    Role,
    Table,
    TablePermission,
)
from .parser import Node, ParsedDocument, split_qualified_name, unquote_identifier
from .reader import ModelSource

# 1.1 added `references` to every entry under roles[].table_permissions. Until then
# extraction covered measures and calculated columns only, which left a column referenced
# solely by an RLS filter looking unused.
SCHEMA_VERSION = "1.2"

# Properties present on nearly every TMDL object that carry no analytical value.
# Properties looked at and deliberately left out of the inventory, as opposed to properties
# nobody has mapped yet - those still raise `unsupported_property`. `isNameInferred` says a
# calculated-table column took its name from the DAX expression instead of an explicit
# setting; it appears on every such column and tells later phases nothing, so warning about
# it would only teach people to skim past warnings.
_NOISE_PROPS = ("changedProperty", "extendedProperty", "queryGroup", "isNameInferred")


def _annotations(node: Node) -> list[Annotation]:
    return sorted(
        (Annotation(name=child.name, value=child.expression or None)
         for child in node.take_children("annotation")),
        key=lambda a: a.name,
    )


def _identifier(value: str | None) -> str | None:
    """Strip the quoting TMDL puts around a name that needs it.

    `sortByColumn: 'Sales Order'` names the column `Sales Order`, not `'Sales Order'`. Any
    property whose value is an object name has to go through this, or the name never matches
    the object it points at.
    """
    if value is None:
        return None
    stripped = value.strip()
    return unquote_identifier(stripped) if stripped else None


def _int_or_none(value: str | None) -> int | None:
    if value is None:
        return None
    try:
        return int(value.strip())
    except (TypeError, ValueError):
        return None


class Normalizer:
    """Builds one `ModelInventory` from the documents of one semantic model."""

    def __init__(self) -> None:
        self.inventory = ModelInventory()

    # -- public ---------------------------------------------------------------

    def build(self, source: ModelSource,
              documents: list[ParsedDocument]) -> ModelInventory:
        for document in documents:
            if not document.ok:
                continue
            for root in self._roots_of(document):
                self._dispatch(root, document.source_path)

        self._attach_dax_references()
        self._sort()
        self._report_unconsumed(documents)
        return self.inventory

    # -- dispatch -------------------------------------------------------------

    def _roots_of(self, document: ParsedDocument) -> list[Node]:
        """Unwrap a `createOrReplace` wrapper, as portal-scripted TMDL uses one."""
        roots: list[Node] = []
        for node in document.roots:
            if node.keyword == "createOrReplace":
                node.consumed = True
                roots.extend(node.children)
            else:
                roots.append(node)
        return roots

    def _dispatch(self, node: Node, source_path: str) -> None:
        handler = {
            "database": self._database,
            "model": self._model,
            "table": self._table,
            "relationship": self._relationship,
            "expression": self._expression,
            "role": self._role,
            "perspective": self._perspective,
            # Fabric's serializer writes `cultureInfo`, the portal and the docs write
            # `culture`. Both are the same object, and a model exported over the REST API
            # uses the first - so accepting only `culture` loses every culture in production
            # data while looking fine against hand-written fixtures.
            "culture": self._culture,
            "cultureInfo": self._culture,
            "ref": self._ref,
            "annotation": self._root_annotation,
        }.get(node.keyword)

        if handler is None:
            return  # left unconsumed, reported by _report_unconsumed
        node.consumed = True
        handler(node, source_path)

    # -- model-level ----------------------------------------------------------

    def _database(self, node: Node, source_path: str) -> None:
        header = self.inventory.model
        header.compatibility_level = node.take_prop("compatibilityLevel")
        header.database_name = node.name or header.database_name
        node.take_props(*_NOISE_PROPS)

    def _model(self, node: Node, source_path: str) -> None:
        header = self.inventory.model
        header.name = node.name or header.name
        header.source_path = source_path
        header.culture = node.take_prop("culture")
        header.default_mode = node.take_prop("defaultMode")
        header.default_power_bi_data_source_version = node.take_prop(
            "defaultPowerBIDataSourceVersion")
        header.description = node.description or node.take_prop("description")
        header.annotations = _annotations(node)
        node.take_props(*_NOISE_PROPS, "culture", "collation", "sourceQueryCulture",
                        "discourageImplicitMeasures")

        for child in node.take_children("ref"):
            self._ref(child, source_path)

        # A single-document model nests everything inside the model block.
        for keyword in ("table", "relationship", "expression", "role",
                        "perspective", "culture", "cultureInfo"):
            for child in node.take_children(keyword):
                self._dispatch(child, source_path)

    def _root_annotation(self, node: Node, _source_path: str) -> None:
        """An annotation written flush left in model.tmdl belongs to the model.

        Same shape as `_ref`: Fabric's serializer does not indent it under the model block,
        so it arrives as a sibling root. The live example is `PBI_ProTooling`, which Fabric
        adds to the model the moment TMDL View is opened - see docs/01-approach1-manual.md.
        """
        node.consumed = True
        self.inventory.model.annotations.append(
            Annotation(name=node.name, value=node.expression or None))

    def _ref(self, node: Node, _source_path: str) -> None:
        """`ref table Sales` - the keyword-plus-kind form.

        Reachable two ways, and both occur in the wild. Fixtures and portal-scripted TMDL
        indent these under the `model` block, so they arrive as its children; Fabric's own
        serializer writes them flush left, which makes each one a sibling *root* of the
        model block. Handling only the nested form left `referenced_tables` empty for every
        real export, which in turn made both of the validator's table-reference checks
        silently inert on production data while passing on every fixture.

        Refs to a role, perspective or culture are consumed and ignored: those objects are
        already found by discovering their own documents, so recording the pointer as well
        would add nothing.
        """
        node.consumed = True
        # The name half may be quoted (`ref table 'Sales Order'`); the quotes are not part
        # of the name.
        kind, _, name = node.name.partition(" ")
        if kind == "table" and name.strip():
            self.inventory.model.referenced_tables.append(unquote_identifier(name))

    # -- tables ---------------------------------------------------------------

    def _table(self, node: Node, source_path: str) -> None:
        table = Table(
            name=node.name,
            hidden=node.take_flag("isHidden"),
            description=node.description or node.take_prop("description"),
            data_category=node.take_prop("dataCategory"),
            lineage_tag=node.take_prop("lineageTag"),
            is_private=node.take_flag("isPrivate"),
            source_path=source_path,
            annotations=_annotations(node),
        )
        node.take_props(*_NOISE_PROPS, "sourceLineageTag", "excludeFromModelRefresh",
                        "showAsVariationsOnly")

        for child in node.take_children("column"):
            table.columns.append(self._column(child, table.name))
        for child in node.take_children("measure"):
            table.measures.append(self._measure(child, table.name))
        for child in node.take_children("hierarchy"):
            table.hierarchies.append(self._hierarchy(child, table.name))
        for child in node.take_children("partition"):
            table.partitions.append(self._partition(child, table.name))

        self.inventory.tables.append(table)

    def _column(self, node: Node, table: str) -> Column:
        column = Column(
            name=node.name,
            table=table,
            data_type=node.take_prop("dataType"),
            source_column=node.take_prop("sourceColumn"),
            expression=node.expression or None,
            hidden=node.take_flag("isHidden"),
            is_key=node.take_flag("isKey"),
            format_string=node.take_prop("formatString"),
            summarize_by=node.take_prop("summarizeBy"),
            source_provider_type=node.take_prop("sourceProviderType"),
            data_category=node.take_prop("dataCategory"),
            display_folder=node.take_prop("displayFolder"),
            # An identifier, so it arrives quoted whenever it contains a space.
            # Storing the quotes makes the value fail every name lookup - which
            # went unnoticed until something actually looked it up.
            sort_by_column=_identifier(node.take_prop("sortByColumn")),
            # The parser flattens the `relatedColumnDetails` block, so `groupByColumn` arrives as
            # a property of the column rather than a child. It was in `props` all along and
            # nothing read it, which is how a cleanup deleted three field parameters' hidden
            # field columns and left every `groupByColumn` pointing at nothing.
            group_by_column=_identifier(node.take_prop("groupByColumn")),
            description=node.description or node.take_prop("description"),
            lineage_tag=node.take_prop("lineageTag"),
            annotations=_annotations(node),
        )
        node.take_props(*_NOISE_PROPS, "sourceLineageTag", "isNullable",
                        "isAvailableInMdx", "isDataTypeInferred", "isUnique",
                        "isDefaultLabel", "isDefaultImage", "type", "encoding",
                        "keepUniqueRows", "alignment",
                        # The flattened block header itself, whose only payload is the
                        # `groupByColumn` read above.
                        "relatedColumnDetails")
        # A variation is a display concern, not part of the inventory. Taken `deep` because the
        # decision covers the whole block: its isDefault, relationship and defaultHierarchy are
        # deliberately unmapped, not unmapped-yet, and warning about all three on every date
        # column with Auto date/time enabled would only teach people to skim past warnings.
        node.take_children("variation", deep=True)
        return column

    def _measure(self, node: Node, table: str) -> Measure:
        measure = Measure(
            name=node.name,
            table=table,
            expression=node.expression or None,
            format_string=node.take_prop("formatString"),
            hidden=node.take_flag("isHidden"),
            description=node.description or node.take_prop("description"),
            display_folder=node.take_prop("displayFolder"),
            lineage_tag=node.take_prop("lineageTag"),
            annotations=_annotations(node),
        )
        node.take_props(*_NOISE_PROPS, "sourceLineageTag", "dataType",
                        "isSimpleMeasure", "displayName", "kpi")
        node.take_children("detailRowsDefinition")
        node.take_children("changedProperty")
        return measure

    def _hierarchy(self, node: Node, table: str) -> Hierarchy:
        hierarchy = Hierarchy(
            name=node.name,
            table=table,
            hidden=node.take_flag("isHidden"),
            description=node.description or node.take_prop("description"),
            display_folder=node.take_prop("displayFolder"),
            lineage_tag=node.take_prop("lineageTag"),
            annotations=_annotations(node),
        )
        node.take_props(*_NOISE_PROPS, "sourceLineageTag", "hideMembers")

        for child in node.take_children("level"):
            hierarchy.levels.append(Level(
                name=child.name,
                ordinal=_int_or_none(child.take_prop("ordinal")),
                column=_identifier(child.take_prop("column")),
                description=child.description or child.take_prop("description"),
                annotations=_annotations(child),
            ))
            child.take_props(*_NOISE_PROPS, "lineageTag", "sourceLineageTag",
                             "hidden")
        # Levels keep their authored order when an ordinal is absent.
        hierarchy.levels.sort(
            key=lambda level: (level.ordinal is None, level.ordinal or 0, level.name))
        return hierarchy

    def _partition(self, node: Node, table: str) -> Partition:
        partition = Partition(
            name=node.name,
            table=table,
            mode=node.take_prop("mode"),
            description=node.description or node.take_prop("description"),
            annotations=_annotations(node),
        )
        node.take_props(*_NOISE_PROPS, "sourceLineageTag", "lineageTag", "state",
                        "dataView", "retainDataTillForceCalculate")

        source_node = node.take_child("source")
        source = PartitionSource(kind=node.expression or None)
        if source_node is not None:
            source.entity_name = source_node.take_prop("entityName")
            source.schema_name = source_node.take_prop("schemaName")
            source.expression_source = source_node.take_prop("expressionSource")
            # A Power Query partition keeps its M query as the source body.
            source.expression = source_node.expression or None
            if source.kind is None:
                source.kind = source_node.take_prop("type")
            source_node.take_props(*_NOISE_PROPS, "type", "dataSource", "query",
                                   "queryGroup")
        partition.source = source
        return partition

    # -- relationships --------------------------------------------------------

    def _relationship(self, node: Node, source_path: str) -> None:
        from_table, from_column = split_qualified_name(
            node.take_prop("fromColumn") or "")
        to_table, to_column = split_qualified_name(node.take_prop("toColumn") or "")

        self.inventory.relationships.append(Relationship(
            name=node.name,
            from_table=from_table or None,
            from_column=from_column or None,
            to_table=to_table or None,
            to_column=to_column or None,
            from_cardinality=node.take_prop("fromCardinality"),
            to_cardinality=node.take_prop("toCardinality"),
            cross_filtering_behavior=node.take_prop("crossFilteringBehavior"),
            security_filtering_behavior=node.take_prop("securityFilteringBehavior"),
            join_on_date_behavior=node.take_prop("joinOnDateBehavior"),
            rely_on_referential_integrity=node.take_flag(
                "relyOnReferentialIntegrity"),
            is_active=(node.take_prop("isActive", "true") or "true").strip().lower()
            != "false",
            lineage_tag=node.take_prop("lineageTag"),
            source_path=source_path,
            annotations=_annotations(node),
        ))
        node.take_props(*_NOISE_PROPS, "toCardinality", "fromCardinality",
                        "sourceLineageTag")

    # -- expressions ----------------------------------------------------------

    def _expression(self, node: Node, source_path: str) -> None:
        self.inventory.expressions.append(NamedExpression(
            name=node.name,
            kind=node.take_prop("kind"),
            expression=node.expression or None,
            description=node.description or node.take_prop("description"),
            lineage_tag=node.take_prop("lineageTag"),
            query_group=node.take_prop("queryGroup"),
            source_path=source_path,
            annotations=_annotations(node),
        ))
        node.take_props(*_NOISE_PROPS, "sourceLineageTag", "mAttributes")

    # -- security and presentation -------------------------------------------

    def _role(self, node: Node, source_path: str) -> None:
        role = Role(
            name=node.name,
            model_permission=node.take_prop("modelPermission"),
            description=node.description or node.take_prop("description"),
            source_path=source_path,
            annotations=_annotations(node),
        )
        node.take_props(*_NOISE_PROPS, "lineageTag", "sourceLineageTag")

        for child in node.take_children("tablePermission"):
            role.table_permissions.append(TablePermission(
                table=child.name,
                filter_expression=child.expression or None,
                metadata_permission=child.take_prop("metadataPermission"),
                source_line=child.source_line or None,
            ))
            child.take_props(*_NOISE_PROPS)
        role.table_permissions.sort(key=lambda p: p.table)
        # Role membership is a deployment concern, not model metadata.
        node.take_children("memberPermission")
        self.inventory.roles.append(role)

    def _perspective(self, node: Node, source_path: str) -> None:
        perspective = Perspective(
            name=node.name,
            source_path=source_path,
            annotations=_annotations(node),
        )
        node.take_props(*_NOISE_PROPS, "lineageTag", "sourceLineageTag")

        # TMDL spells these `perspectiveTable` / `perspectiveColumn`; the shorter
        # forms are accepted too, since TMSL-converted output uses them.
        table_nodes = node.take_children("perspectiveTable") + node.take_children("table")
        for child in table_nodes:
            entry = PerspectiveTable(name=child.name)
            for keywords, bucket in (
                (("perspectiveColumn", "column"), entry.columns),
                (("perspectiveMeasure", "measure"), entry.measures),
                (("perspectiveHierarchy", "hierarchy"), entry.hierarchies),
            ):
                for keyword in keywords:
                    for item in child.take_children(keyword):
                        bucket.append(item.name)
                        item.take_props(*_NOISE_PROPS)
                bucket.sort()
            child.take_props(*_NOISE_PROPS)
            perspective.tables.append(entry)
        perspective.tables.sort(key=lambda t: t.name)
        self.inventory.perspectives.append(perspective)

    def _culture(self, node: Node, source_path: str) -> None:
        culture = Culture(
            name=node.name,
            source_path=source_path,
            annotations=_annotations(node),
        )
        node.take_props(*_NOISE_PROPS, "lineageTag", "sourceLineageTag")

        translated = 0
        for container in node.take_children("translation"):
            translated += 1 + sum(1 for _ in container.find("object"))
            self._consume_subtree(container)
        for container in node.take_children("object"):
            translated += 1
            self._consume_subtree(container)
        culture.translated_object_count = translated

        # The linguistic-metadata body is a JSON document. It is recorded as
        # present rather than parsed - synonyms are a Q&A concern, not inventory.
        linguistic = node.take_children("linguisticMetadata")
        for container in linguistic:
            container.take_props("contentType")
            self._consume_subtree(container)
        culture.has_linguistic_metadata = bool(linguistic)
        self.inventory.cultures.append(culture)

    @staticmethod
    def _consume_subtree(node: Node) -> None:
        """Mark a node and everything under it as handled."""
        node.consumed = True
        node.consumed_props.update(node.props)
        for child in node.children:
            Normalizer._consume_subtree(child)

    # -- DAX references -------------------------------------------------------

    def _attach_dax_references(self) -> None:
        """Extract references once the whole model is known.

        Deliberately a second pass: resolving `[Name]` needs the full set of table,
        column and measure names, which is only complete after every document has
        been mapped.
        """
        context = ResolutionContext.build(
            tables=self.inventory.table_names,
            columns_by_table=self.inventory.columns_by_table(),
            measures=self.inventory.measure_names,
        )
        for table in self.inventory.tables:
            for measure in table.measures:
                measure.references = extract_references(
                    measure.expression, context, host_table=table.name)
            for column in table.columns:
                if column.is_calculated:
                    column.references = extract_references(
                        column.expression, context, host_table=table.name)

            for partition in table.partitions:
                if partition.source.kind != "calculated":
                    continue
                # No host table: inside a calculated table an unqualified `[Name]` refers to
                # a column of an intermediate result that does not exist in the model, so
                # resolving it against the table being defined would invent a reference.
                # Reporting it unresolved is the honest answer.
                partition.references = extract_references(
                    partition.source.expression, context)

        for role in self.inventory.roles:
            for permission in role.table_permissions:
                # An RLS filter is a row predicate over the table it filters, so that table
                # is the host: an unqualified `[UserID]` inside `tablePermission Users`
                # means `Users[UserID]`, exactly as a calculated column resolves against its
                # own table. Passing None instead would demote every unqualified reference
                # to unresolved, losing the very facts Phase D needs.
                permission.references = extract_references(
                    permission.filter_expression, context, host_table=permission.table)

    # -- ordering and reporting ----------------------------------------------

    def _sort(self) -> None:
        """Deterministic ordering, so the JSON diffs cleanly between runs."""
        inventory = self.inventory
        inventory.model.referenced_tables = sorted(set(inventory.model.referenced_tables))
        inventory.tables.sort(key=lambda t: t.name)
        for table in inventory.tables:
            table.columns.sort(key=lambda c: c.name)
            table.measures.sort(key=lambda m: m.name)
            table.hierarchies.sort(key=lambda h: h.name)
            table.partitions.sort(key=lambda p: p.name)
        inventory.relationships.sort(key=lambda r: (r.name, r.from_table or "",
                                                    r.to_table or ""))
        inventory.expressions.sort(key=lambda e: e.name)
        inventory.roles.sort(key=lambda r: r.name)
        inventory.perspectives.sort(key=lambda p: p.name)
        inventory.cultures.sort(key=lambda c: c.name)

    def _report_unconsumed(self, documents: list[ParsedDocument]) -> None:
        """Warn about every construct nobody mapped.

        This is what stops the inventory from being quietly incomplete: an
        unfamiliar TMDL block or property becomes a visible warning naming the
        file and line, rather than vanishing.
        """
        for document in documents:
            if not document.ok:
                continue
            for node in document.roots:
                # An unclaimed *root* is not covered by node.unconsumed(), which only walks
                # a node's properties and children. A document like `cultureInfo en-US`,
                # with an unknown keyword and nothing inside it, would otherwise vanish
                # without a word - the exact silent loss this reporting exists to prevent.
                if not node.consumed:
                    self.inventory.warnings.append(ParseWarning(
                        code="unsupported_construct",
                        message=(
                            f"{node.keyword!r}"
                            + (f" {node.name!r}" if node.name else "")
                            + " is a document root that is not mapped into the inventory"
                        ),
                        source_path=document.source_path,
                        line=node.source_line,
                    ))
                    continue
                for owner, prop in node.unconsumed():
                    if prop is None:
                        self.inventory.warnings.append(ParseWarning(
                            code="unsupported_construct",
                            message=(
                                f"{owner.keyword!r}"
                                + (f" {owner.name!r}" if owner.name else "")
                                + " is not mapped into the inventory"
                            ),
                            source_path=document.source_path,
                            line=owner.source_line,
                        ))
                    else:
                        self.inventory.warnings.append(ParseWarning(
                            code="unsupported_property",
                            message=(
                                f"property {prop!r} on {owner.keyword!r}"
                                + (f" {owner.name!r}" if owner.name else "")
                                + " is not mapped into the inventory"
                            ),
                            source_path=document.source_path,
                            line=owner.source_line,
                        ))
        self.inventory.warnings.sort(
            key=lambda w: (w.source_path or "", w.line or 0, w.code, w.message))


def build_inventory(source: ModelSource,
                    documents: list[ParsedDocument]) -> ModelInventory:
    return Normalizer().build(source, documents)


# --- serialization -----------------------------------------------------------


def _annotations_dict(annotations: list[Annotation]) -> list[dict[str, Any]]:
    return [{"name": a.name, "value": a.value} for a in annotations]


def _references_dict(references: DaxReferences | None) -> dict[str, Any] | None:
    return references.to_dict() if references is not None else None


def to_dict(inventory: ModelInventory) -> dict[str, Any]:
    """The `model_inventory.json` payload.

    Every key is always present: optional scalars carry ``null``, booleans default
    to ``false`` and lists default to ``[]``, so a consumer never has to tell
    "absent" from "unset".
    """
    header = inventory.model
    return {
        "schema_version": SCHEMA_VERSION,
        "model": {
            "name": header.name,
            "culture": header.culture,
            "default_mode": header.default_mode,
            "default_power_bi_data_source_version":
                header.default_power_bi_data_source_version,
            "compatibility_level": header.compatibility_level,
            "database_name": header.database_name,
            "description": header.description,
            "source_path": header.source_path,
            "referenced_tables": list(header.referenced_tables),
            "annotations": _annotations_dict(header.annotations),
        },
        "tables": [
            {
                "name": table.name,
                "hidden": table.hidden,
                "description": table.description,
                "data_category": table.data_category,
                "lineage_tag": table.lineage_tag,
                "is_private": table.is_private,
                "source_path": table.source_path,
                "storage_modes": table.storage_modes,
                "is_field_parameter": table.is_field_parameter,
                "is_auto_date_table": table.is_auto_date_table,
                "columns": [
                    {
                        "name": column.name,
                        "data_type": column.data_type,
                        "source_column": column.source_column,
                        "is_calculated": column.is_calculated,
                        "expression": column.expression,
                        "hidden": column.hidden,
                        "is_key": column.is_key,
                        "format_string": column.format_string,
                        "summarize_by": column.summarize_by,
                        "source_provider_type": column.source_provider_type,
                        "data_category": column.data_category,
                        "display_folder": column.display_folder,
                        "sort_by_column": column.sort_by_column,
                        "description": column.description,
                        "lineage_tag": column.lineage_tag,
                        "annotations": _annotations_dict(column.annotations),
                        "references": _references_dict(column.references),
                    }
                    for column in table.columns
                ],
                "measures": [
                    {
                        "name": measure.name,
                        "expression": measure.expression,
                        "format_string": measure.format_string,
                        "hidden": measure.hidden,
                        "description": measure.description,
                        "display_folder": measure.display_folder,
                        "lineage_tag": measure.lineage_tag,
                        "annotations": _annotations_dict(measure.annotations),
                        "references": _references_dict(measure.references),
                    }
                    for measure in table.measures
                ],
                "hierarchies": [
                    {
                        "name": hierarchy.name,
                        "hidden": hierarchy.hidden,
                        "description": hierarchy.description,
                        "display_folder": hierarchy.display_folder,
                        "lineage_tag": hierarchy.lineage_tag,
                        "annotations": _annotations_dict(hierarchy.annotations),
                        "levels": [
                            {
                                "name": level.name,
                                "ordinal": level.ordinal,
                                "column": level.column,
                                "description": level.description,
                                "annotations": _annotations_dict(level.annotations),
                            }
                            for level in hierarchy.levels
                        ],
                    }
                    for hierarchy in table.hierarchies
                ],
                "partitions": [
                    {
                        "name": partition.name,
                        "mode": partition.mode,
                        "description": partition.description,
                        "source": {
                            "kind": partition.source.kind,
                            "entity_name": partition.source.entity_name,
                            "schema_name": partition.source.schema_name,
                            "expression_source": partition.source.expression_source,
                            "expression": partition.source.expression,
                        },
                        "annotations": _annotations_dict(partition.annotations),
                        "references": _references_dict(partition.references),
                    }
                    for partition in table.partitions
                ],
                "annotations": _annotations_dict(table.annotations),
            }
            for table in inventory.tables
        ],
        "relationships": [
            {
                "name": relationship.name,
                "from_table": relationship.from_table,
                "from_column": relationship.from_column,
                "to_table": relationship.to_table,
                "to_column": relationship.to_column,
                "from_cardinality": relationship.from_cardinality,
                "to_cardinality": relationship.to_cardinality,
                "cross_filtering_behavior": relationship.cross_filtering_behavior,
                "security_filtering_behavior":
                    relationship.security_filtering_behavior,
                "join_on_date_behavior": relationship.join_on_date_behavior,
                "rely_on_referential_integrity":
                    relationship.rely_on_referential_integrity,
                "is_active": relationship.is_active,
                "lineage_tag": relationship.lineage_tag,
                "source_path": relationship.source_path,
                "annotations": _annotations_dict(relationship.annotations),
            }
            for relationship in inventory.relationships
        ],
        "expressions": [
            {
                "name": expression.name,
                "kind": expression.kind,
                "expression": expression.expression,
                "description": expression.description,
                "lineage_tag": expression.lineage_tag,
                "query_group": expression.query_group,
                "source_path": expression.source_path,
                "annotations": _annotations_dict(expression.annotations),
            }
            for expression in inventory.expressions
        ],
        "roles": [
            {
                "name": role.name,
                "model_permission": role.model_permission,
                "description": role.description,
                "source_path": role.source_path,
                "table_permissions": [
                    {
                        "table": permission.table,
                        "filter_expression": permission.filter_expression,
                        "metadata_permission": permission.metadata_permission,
                        # Always an object, never null - even for a metadata-only permission
                        # with no filter. That differs from columns[].references, which is
                        # null for a non-calculated column, and it is deliberate: a role
                        # always has a security answer, even if the answer is "nothing".
                        "references": _references_dict(permission.references),
                    }
                    for permission in role.table_permissions
                ],
                "annotations": _annotations_dict(role.annotations),
            }
            for role in inventory.roles
        ],
        "perspectives": [
            {
                "name": perspective.name,
                "source_path": perspective.source_path,
                "tables": [
                    {
                        "name": entry.name,
                        "columns": list(entry.columns),
                        "measures": list(entry.measures),
                        "hierarchies": list(entry.hierarchies),
                    }
                    for entry in perspective.tables
                ],
                "annotations": _annotations_dict(perspective.annotations),
            }
            for perspective in inventory.perspectives
        ],
        "cultures": [
            {
                "name": culture.name,
                "source_path": culture.source_path,
                "translated_object_count": culture.translated_object_count,
                "has_linguistic_metadata": culture.has_linguistic_metadata,
                "annotations": _annotations_dict(culture.annotations),
            }
            for culture in inventory.cultures
        ],
        "annotations": _annotations_dict(inventory.model.annotations),
    }
