"""Repoint a report's field references from one table/column to another, after a model merge.

Nothing else in this package writes a report file - `reference_extractor.py` only reads. This
module exists for exactly one caller: a snowflake-arm merge (`remodel.apply.merge_snowflake_arm`)
that folds a parent table into an arm and needs every report reference to the parent repointed at
the arm's (possibly renamed) column, or the report breaks the moment the parent table is gone.

**Scope is deliberately narrow.** This walks a legacy `report.json`'s `visualContainers[].config`
strings (each one JSON-encoded as a string, not a nested object - hence the inner
`json.loads`/`json.dumps` round trip) looking for the same `SourceRef.Entity`/`Property` shapes
`reference_extractor.py` already knows how to read, plus the `From[].Entity` clause that names an
alias, plus the `<table>.<column>` dotted strings (`queryRef`, `Name`) Power BI also writes
alongside the structured form. It does **not** attempt Enhanced PBIR's per-page file layout, and it
refuses rather than guesses the moment a reference cannot be resolved with confidence - the same
fail-closed posture as every gate in this repository.

Every rewrite is verified against a control: this module reserializes every untouched
`config`/`filters` string with the same `json.dumps(..., ensure_ascii=False, separators=(",",
":"))` convention and asserts it reproduces the original exactly, byte for byte, before touching
anything. If that assertion fails, the whole file is refused rather than partially rewritten - a
serialization convention this module got wrong would otherwise turn one intended change into a
reformat of the entire report, exactly the kind of unreviewable diff `tmdl_editor.py`'s surgical
edits exist to avoid on the model side.
"""
from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

_DUMP_KWARGS: dict[str, Any] = {"ensure_ascii": False, "separators": (",", ":")}


class RebindError(RuntimeError):
    """A reference could not be repointed with confidence - refused rather than guessed."""


@dataclass
class Rename:
    table: str
    column: str
    new_table: str
    new_column: str


def _parse_rename_map(rename_map: dict[str, str]) -> list[Rename]:
    """``{"Old[col]": "New[col2]"}`` into structured renames. Raises on a key this module cannot
    parse - a silently-skipped rename is worse than a refusal, since the report would then still
    name a table that is about to be deleted."""
    renames = []
    for old, new in rename_map.items():
        old_table, _, old_rest = old.partition("[")
        new_table, _, new_rest = new.partition("[")
        if not old_rest.endswith("]") or not new_rest.endswith("]"):
            raise RebindError(f"rename_map entry {old!r} -> {new!r} is not in 'Table[Column]' form")
        renames.append(Rename(old_table, old_rest[:-1], new_table, new_rest[:-1]))
    return renames


@dataclass
class RebindResult:
    report_path: str
    visuals_touched: int = 0
    replacements: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {"report_path": self.report_path, "visuals_touched": self.visuals_touched,
                "replacements": list(self.replacements)}


