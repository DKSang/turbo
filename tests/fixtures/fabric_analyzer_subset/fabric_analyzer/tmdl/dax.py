"""Extract candidate model references from a DAX expression.

Phase B task B4. This is reference extraction, **not** DAX semantic analysis: no
grammar, no AST, no evaluation. The dependency graph belongs to Phase D.

The governing rule is that a confidently resolved reference must be
distinguishable from an unresolved or ambiguous token. Nothing is guessed. When
the extractor cannot decide, it says so with a reason instead of picking the
likelier option.

Why no list of DAX function names: an identifier followed by ``(`` is a function
call, always, so the "followed by (" test cannot be wrong and never goes stale. A
curated function list would need updating every Fabric release, and - worse - a
table whose name collided with a newly added function would be silently swallowed.
Only a short list of keywords and enum literals is needed, because those appear
without parentheses. An unknown enum then surfaces as an `unrecognised_identifier`
warning: a visible failure rather than a silent one.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field

# --- unresolved reasons, the vocabulary the validator aggregates on -----------

TABLE_NOT_FOUND = "table_not_found"
COLUMN_NOT_FOUND_IN_TABLE = "column_not_found_in_table"
AMBIGUOUS_MEASURE_OR_COLUMN = "ambiguous_measure_or_column"
UNQUALIFIED_COLUMN_NOT_IN_HOST_TABLE = "unqualified_column_not_in_host_table"
NAME_NOT_FOUND = "name_not_found"
UNRECOGNISED_IDENTIFIER = "unrecognised_identifier"

REASONS = (
    TABLE_NOT_FOUND,
    COLUMN_NOT_FOUND_IN_TABLE,
    AMBIGUOUS_MEASURE_OR_COLUMN,
    UNQUALIFIED_COLUMN_NOT_IN_HOST_TABLE,
    NAME_NOT_FOUND,
    UNRECOGNISED_IDENTIFIER,
)

# Keywords and enum literals that appear as bare identifiers with no parentheses.
# Short and stable, unlike the function list this deliberately avoids.
KEYWORDS_AND_ENUMS = frozenset({
    "VAR", "RETURN", "IN", "NOT", "AND", "OR", "ORDER", "BY", "ASC", "DESC",
    "START", "AT", "DEFINE", "EVALUATE", "MEASURE", "COLUMN", "TABLE", "ROW",
    "TRUE", "FALSE", "BLANK",
    # CONVERT / data-type and behaviour enums
    "DOUBLE", "INTEGER", "STRING", "BOOLEAN", "CURRENCY", "DATETIME", "DECIMAL",
    "BOTH", "NONE", "ONEWAY", "DAY", "MONTH", "QUARTER", "YEAR",
    "ALPHABETICAL", "CHRONOLOGICAL", "KEEPFILTERS", "SECOND", "MINUTE", "HOUR",
})

_VAR_RE = re.compile(r"\bVAR\s+([A-Za-z_][A-Za-z0-9_]*)", re.IGNORECASE)
_IDENTIFIER_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")

# A bracketed name, optionally qualified by a bare or quoted table name.
# Inside brackets DAX escapes a closing bracket by doubling it, so `]]` is part of
# the name rather than its terminator.
_REFERENCE_RE = re.compile(
    r"""
    (?:
        '(?P<quoted>(?:[^']|'')*)'      # 'Table With Spaces'  ('' escapes a quote)
      | (?P<bare>[A-Za-z_][A-Za-z0-9_]*)
    )?
    \s*
    \[(?P<name>(?:[^\]]|\]\])*)\]
    """,
    re.VERBOSE,
)


@dataclass(frozen=True)
class UnresolvedReference:
    token: str
    reason: str


@dataclass
class DaxReferences:
    """Candidate references found in one expression."""

    measures: list[str] = field(default_factory=list)
    columns: list[str] = field(default_factory=list)
    tables: list[str] = field(default_factory=list)
    unresolved: list[UnresolvedReference] = field(default_factory=list)

    @property
    def is_fully_resolved(self) -> bool:
        return not self.unresolved

    def to_dict(self) -> dict:
        return {
            "measures": list(self.measures),
            "columns": list(self.columns),
            "tables": list(self.tables),
            "unresolved": [
                {"token": u.token, "reason": u.reason} for u in self.unresolved
            ],
        }


@dataclass(frozen=True)
class ResolutionContext:
    """What the model defines, so a token can be checked rather than guessed."""

    tables: frozenset[str] = frozenset()
    columns_by_table: dict[str, frozenset[str]] = field(default_factory=dict)
    measures: frozenset[str] = frozenset()

    @classmethod
    def build(cls, tables: set[str], columns_by_table: dict[str, set[str]],
              measures: set[str]) -> "ResolutionContext":
        return cls(
            tables=frozenset(tables),
            columns_by_table={t: frozenset(c) for t, c in columns_by_table.items()},
            measures=frozenset(measures),
        )

    def has_column(self, table: str, column: str) -> bool:
        return column in self.columns_by_table.get(table, frozenset())

    def tables_with_column(self, column: str) -> list[str]:
        return sorted(t for t, cols in self.columns_by_table.items() if column in cols)


# --- step 1: strip strings and comments --------------------------------------

def strip_noise(expression: str) -> str:
    """Blank out string literals and comments, preserving length and positions.

    A hand-written scanner rather than a sequence of regex passes, because the
    cases that matter are exactly the ones sequential regexes get wrong: a ``--``
    inside a string literal is not a comment, and a ``'quoted identifier'`` is a
    *reference* that must survive while a ``"string literal"`` must not.

    Replaced characters become spaces so that tokens either side never merge.
    """
    out: list[str] = []
    index = 0
    length = len(expression)

    while index < length:
        char = expression[index]

        # Line comment: -- or //
        if char == "-" and expression.startswith("--", index):
            while index < length and expression[index] not in "\r\n":
                out.append(" ")
                index += 1
            continue
        if char == "/" and expression.startswith("//", index):
            while index < length and expression[index] not in "\r\n":
                out.append(" ")
                index += 1
            continue

        # Block comment: /* ... */
        if char == "/" and expression.startswith("/*", index):
            end = expression.find("*/", index + 2)
            stop = length if end == -1 else end + 2
            for position in range(index, stop):
                out.append("\n" if expression[position] in "\r\n" else " ")
            index = stop
            continue

        # String literal: "..." with "" as the escape.
        if char == '"':
            out.append(" ")
            index += 1
            while index < length:
                if expression[index] == '"':
                    if expression.startswith('""', index):
                        out.append("  ")
                        index += 2
                        continue
                    out.append(" ")
                    index += 1
                    break
                out.append("\n" if expression[index] in "\r\n" else " ")
                index += 1
            continue

        # Quoted identifier: '...' with '' as the escape. Kept verbatim.
        if char == "'":
            out.append(char)
            index += 1
            while index < length:
                out.append(expression[index])
                if expression[index] == "'":
                    if expression.startswith("''", index):
                        out.append(expression[index + 1])
                        index += 2
                        continue
                    index += 1
                    break
                index += 1
            continue

        out.append(char)
        index += 1

    return "".join(out)


def _unquote(text: str) -> str:
    return text.replace("''", "'")


# --- main entry point --------------------------------------------------------

def extract_references(
    expression: str | None,
    context: ResolutionContext,
    host_table: str | None = None,
) -> DaxReferences:
    """Find the model objects `expression` refers to.

    `host_table` is the table owning the measure or calculated column, used to
    resolve an unqualified ``[Name]`` in row context. Without it, an unqualified
    name that is not a measure cannot be resolved and is reported as such.
    """
    references = DaxReferences()
    if not expression or not expression.strip():
        return references

    scrubbed = strip_noise(expression)

    # VAR names are local to the expression, never model objects. A VAR that
    # shadows a measure name is still local.
    locals_ = {match.group(1).casefold() for match in _VAR_RE.finditer(scrubbed)}

    measures: set[str] = set()
    columns: set[str] = set()
    tables: set[str] = set()
    unresolved: set[UnresolvedReference] = set()

    consumed: list[tuple[int, int]] = []

    for match in _REFERENCE_RE.finditer(scrubbed):
        consumed.append(match.span())
        # `]]` inside brackets is an escaped closing bracket.
        name = match.group("name").strip().replace("]]", "]")
        quoted, bare = match.group("quoted"), match.group("bare")
        table = _unquote(quoted) if quoted is not None else bare

        if table:
            _resolve_qualified(table, name, context, measures, columns, tables,
                               unresolved)
        else:
            _resolve_unqualified(name, context, host_table, measures, columns,
                                 unresolved)

    _resolve_bare_identifiers(scrubbed, consumed, context, locals_, tables, unresolved)

    references.measures = sorted(measures)
    references.columns = sorted(columns)
    references.tables = sorted(tables)
    references.unresolved = sorted(unresolved, key=lambda u: (u.reason, u.token))
    return references


def _resolve_qualified(table: str, name: str, context: ResolutionContext,
                       measures: set[str], columns: set[str], tables: set[str],
                       unresolved: set[UnresolvedReference]) -> None:
    """`Table[Name]` - the table qualifier removes most of the ambiguity."""
    token = f"{table}[{name}]"

    if table not in context.tables:
        unresolved.add(UnresolvedReference(token, TABLE_NOT_FOUND))
        return

    tables.add(table)

    if context.has_column(table, name):
        columns.add(token)
    elif name in context.measures:
        # Legal in some tools, unusual in TMDL. Resolved, but worth surfacing.
        measures.add(name)
    else:
        unresolved.add(UnresolvedReference(token, COLUMN_NOT_FOUND_IN_TABLE))


def _resolve_unqualified(name: str, context: ResolutionContext,
                         host_table: str | None, measures: set[str],
                         columns: set[str],
                         unresolved: set[UnresolvedReference]) -> None:
    """`[Name]` - a measure, or a column of the host table in row context."""
    token = f"[{name}]"
    is_measure = name in context.measures
    in_host = bool(host_table) and context.has_column(host_table or "", name)

    if is_measure and in_host:
        # Both readings are valid; choosing one would be a guess.
        unresolved.add(UnresolvedReference(token, AMBIGUOUS_MEASURE_OR_COLUMN))
        return
    if is_measure:
        measures.add(name)
        return
    if in_host:
        columns.add(f"{host_table}[{name}]")
        return

    if context.tables_with_column(name):
        # It is a column somewhere, but not of the host table. Resolving it would
        # mean knowing the row context, which needs a real DAX grammar.
        unresolved.add(
            UnresolvedReference(token, UNQUALIFIED_COLUMN_NOT_IN_HOST_TABLE))
        return

    unresolved.add(UnresolvedReference(token, NAME_NOT_FOUND))


def _resolve_bare_identifiers(scrubbed: str, consumed: list[tuple[int, int]],
                              context: ResolutionContext, locals_: set[str],
                              tables: set[str],
                              unresolved: set[UnresolvedReference]) -> None:
    """Identifiers left over once every bracketed reference is accounted for."""
    masked = _mask(scrubbed, consumed)

    # Quoted table names standing alone, e.g. FILTER('My Table', ...)
    for match in re.finditer(r"'((?:[^']|'')*)'", masked):
        name = _unquote(match.group(1))
        if name in context.tables:
            tables.add(name)
        elif name.casefold() not in locals_:
            unresolved.add(UnresolvedReference(f"'{match.group(1)}'",
                                               UNRECOGNISED_IDENTIFIER))
    masked = _mask(masked, [m.span() for m in re.finditer(r"'(?:[^']|'')*'", masked)])

    for match in _IDENTIFIER_RE.finditer(masked):
        token = match.group(0)

        # A following '(' makes it a function call, whatever it is called.
        rest = masked[match.end():]
        if rest.lstrip().startswith("("):
            continue
        if token.casefold() in locals_:
            continue
        if token.upper() in KEYWORDS_AND_ENUMS:
            continue
        if token in context.tables:
            tables.add(token)
            continue
        unresolved.add(UnresolvedReference(token, UNRECOGNISED_IDENTIFIER))


def _mask(text: str, spans: list[tuple[int, int]]) -> str:
    """Blank out the given spans, keeping the string the same length."""
    if not spans:
        return text
    chars = list(text)
    for start, end in spans:
        for position in range(start, min(end, len(chars))):
            if chars[position] not in "\r\n":
                chars[position] = " "
    return "".join(chars)
