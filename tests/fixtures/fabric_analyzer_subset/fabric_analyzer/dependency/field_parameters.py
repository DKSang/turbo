"""Resolve one field parameter table's ``NAMEOF(...)`` targets.

Pulled out of ``resolver.py::GraphBuilder.add_field_parameters``, which used to be the only
place this logic lived. The pipeline's cost-free ``report_fields_survive`` check needs the same
targets: a NAMEOF target a variant renames or removes is exactly as broken as a removed report
field, and until this existed nothing outside the dependency graph builder could see it.
"""
from __future__ import annotations

from typing import Any


def _split(qualified: str) -> tuple[str, str]:
    table, _, rest = qualified.partition("[")
    return table, rest[:-1] if rest.endswith("]") else rest


def resolve_field_parameter_targets(table: Any, index: Any) -> list[str]:
    """Every column/measure one field parameter table's partitions name via ``NAMEOF(...)``.

    ``index`` is a :class:`fabric_analyzer.dependency.resolver.ResolutionIndex` built over the
    same model ``table`` belongs to. Returns canonical object ids (``column:Table[Name]``,
    ``measure:Table[Name]``) - the same shape ``ResolutionIndex.column_id``/``measure_id``
    already return, so a caller building graph edges can use them directly and a caller wanting
    the plain ``Table[Name]`` form only has to drop the ``kind:`` prefix.

    A reference this parser cannot place is skipped here exactly as it is in the graph builder -
    it is reported by ``dependency/validator.py``, not doubled up in this function.
    """
    targets: list[str] = []
    for partition in table.partitions:
        if partition.references is None:
            continue
        for qualified in partition.references.columns:
            inner_table, name = _split(qualified)
            target_id, _reason = index.column_id(inner_table, name)
            if target_id:
                targets.append(target_id)
        for name in partition.references.measures:
            target_id, _reason = index.measure_id(name)
            if target_id:
                targets.append(target_id)
    return targets