def _rewrite_node(node: Any, renames: list[Rename], aliases: dict[str, str],
                  path: str, replacements: list[str]) -> None:
    """Mutate ``node`` in place: rewrite `From[].Entity`, then any `Column`/`Measure`/
    `HierarchyLevel` node whose alias or direct `Entity` resolves to a renamed table."""
    if isinstance(node, list):
        for index, item in enumerate(node):
            _rewrite_node(item, renames, aliases, f"{path}[{index}]", replacements)
        return
    if not isinstance(node, dict):
        return

    # `From` clauses declare the alias -> entity map this visual's `Source` fields point through.
    # The `aliases` map is keyed to the OLD (pre-rename) entity name throughout this whole walk,
    # deliberately never updated to the new name here - every `Column`/`Measure` node below still
    # needs to look itself up in `renames`, which is keyed by old names, and rewriting the alias
    # to the new name here would make every one of those lookups miss silently (matched once,
    # during development of this function, before this comment existed).
    from_clause = node.get("From")
    if isinstance(from_clause, list):
        for entry in from_clause:
            if not isinstance(entry, dict):
                continue
            entity = entry.get("Entity")
            alias = entry.get("Name")
            if alias and entity:
                aliases[str(alias)] = str(entity)
            if entity in {r.table for r in renames}:
                rename = next(r for r in renames if r.table == entity)
                entry["Entity"] = rename.new_table
                replacements.append(f"{path}.From: Entity {entity!r} -> {rename.new_table!r}")

    for node_name in ("Column", "Measure", "HierarchyLevel"):
        inner = node.get(node_name)
        if not isinstance(inner, dict):
            continue
        source_ref = inner.get("Expression", {}).get("SourceRef") if isinstance(
            inner.get("Expression"), dict) else None
        if not isinstance(source_ref, dict):
            continue
        entity = source_ref.get("Entity")
        source_alias = source_ref.get("Source")
        table = entity or (aliases.get(str(source_alias)) if source_alias else None)
        prop_key = "Property" if "Property" in inner else ("Level" if "Level" in inner else None)
        if not table or not prop_key:
            continue
        old_column = inner.get(prop_key)
        rename = next((r for r in renames if r.table == table and r.column == old_column), None)
        if rename is None:
            continue
        if entity:
            source_ref["Entity"] = rename.new_table
        inner[prop_key] = rename.new_column
        replacements.append(
            f"{path}.{node_name}: {table}[{old_column}] -> {rename.new_table}[{rename.new_column}]")

    # `queryRef`/`Name`/`NativeReferenceName` carry a plain "table.column" string alongside the
    # structured form above - both must move together or the two disagree about what a well is
    # bound to, which Power BI treats as a corrupt visual rather than picking one.
    for key in ("queryRef", "Name", "NativeReferenceName"):
        value = node.get(key)
        if not isinstance(value, str) or "." not in value:
            continue
        for rename in renames:
            dotted = f"{rename.table}.{rename.column}"
            if value == dotted:
                node[key] = f"{rename.new_table}.{rename.new_column}"
                replacements.append(f"{path}.{key}: {value!r} -> {node[key]!r}")

    for key, child in node.items():
        if key in ("From",):
            continue  # already handled above; recursing into it again would re-walk, not re-fix
        _rewrite_node(child, renames, aliases, f"{path}.{key}", replacements)


def rebind_report_references(report_path: Path, rename_map: dict[str, str]) -> RebindResult:
    """Rewrite every reference in ``report_path`` (a legacy `report.json`) per ``rename_map``.

    The outer document is **never reserialized** - only read, to find which
    `config`/`filters` string values need a new value, and to build each one's replacement. The
    actual file edit is a plain text substring replacement of the old JSON-escaped string literal
    for the new one, the same discipline `tmdl_editor.py` applies to TMDL: touch only the bytes
    that changed. Reserializing the whole document was tried first and rejected - Python's `json`
    module silently renormalizes a float like `720.00` to `720.0` on any value it re-dumps, which
    would reformat every visual's position/size on the page, not just the ones this call is meant
    to touch.

    Refuses (:class:`RebindError`) rather than partially rewriting if any touched
    config/filters string's *inner* JSON does not reserialize to itself first (a narrower,
    still-necessary check - see :func:`_rewrite_string_field`), or if the original string's
    JSON-escaped literal cannot be found exactly once in the raw file (ambiguous or already
    changed underneath this call).
    """
    renames = _parse_rename_map(rename_map)
    old_tables = {r.table for r in renames}
    text = report_path.read_text(encoding="utf-8")
    if not any(table in text for table in old_tables):
        return RebindResult(report_path=str(report_path))

    document = json.loads(text)
    result = RebindResult(report_path=str(report_path))
    text_edits: list[tuple[str, str]] = []  # (old JSON-escaped literal, new JSON-escaped literal)

    for section in document.get("sections", []):
        _collect_string_field_edit(section, "filters", renames, old_tables, result, text_edits)
        for visual in section.get("visualContainers", []):
            touched_before = len(result.replacements)
            for field_name in ("config", "filters"):
                _collect_string_field_edit(visual, field_name, renames, old_tables, result,
                                           text_edits)
            if len(result.replacements) > touched_before:
                result.visuals_touched += 1
    _collect_string_field_edit(document, "filters", renames, old_tables, result, text_edits)

    # Applied in document order, each starting its search where the previous edit's match ended -
    # not a single global `str.replace(..., 1)` per pair, which cannot tell two visuals with
    # byte-identical config strings apart (a real, if rare, shape: two copy-pasted visuals before
    # either was customised). Document order here matches traversal order above, since `json.loads`
    # preserves array order and every edit was collected in the same top-to-bottom walk.
    cursor = 0
    pieces: list[str] = []
    for old_literal, new_literal in text_edits:
        found = text.find(old_literal, cursor)
        if found == -1:
            raise RebindError(
                f"could not find the original field's JSON-escaped text in {report_path} at or "
                f"after character {cursor} - refusing rather than guessing which occurrence to "
                "replace")
        pieces.append(text[cursor:found])
        pieces.append(new_literal)
        cursor = found + len(old_literal)
    pieces.append(text[cursor:])
    text = "".join(pieces)

    if text_edits:
        report_path.write_text(text, encoding="utf-8")
    return result


