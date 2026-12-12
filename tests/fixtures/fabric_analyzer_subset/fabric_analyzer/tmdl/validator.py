"""Check the inventory for completeness and report what is wrong with it.

Phase B task B5. The point is stated in the spec as an exit criterion: no source
file and no significant model object may disappear without being reported.

Errors mean the inventory should not be trusted downstream: a file that could not
be read or parsed, a duplicate identifier, a relationship pointing at something
that does not exist. Warnings mean the inventory is usable but incomplete or
uncertain: an unmapped TMDL construct, a DAX reference that could not be resolved.
"""
from __future__ import annotations

from collections import Counter
from dataclasses import dataclass, field
from typing import Any

from .models import ModelInventory
from .parser import ParsedDocument
from .reader import ModelSource

STATUS_SUCCESS = "success"
STATUS_WARNINGS = "success_with_warnings"
STATUS_FAILED = "failed"


@dataclass
class Issue:
    code: str
    message: str
    source_path: str | None = None
    line: int | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "code": self.code,
            "message": self.message,
            "source_path": self.source_path,
            "line": self.line,
        }


@dataclass
class ParseSummary:
    status: str = STATUS_SUCCESS
    files_discovered: int = 0
    files_read: int = 0
    files_parsed: int = 0
    counts: dict[str, int] = field(default_factory=dict)
    warnings: list[Issue] = field(default_factory=list)
    errors: list[Issue] = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return not self.errors

    def to_dict(self) -> dict[str, Any]:
        return {
            "status": self.status,
            "files_discovered": self.files_discovered,
            "files_read": self.files_read,
            "files_parsed": self.files_parsed,
            **self.counts,
            "warning_count": len(self.warnings),
            "error_count": len(self.errors),
            "warnings": [w.to_dict() for w in self.warnings],
            "errors": [e.to_dict() for e in self.errors],
        }


def validate(source: ModelSource, documents: list[ParsedDocument],
             inventory: ModelInventory) -> ParseSummary:
    summary = ParseSummary(
        files_discovered=source.files_discovered,
        files_read=source.files_read,
        files_parsed=sum(1 for d in documents if d.ok),
        counts=inventory.counts(),
    )

    _check_reads(source, summary)
    _check_parses(documents, summary)
    _check_empty(inventory, summary)
    _check_duplicates(inventory, summary)
    _check_relationships(inventory, summary)
    _check_role_table_permissions(inventory, summary)
    _check_internal_column_references(inventory, summary)
    _check_perspective_members(inventory, summary)
    _check_table_references(inventory, summary)
    _collect_parse_warnings(inventory, summary)
    _collect_dax_warnings(inventory, summary)

    summary.errors.sort(key=lambda i: (i.code, i.source_path or "", i.line or 0))
    summary.warnings.sort(key=lambda i: (i.code, i.source_path or "", i.line or 0))
    summary.status = (
        STATUS_FAILED if summary.errors
        else STATUS_WARNINGS if summary.warnings
        else STATUS_SUCCESS
    )
    return summary


def _check_reads(source: ModelSource, summary: ParseSummary) -> None:
    for error in source.errors:
        summary.errors.append(Issue(
            code=f"read_{error.reason}",
            message=error.detail,
            source_path=error.relative_path,
        ))
    for skipped in source.skipped:
        summary.errors.append(Issue(
            code=f"read_{skipped.reason}",
            message=skipped.detail,
            source_path=skipped.relative_path,
        ))


def _check_parses(documents: list[ParsedDocument], summary: ParseSummary) -> None:
    for document in documents:
        if document.ok:
            continue
        summary.errors.append(Issue(
            code="parse_failed",
            message=document.error or "unknown parse failure",
            source_path=document.source_path,
        ))


def _check_empty(inventory: ModelInventory, summary: ParseSummary) -> None:
    """An empty inventory from a non-empty model means the mapping missed."""
    if not inventory.tables:
        summary.errors.append(Issue(
            code="no_tables",
            message=(
                "The inventory contains no tables. Either the model really is "
                "empty, or no document mapped onto a table."
            ),
        ))


