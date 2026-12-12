"""Normalized domain models for a semantic-model inventory.

Phase B task B2/B3. These are deliberately independent of TMDL syntax: the same
shapes would hold if the inventory were built from TMSL instead. Everything the
downstream phases need is here, and nothing that is only serialization noise.

Conventions, applied everywhere and enforced by `normalizer.to_dict`:

* booleans are always present and default to ``False`` - TMDL omits a flag when it
  is false, so absence and false mean the same thing;
* optional scalars are always present as a key and carry ``None`` when absent;
* lists are always present and may be empty;
* ``source_path`` is the POSIX path of the document the object came from, relative
  to the semantic-model root, so any value can be traced back to a file.
"""
from __future__ import annotations

from dataclasses import dataclass, field

from .dax import DaxReferences


@dataclass(frozen=True)
class Annotation:
    name: str
    value: str | None = None


@dataclass
class ParseWarning:
    """Something the parser noticed but did not treat as fatal."""

    code: str
    message: str
    source_path: str | None = None
    line: int | None = None


@dataclass
class Level:
    """One level of a hierarchy."""

    name: str
    ordinal: int | None = None
    column: str | None = None
    description: str | None = None
    annotations: list[Annotation] = field(default_factory=list)


@dataclass
class Hierarchy:
    name: str
    table: str = ""
    hidden: bool = False
    description: str | None = None
    display_folder: str | None = None
    lineage_tag: str | None = None
    levels: list[Level] = field(default_factory=list)
    annotations: list[Annotation] = field(default_factory=list)


@dataclass
class Column:
    name: str
    table: str = ""
    data_type: str | None = None
    source_column: str | None = None
    # Set for a calculated column; the DAX is preserved verbatim.
    expression: str | None = None
    hidden: bool = False
    is_key: bool = False
    format_string: str | None = None
    summarize_by: str | None = None
    source_provider_type: str | None = None
    data_category: str | None = None
    display_folder: str | None = None
    sort_by_column: str | None = None
    # `relatedColumnDetails / groupByColumn` - the sibling column this one is grouped by. A field
    # parameter is built out of exactly this: the visible column is grouped by the hidden column
    # holding `NAMEOF(...)`. Structural in the same sense as `sort_by_column`, and read for the
    # same reason - Fabric refuses the whole model when it dangles.
    group_by_column: str | None = None
    description: str | None = None
    lineage_tag: str | None = None
    annotations: list[Annotation] = field(default_factory=list)
    references: DaxReferences | None = None

    @property
    def is_calculated(self) -> bool:
        return self.expression is not None

    @property
    def qualified(self) -> str:
        return f"{self.table}[{self.name}]"


@dataclass
class Measure:
    name: str
    table: str = ""
    expression: str | None = None
    format_string: str | None = None
    hidden: bool = False
    description: str | None = None
    display_folder: str | None = None
    lineage_tag: str | None = None
    annotations: list[Annotation] = field(default_factory=list)
    references: DaxReferences | None = None

    @property
    def qualified(self) -> str:
        return f"{self.table}[{self.name}]"


@dataclass
class PartitionSource:
    """Where a partition gets its rows.

    ``kind`` is the TMDL source type - ``entity`` for Direct Lake, ``m`` for a
    Power Query partition, ``calculated`` for a DAX-defined table. For ``m`` the
    query text lands in ``expression``; for ``entity`` the lakehouse table is
    named by ``entity_name`` / ``schema_name``.
    """

    kind: str | None = None
    entity_name: str | None = None
    schema_name: str | None = None
    expression_source: str | None = None
    expression: str | None = None


@dataclass
class Partition:
    name: str
    table: str = ""
    mode: str | None = None
    source: PartitionSource = field(default_factory=PartitionSource)
    description: str | None = None
    annotations: list[Annotation] = field(default_factory=list)
    # References extracted from a `calculated` partition's DAX. A calculated table is a
    # fourth expression source alongside measures, calculated columns and role filters, and
    # the one that carries field parameters: a table whose expression is a list of
    # `NAMEOF('Table'[Measure])` entries is how a report offers the reader a choice of
    # measure. Every object named there is reachable from the report even though no visual
    # binds to it, so losing these references marks a whole menu of live measures unused.
    references: DaxReferences | None = None


@dataclass
class Table:
    name: str
    hidden: bool = False
    description: str | None = None
    data_category: str | None = None
    lineage_tag: str | None = None
    is_private: bool = False
    source_path: str | None = None
    columns: list[Column] = field(default_factory=list)
    measures: list[Measure] = field(default_factory=list)
    hierarchies: list[Hierarchy] = field(default_factory=list)
    partitions: list[Partition] = field(default_factory=list)
    annotations: list[Annotation] = field(default_factory=list)

    @property
    def storage_modes(self) -> list[str]:
        return sorted({p.mode for p in self.partitions if p.mode})

    @property
    def is_field_parameter(self) -> bool:
        """A calculated table built from `NAMEOF(...)` entries.

        This is how Power BI implements a field parameter: the table is a list of
        (label, object, order) rows, and a slicer over it lets the reader swap which measure
        or column a visual shows. The consequence for usage analysis is large - every object
        named in that list is reachable from the report without any visual binding to it -
        so the shape is worth recognising by name rather than leaving callers to sniff for
        `NAMEOF` themselves.
        """
        return any(
            partition.source.kind == "calculated"
            and "NAMEOF" in (partition.source.expression or "").upper()
            for partition in self.partitions
        )

    @property
    def is_auto_date_table(self) -> bool:
        """One of the hidden date tables Power BI generates per date column.

        Not a modelling choice anyone made, and not removable one column at a time - the fix
        is the Auto date/time setting. Downstream reporting needs to tell these apart from
        tables an author wrote, or a finding list becomes a hundred lines of noise with no
        action attached to any of them.
        """
        return self.name.startswith(("LocalDateTable_", "DateTableTemplate_"))