def _collect_string_field_edit(container: dict, field_name: str, renames: list[Rename],
                               old_tables: set[str], result: RebindResult,
                               text_edits: list[tuple[str, str]]) -> None:
    """If ``container[field_name]`` needs a rewrite, append its (old, new) JSON-escaped literal
    pair to ``text_edits`` - the actual file write happens once, in the caller, as plain text."""
    raw = container.get(field_name)
    if not isinstance(raw, str) or not any(table in raw for table in old_tables):
        return

    control_redump = json.dumps(json.loads(raw), **_DUMP_KWARGS)
    if control_redump != raw:
        raise RebindError(
            f"{field_name!r} does not reserialize to itself with this module's JSON convention - "
            "refusing rather than risk reformatting the whole field. First mismatch at "
            f"character {next((i for i, (a, b) in enumerate(zip(raw, control_redump)) if a != b), len(raw))}.")

    parsed = json.loads(raw)
    before = len(result.replacements)
    _rewrite_node(parsed, renames, {}, field_name, result.replacements)
    if len(result.replacements) == before:
        return  # nothing under this field actually matched a rename - no edit to make
    new_raw = json.dumps(parsed, **_DUMP_KWARGS)
    text_edits.append((json.dumps(raw, ensure_ascii=False), json.dumps(new_raw, ensure_ascii=False)))



@dataclass
class FieldParameterRebindResult:
    model_root: str
    replacements: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {"model_root": self.model_root, "replacements": list(self.replacements)}


def rebind_field_parameter_references(model_root: Path,
                                      rename_map: dict[str, str]) -> FieldParameterRebindResult:
    """Repoint every ``NAMEOF('Table'[Column])`` a field-parameter table names, after a snowflake-
    arm or satellite-collapse merge moves the column somewhere else.

    Model-internal, unlike :func:`rebind_report_references`: `NAMEOF` targets live in a field
    parameter's own TMDL (its calculated-table DAX expression), not in any report - so this has to
    run at **build** time, alongside the merge itself, not at deploy time on report copies the way
    the report rebind does. Found missing by `report_fields_survive` (AB#6680, 2026-09-22): a
    satellite collapse folded `MST_店舗区分[商圏PO]` onto `MST_店舗` and left
    `NAMEOF('MST_店舗区分'[商圏PO])` in `P_プロ_列`/`P_プロ_行` pointing at a table already deleted.

    Plain text substitution rather than a DAX parse: `NAMEOF('Table'[Column])` is one fixed shape
    Power BI itself always generates for a field parameter, so matching the literal string is exact
    here in a way it would not be for arbitrary DAX - the same trade this module's sibling makes
    for `report.json`'s narrower, known shapes rather than a general expression parser.
    """
    renames = _parse_rename_map(rename_map)
    result = FieldParameterRebindResult(model_root=str(model_root))
    tables_dir = model_root / "definition" / "tables"
    if not tables_dir.is_dir():
        return result
    for path in sorted(tables_dir.glob("*.tmdl")):
        text = path.read_text(encoding="utf-8")
        new_text = text
        for r in renames:
            old = f"NAMEOF('{r.table}'[{r.column}])"
            new = f"NAMEOF('{r.new_table}'[{r.new_column}])"
            count = new_text.count(old)
            if count:
                new_text = new_text.replace(old, new)
                result.replacements.append(
                    f"{path.name}: {count}x NAMEOF('{r.table}'[{r.column}]) -> "
                    f"NAMEOF('{r.new_table}'[{r.new_column}])")
        if new_text != text:
            path.write_text(new_text, encoding="utf-8")
    return result


__all__ = ["RebindError", "RebindResult", "rebind_report_references",
           "FieldParameterRebindResult", "rebind_field_parameter_references"]