def _check_duplicates(inventory: ModelInventory, summary: ParseSummary) -> None:
    def report(kind: str, names: list[str]) -> None:
        for name, count in sorted(Counter(names).items()):
            if count > 1:
                summary.errors.append(Issue(
                    code="duplicate_identifier",
                    message=f"{kind} {name!r} is defined {count} times",
                ))

    report("table", [t.name for t in inventory.tables])
    report("relationship", [r.name for r in inventory.relationships])
    report("expression", [e.name for e in inventory.expressions])
    report("role", [r.name for r in inventory.roles])
    report("perspective", [p.name for p in inventory.perspectives])
    report("culture", [c.name for c in inventory.cultures])

    for table in inventory.tables:
        report("column", [c.qualified for c in table.columns])
        report("measure", [m.qualified for m in table.measures])
        report("hierarchy", [f"{table.name}[{h.name}]" for h in table.hierarchies])
        report("partition", [f"{table.name}[{p.name}]" for p in table.partitions])

    # A measure and a column may not share a name within one table: DAX could not
    # tell `[Name]` apart, and nor can this parser.
    for table in inventory.tables:
        clash = {c.name for c in table.columns} & {m.name for m in table.measures}
        for name in sorted(clash):
            summary.errors.append(Issue(
                code="duplicate_identifier",
                message=(
                    f"{table.name!r} has both a column and a measure named {name!r}; "
                    "an unqualified [reference] to it is ambiguous"
                ),
                source_path=table.source_path,
            ))


def _check_relationships(inventory: ModelInventory, summary: ParseSummary) -> None:
    columns = inventory.columns_by_table()

    for relationship in inventory.relationships:
        for side, table, column in (
            ("from", relationship.from_table, relationship.from_column),
            ("to", relationship.to_table, relationship.to_column),
        ):
            if not table or not column:
                summary.errors.append(Issue(
                    code="relationship_endpoint_missing",
                    message=(
                        f"relationship {relationship.name!r} has no {side} endpoint; "
                        f"expected Table.Column, got table={table!r} column={column!r}"
                    ),
                    source_path=relationship.source_path,
                ))
                continue
            if table not in columns:
                summary.errors.append(Issue(
                    code="relationship_endpoint_unresolved",
                    message=(
                        f"relationship {relationship.name!r} {side} table {table!r} "
                        "is not defined in the model"
                    ),
                    source_path=relationship.source_path,
                ))
            elif column not in columns[table]:
                summary.errors.append(Issue(
                    code="relationship_endpoint_unresolved",
                    message=(
                        f"relationship {relationship.name!r} {side} column "
                        f"{table}[{column}] is not defined"
                    ),
                    source_path=relationship.source_path,
                ))


def _check_internal_column_references(inventory: ModelInventory,
                                      summary: ParseSummary) -> None:
    """`sortByColumn`, `groupByColumn` and every hierarchy level must name a column that exists.

    Errors, on the same standard as a dangling relationship endpoint, and for the same
    reason: a model with either of these broken does not load. Until now nothing checked
    them, which mattered less while the analyzer only read models. It matters a great deal
    once it writes one - a cleanup that removes a column another column sorts by produces a
    model that parses here and fails in Fabric, and this is the check that catches it before
    it is deployed.

    `groupByColumn` was the case this docstring described and did not cover. A cleanup removed
    three field parameters' hidden field columns, every local check passed, and Fabric refused
    the import: `Property GroupingColumn of object "group-by column ..." refers to an object
    which cannot be found`. The promise was already written here; only the second property was
    missing from the loop.
    """
    columns = inventory.columns_by_table()

    for table in inventory.tables:
        known = columns.get(table.name, set())
        for column in table.columns:
            for code, verb, target in (
                ("sort_by_column_unresolved", "sorts by", column.sort_by_column),
                ("group_by_column_unresolved", "is grouped by", column.group_by_column),
            ):
                if target and target not in known:
                    summary.errors.append(Issue(
                        code=code,
                        message=(f"{table.name}[{column.name}] {verb} {target!r}, which "
                                 f"{table.name} does not define"),
                        source_path=table.source_path,
                    ))
        for hierarchy in table.hierarchies:
            for level in hierarchy.levels:
                if level.column and level.column not in known:
                    summary.errors.append(Issue(
                        code="hierarchy_level_unresolved",
                        message=(f"level {level.name!r} of hierarchy "
                                 f"{table.name}[{hierarchy.name}] points at column "
                                 f"{level.column!r}, which {table.name} does not define"),
                        source_path=table.source_path,
                    ))