@dataclass
class Relationship:
    name: str
    from_table: str | None = None
    from_column: str | None = None
    to_table: str | None = None
    to_column: str | None = None
    from_cardinality: str | None = None
    to_cardinality: str | None = None
    cross_filtering_behavior: str | None = None
    security_filtering_behavior: str | None = None
    join_on_date_behavior: str | None = None
    rely_on_referential_integrity: bool = False
    is_active: bool = True
    lineage_tag: str | None = None
    source_path: str | None = None
    annotations: list[Annotation] = field(default_factory=list)


@dataclass
class NamedExpression:
    """A named Power Query (M) expression, e.g. a shared data source."""

    name: str
    kind: str | None = None
    expression: str | None = None
    description: str | None = None
    lineage_tag: str | None = None
    query_group: str | None = None
    source_path: str | None = None
    annotations: list[Annotation] = field(default_factory=list)


@dataclass
class TablePermission:
    """A row-level-security filter on one table within a role.

    ``references`` is what Phase D needs. A filter naming ``Region[RegionCode]`` makes that
    column security-required, and a consumer should not have to re-parse DAX to find that
    out. Without it a column referenced only here looks unused - and deleting it collapses
    the security boundary rather than merely breaking a visual.
    """

    table: str
    filter_expression: str | None = None
    metadata_permission: str | None = None
    references: DaxReferences | None = None
    # A role document can hold several permissions; the line pins a warning to the right
    # one. Not serialized - no other nested object carries a line either.
    source_line: int | None = None


@dataclass
class Role:
    name: str
    model_permission: str | None = None
    description: str | None = None
    source_path: str | None = None
    table_permissions: list[TablePermission] = field(default_factory=list)
    annotations: list[Annotation] = field(default_factory=list)


@dataclass
class PerspectiveTable:
    name: str
    columns: list[str] = field(default_factory=list)
    measures: list[str] = field(default_factory=list)
    hierarchies: list[str] = field(default_factory=list)


@dataclass
class Perspective:
    name: str
    source_path: str | None = None
    tables: list[PerspectiveTable] = field(default_factory=list)
    annotations: list[Annotation] = field(default_factory=list)


@dataclass
class Culture:
    """A culture/translation document.

    Translation payloads are large and only interesting in aggregate at this
    stage, so counts are kept rather than every translated string.
    """

    name: str
    source_path: str | None = None
    translated_object_count: int = 0
    has_linguistic_metadata: bool = False
    annotations: list[Annotation] = field(default_factory=list)


@dataclass
class ModelHeader:
    name: str | None = None
    culture: str | None = None
    default_mode: str | None = None
    default_power_bi_data_source_version: str | None = None
    compatibility_level: str | None = None
    database_name: str | None = None
    description: str | None = None
    source_path: str | None = None
    annotations: list[Annotation] = field(default_factory=list)
    # `ref table X` entries in model.tmdl; the validator checks they all resolve.
    referenced_tables: list[str] = field(default_factory=list)


@dataclass
class ModelInventory:
    model: ModelHeader = field(default_factory=ModelHeader)
    tables: list[Table] = field(default_factory=list)
    relationships: list[Relationship] = field(default_factory=list)
    expressions: list[NamedExpression] = field(default_factory=list)
    roles: list[Role] = field(default_factory=list)
    perspectives: list[Perspective] = field(default_factory=list)
    cultures: list[Culture] = field(default_factory=list)
    warnings: list[ParseWarning] = field(default_factory=list)

    # -- views used by the validator and the summary -------------------------

    @property
    def all_columns(self) -> list[Column]:
        return [c for t in self.tables for c in t.columns]

    @property
    def all_measures(self) -> list[Measure]:
        return [m for t in self.tables for m in t.measures]

    @property
    def all_partitions(self) -> list[Partition]:
        return [p for t in self.tables for p in t.partitions]

    @property
    def all_hierarchies(self) -> list[Hierarchy]:
        return [h for t in self.tables for h in t.hierarchies]

    @property
    def table_names(self) -> set[str]:
        return {t.name for t in self.tables}

    def columns_by_table(self) -> dict[str, set[str]]:
        return {t.name: {c.name for c in t.columns} for t in self.tables}

    @property
    def measure_names(self) -> set[str]:
        return {m.name for m in self.all_measures}

    @property
    def storage_modes(self) -> dict[str, list[str]]:
        return {t.name: t.storage_modes for t in self.tables}

    def counts(self) -> dict[str, int]:
        return {
            "tables": len(self.tables),
            "columns": len(self.all_columns),
            "measures": len(self.all_measures),
            "hierarchies": len(self.all_hierarchies),
            "levels": sum(len(h.levels) for h in self.all_hierarchies),
            "relationships": len(self.relationships),
            "partitions": len(self.all_partitions),
            "expressions": len(self.expressions),
            "roles": len(self.roles),
            "perspectives": len(self.perspectives),
            "cultures": len(self.cultures),
            "calculated_columns": sum(1 for c in self.all_columns if c.is_calculated),
        }
