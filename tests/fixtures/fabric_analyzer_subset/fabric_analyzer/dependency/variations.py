"""Which auto date/time tables a report actually uses, through the variation path.

Auto date/time is the largest refresh saving on these models - one hidden table per date column,
each with its own columns and hierarchy, 189 objects across the customer's three - and it is the one
thing the deterministic pass refuses to touch. This module is what would have to be true before it
could: a way to tell a generated table nobody uses from one a report plots.

**The reference is invisible to the usual reader, and that is the point.** A visual using a generated
hierarchy does not carry a `Column` or `HierarchyLevel` node naming the hidden table. It carries a
dotted string in `selector.metadata`::

    カレンダー.Date.バリエーション.日付の階層.年
    <table>  .<col>.<variation>  .<hierarchy>.<level>

The link to the hidden table is in the **model**, not the report::

    column Date
        variation バリエーション
            defaultHierarchy: LocalDateTable_d53c6795-….日付の階層

So neither file answers the question alone. `ReportInventory.used_fields` sees none of it - the
string is not an expression - which makes this the third invisible reference path found on these
reports, after bookmark contents and `parameterExpr`. A rule that removed auto date/time on
`used_fields` evidence would have deleted tables that eleven visuals plot, and reported a saving.

The variation name is localised (`バリエーション` here, `Variation` in English models), so nothing
here matches on a fixed word: the names come out of the model being analysed.
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

#: `variation <name>` and, inside it, `defaultHierarchy: <table>.<hierarchy>`. Read from TMDL text
#: rather than from a parsed inventory because `variation` is not part of the inventory model, and
#: adding it there to answer one question would be a wider change than the question deserves.
VARIATION_BLOCK = re.compile(
    r"(?m)^(?P<indent>\t+)variation (?P<name>[^\n]+)\n"
    r"(?:(?P=indent)\t[^\n]*\n)*?"
    r"(?P=indent)\tdefaultHierarchy: (?P<target>[^\n]+)$")

#: The column a variation hangs off. Needed because **the variation name is not unique**: every
#: auto date/time variation in a Japanese model is called `バリエーション`, so a map keyed by name
#: collapses ten of them into one - which reported nine used tables as unreached and would have
#: called the model safe to change when it was not. The owning column is what makes each distinct,
#: and it is also what the report's metadata path carries.
#: One tab, not two. In a definition **folder** the table header is at column zero and its columns at
#: one tab; two tabs is the script format, where everything sits one level deeper under `model`.
#: Matching the script depth found no columns at all, so every variation in a file shared the empty
#: owner and collapsed - six keys for ten variations, which is the same bug as the name collision one
#: level down.
COLUMN_OPEN = re.compile(r"(?m)^\tcolumn (?P<name>[^\n=]+?)\s*(?:=.*)?$")

#: Auto date/time tables are named by Power BI, not by a person, and these two prefixes are how.
AUTO_TABLE_PREFIXES = ("LocalDateTable_", "DateTableTemplate_")


@dataclass
class VariationUse:
    """What the reports do with a model's variations."""

    #: variation name -> the auto date/time table its default hierarchy lives in.
    targets: dict[str, str] = field(default_factory=dict)
    #: Auto tables a report plots through a variation. **Removing any of these breaks a visual.**
    used_tables: set[str] = field(default_factory=set)
    #: Auto tables in the model that no report reaches. Candidates - see the caveat below.
    unused_tables: set[str] = field(default_factory=set)
    #: Every metadata path that matched, for the record. A saving whose evidence is a regex should
    #: be able to show the strings it matched.
    matches: list[str] = field(default_factory=list)

    @property
    def safe_to_disable(self) -> bool:
        """True only when **no** report reaches any generated hierarchy.

        Deliberately all-or-nothing. Auto date/time is a model-level setting: turning it off removes
        every generated table, so one visual anywhere is enough to make the whole change unsafe.
        """
        return not self.used_tables

    def to_dict(self) -> dict[str, Any]:
        return {
            "variation_targets": dict(self.targets),
            "auto_tables_used_by_reports": sorted(self.used_tables),
            "auto_tables_unreached": sorted(self.unused_tables),
            "safe_to_disable": self.safe_to_disable,
            "matched_metadata_paths": sorted(set(self.matches))[:20],
            "_note": [
                "A used table here means a visual plots its hierarchy through a variation, which "
                "`ReportInventory.used_fields` cannot see: the reference is a dotted string in "
                "`selector.metadata`, not a Column or HierarchyLevel expression.",
                "`safe_to_disable` is all-or-nothing because auto date/time is a model-level "
                "setting - one visual anywhere blocks removing any of the generated tables.",
                "An unreached table is a candidate, not a certainty. This reads report JSON; a "
                "client that queries the model directly - Excel, a paginated report, an API caller "
                "- is not in any file scanned here.",
            ],
        }