def _check_perspective_members(inventory: ModelInventory, summary: ParseSummary) -> None:
    """Every object a perspective lists must exist.

    An error, on the same standard as a dangling relationship endpoint: Fabric refuses the
    whole model with `Property Column of object "perspective column" refers to an object
    which cannot be found`.

    Added because the trimming tool produced exactly that. A perspective is not a dependency
    - it is a display grouping, so a column listed in one is still a cleanup candidate - but
    removing the column has to remove its perspective entry too, and nothing here noticed
    when it did not.
    """
    columns = inventory.columns_by_table()
    measures = {t.name: {m.name for m in t.measures} for t in inventory.tables}
    hierarchies = {t.name: {h.name for h in t.hierarchies} for t in inventory.tables}

    for perspective in inventory.perspectives:
        for entry in perspective.tables:
            if entry.name not in inventory.table_names:
                summary.errors.append(Issue(
                    code="perspective_member_unresolved",
                    message=(f"perspective {perspective.name!r} includes table "
                             f"{entry.name!r}, which no document defines"),
                    source_path=perspective.source_path,
                ))
                continue
            for kind, names, known in (
                ("column", entry.columns, columns.get(entry.name, set())),
                ("measure", entry.measures, measures.get(entry.name, set())),
                ("hierarchy", entry.hierarchies, hierarchies.get(entry.name, set())),
            ):
                for member in names:
                    if member not in known:
                        summary.errors.append(Issue(
                            code="perspective_member_unresolved",
                            message=(f"perspective {perspective.name!r} includes {kind} "
                                     f"{entry.name}[{member}], which is not defined"),
                            source_path=perspective.source_path,
                        ))


def _check_table_references(inventory: ModelInventory, summary: ParseSummary) -> None:
    """`ref table X` in model.tmdl must name a table that exists."""
    known = inventory.table_names
    for name in inventory.model.referenced_tables:
        if name not in known:
            summary.errors.append(Issue(
                code="table_reference_unresolved",
                message=(
                    f"model.tmdl references table {name!r} but no table document "
                    "defines it"
                ),
                source_path=inventory.model.source_path,
            ))

    # The reverse is a warning: a table document that the model never references
    # is still in the inventory, but the model may not load it.
    referenced = set(inventory.model.referenced_tables)
    if referenced:
        for table in inventory.tables:
            if table.name not in referenced:
                summary.warnings.append(Issue(
                    code="table_not_referenced_by_model",
                    message=(
                        f"table {table.name!r} is defined but model.tmdl has no "
                        "`ref table` entry for it"
                    ),
                    source_path=table.source_path,
                ))


def _collect_parse_warnings(inventory: ModelInventory,
                            summary: ParseSummary) -> None:
    for warning in inventory.warnings:
        summary.warnings.append(Issue(
            code=warning.code,
            message=warning.message,
            source_path=warning.source_path,
            line=warning.line,
        ))


def _check_role_table_permissions(inventory: ModelInventory,
                                  summary: ParseSummary) -> None:
    """A `tablePermission` must name a table the model defines.

    An error, on the same standard as a dangling relationship endpoint, and for a sharper
    reason. The permission's own table name never appears inside the filter expression, so
    the DAX resolver never sees it: `tablePermission Ghost = 1 = 1` yields no references and
    no warnings. Left unchecked, a security construct disappears without a word - the exact
    silent loss this parser exists to prevent, on the one construct where silence is most
    expensive.
    """
    known = inventory.table_names
    for role in inventory.roles:
        for permission in role.table_permissions:
            if permission.table not in known:
                summary.errors.append(Issue(
                    code="role_table_permission_unresolved",
                    message=(
                        f"role {role.name!r} has a tablePermission on "
                        f"{permission.table!r}, which no document defines"
                    ),
                    source_path=role.source_path,
                    line=permission.source_line,
                ))


def _collect_dax_warnings(inventory: ModelInventory, summary: ParseSummary) -> None:
    """Surface every DAX token that could not be confidently resolved."""
    for table in inventory.tables:
        for measure in table.measures:
            _report_unresolved(measure.qualified, measure.references, table.source_path,
                               summary)
        for column in table.columns:
            if column.is_calculated:
                _report_unresolved(column.qualified, column.references,
                                   table.source_path, summary)
    for role in inventory.roles:
        for permission in role.table_permissions:
            # Named by role and filtered table rather than as a qualified object, because a
            # role filter is not a model object with a name of its own - and the reader's
            # first question is always which role.
            _report_unresolved(
                f"role {role.name!r} filter on {permission.table!r}",
                permission.references, role.source_path, summary,
                line=permission.source_line)


def _report_unresolved(owner: str, references: Any, source_path: str | None,
                       summary: ParseSummary, line: int | None = None) -> None:
    if references is None:
        return
    for unresolved in references.unresolved:
        summary.warnings.append(Issue(
            code=f"dax_{unresolved.reason}",
            message=(
                f"{owner}: {unresolved.token!r} could not be resolved "
                f"({unresolved.reason})"
            ),
            source_path=source_path,
            line=line,
        ))