def variation_targets(model_dir: Path) -> dict[tuple[str, str, str], str]:
    """``{(table, column, variation): auto date table}`` for every variation in the model.

    Keyed by the owning column, not by the variation's name. The names are not unique - a model with
    ten date columns has ten variations all called `バリエーション` - and keying by name silently kept
    one of them.
    """
    tables_dir = model_dir / "definition" / "tables"
    found: dict[tuple[str, str, str], str] = {}
    if not tables_dir.is_dir():
        return found
    for path in sorted(tables_dir.glob("*.tmdl")):
        text = path.read_text(encoding="utf-8")
        columns = list(COLUMN_OPEN.finditer(text))
        for match in VARIATION_BLOCK.finditer(text):
            target = match.group("target").strip()
            # `LocalDateTable_x.日付の階層` - the table is everything before the first dot. rsplit
            # would be wrong: a hierarchy name may contain a dot, a table name may not.
            table = target.split(".", 1)[0].strip("'\" ")
            # The column is the last `column` opened above this variation.
            owner = ""
            for column in columns:
                if column.start() < match.start():
                    owner = column.group("name").strip().strip("'\" ")
                else:
                    break
            key = (path.stem, owner, match.group("name").strip().strip("'\" "))
            found[key] = table
    return found


def auto_tables(model_dir: Path) -> set[str]:
    tables_dir = model_dir / "definition" / "tables"
    if not tables_dir.is_dir():
        return set()
    return {p.stem for p in tables_dir.glob("*.tmdl")
            if p.stem.startswith(AUTO_TABLE_PREFIXES)}


def analyse_variations(model_dir: Path, report_dirs: list[Path]) -> VariationUse:
    """Which generated tables the reports reach, and which they do not.

    The match looks for the variation's own name as a dotted path segment. Matching the hierarchy
    name alone would be wrong: `日付の階層` is the name every generated hierarchy carries, so it
    appears once per date column and cannot distinguish one from another.
    """
    result = VariationUse(targets=variation_targets(model_dir))
    present = auto_tables(model_dir)

    if result.targets:
        # Reading every JSON file is the point: a metadata string can sit in a visual, a bookmark or
        # a filter card, and a path-based reader would find whichever of the three someone thought
        # of. The path itself carries table, column and variation, which is exactly the key.
        segment = r"[^\"\\.]+"
        names = {variation for _, _, variation in result.targets}
        pattern = re.compile("|".join(
            rf"{segment}\.{segment}\.{re.escape(name)}\.{segment}(?:\.{segment})?"
            for name in names))
        # Two maps, tried in order. The column identifies one variation exactly; the table identifies
        # every variation on it, which is right only when the column is unrecognised - a report names
        # the *display* table and column, and either may differ from the TMDL name.
        #
        # Order matters, and getting it wrong over-matched rather than under-matched: consulting both
        # marked every generated table on a shared table as used, because all ten variations of a
        # calendar hang off the same table. Erring towards "in use" is the safe direction, but a rule
        # that always errs is a rule that never finds anything.
        by_column: dict[tuple[str, str], set[str]] = {}
        by_table: dict[tuple[str, str], set[str]] = {}
        for (table, column, variation), target in result.targets.items():
            by_column.setdefault((column, variation), set()).add(target)
            by_table.setdefault((table, variation), set()).add(target)

        for report in report_dirs:
            if not report.is_dir():
                continue
            for path in report.rglob("*.json"):
                try:
                    text = path.read_text(encoding="utf-8", errors="ignore")
                except OSError:
                    continue
                for hit in pattern.findall(text):
                    result.matches.append(hit)
                    parts = hit.split(".")
                    if len(parts) < 3:
                        continue
                    table, column, variation = parts[0], parts[1], parts[2]
                    exact = by_column.get((column, variation))
                    if exact:
                        result.used_tables |= exact
                    else:
                        # The column is not one this model declares a variation on - a renamed
                        # column, or a display name. Every variation on the named table counts, which
                        # is coarse and deliberately so: a false "in use" costs a table that could
                        # have been removed, a false "unused" costs a working report.
                        result.used_tables |= by_table.get((table, variation), set())

    result.unused_tables = present - result.used_tables
    return result


def analyse_from_json(model_dir: Path, report_dirs: list[Path]) -> dict[str, Any]:
    """Convenience wrapper for a caller writing an artifact."""
    return analyse_variations(model_dir, report_dirs).to_dict()


def _describe(value: Any) -> str:
    return json.dumps(value, indent=2, ensure_ascii=False)


__all__ = [
    "AUTO_TABLE_PREFIXES",
    "VariationUse",
    "analyse_from_json",
    "analyse_variations",
    "auto_tables",
    "variation_targets",
]
