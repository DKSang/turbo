"""Turn TMDL text into a tree of blocks and properties.

Phase B task B2. TMDL is indentation-based, so parsing happens in two passes: this
module builds a generic tree, and `normalizer` maps that tree onto domain objects.
Splitting it this way means an unfamiliar TMDL construct still lands in the tree
and can be *reported* by the normalizer rather than vanishing.

Consumption tracking is the mechanism for that. The normalizer takes properties
and child nodes through `take_prop` / `take_children`, which mark them used;
whatever is left over is what nobody understood, and `unconsumed()` finds it.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Iterator

from .reader import ModelSource, TmdlFile

# Anything that opens a block. Used to tell a continuation line of a multi-line
# expression apart from a valueless flag or a nested object.
BLOCK_KEYWORDS = frozenset({
    "model", "database", "table", "column", "measure", "partition", "relationship",
    "expression", "hierarchy", "level", "role", "perspective", "culture",
    "annotation", "source", "ref", "changedProperty", "extendedProperty",
    "calculationGroup", "calculationItem", "variation", "tablePermission",
    "memberPermission", "linguisticMetadata", "queryGroup", "group",
    "createOrReplace", "translation", "object", "refreshPolicy", "dataSource",
    "namedExpression", "detailRowsDefinition", "defaultDetailRowsDefinition",
    "calculationItems", "sortByColumn",
})

# Blocks whose body may be a multi-line expression rather than nested objects.
# `linguisticMetadata` belongs here because its body is a JSON document, whose
# braces would otherwise be parsed as nested blocks.
EXPRESSION_BLOCKS = frozenset({
    "measure", "column", "expression", "calculationItem", "source",
    "tablePermission", "detailRowsDefinition", "defaultDetailRowsDefinition",
    "linguisticMetadata", "translation",
})

_PROPERTY_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$")
_BARE_FLAG_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
_TAB_WIDTH = 4

DOC_COMMENT_PREFIX = "///"

# TMDL fences an expression whose body would otherwise be mistaken for structure.
FENCE = "```"
LINE_COMMENT_PREFIX = "//"


class TmdlParseError(RuntimeError):
    """A TMDL document could not be turned into a tree.

    The tree parser is permissive by design - an unrecognised keyword becomes a
    node and an unrecognised property becomes a property, so ordinary "weird"
    TMDL does not raise. This exists for the cases that genuinely cannot produce a
    tree, and `parse_file` converts any of them into a reportable result rather
    than letting one bad document abort the run.
    """


@dataclass
class Node:
    keyword: str
    name: str = ""
    expression: str = ""
    description: str | None = None
    props: dict[str, str] = field(default_factory=dict)
    children: list["Node"] = field(default_factory=list)
    source_line: int = 0
    source_path: str | None = None

    consumed: bool = False
    consumed_props: set[str] = field(default_factory=set)

    # -- consumption-tracking accessors -------------------------------------

    def take_prop(self, key: str, default: str | None = None) -> str | None:
        self.consumed_props.add(key)
        return self.props.get(key, default)

    def take_flag(self, key: str) -> bool:
        """Read a boolean property.

        TMDL writes a set flag as a valueless line (``isKey``), which the parser
        stores as ``"true"``; an explicit ``isHidden: false`` must still be honoured.
        """
        self.consumed_props.add(key)
        if key not in self.props:
            return False
        return self.props[key].strip().lower() in ("", "true", "1")

    def take_props(self, *keys: str) -> None:
        """Mark properties as handled without reading them."""
        self.consumed_props.update(keys)

    def take_children(self, keyword: str, deep: bool = False) -> list["Node"]:
        """Claim child blocks by keyword.

        ``deep`` marks the whole subtree consumed, for a caller that is taking the block
        *wholesale* - deciding that nothing inside it is mapped. Without it, ``unconsumed()``
        descends into a consumed child and reports every property in it as unsupported, which
        turns a deliberate omission into a warning. That is the same reasoning ``unconsumed()``
        already applies in the other direction: reporting the outermost thing once beats
        reporting all of its innards.

        The default stays shallow, because a caller that claims a block and then reads its
        properties one by one still wants to hear about a property nobody read.
        """
        found = [c for c in self.children if c.keyword == keyword]
        for child in found:
            child.consumed = True
            if deep:
                child.consume_subtree()
        return found

    def consume_subtree(self) -> None:
        self.consumed = True
        self.consumed_props.update(self.props)
        for child in self.children:
            child.consume_subtree()

    def take_child(self, keyword: str) -> "Node | None":
        found = self.take_children(keyword)
        return found[0] if found else None

    def find(self, keyword: str) -> Iterator["Node"]:
        """Look without consuming."""
        for child in self.children:
            if child.keyword == keyword:
                yield child

    def first(self, keyword: str) -> "Node | None":
        return next(self.find(keyword), None)

    def unconsumed(self) -> Iterator[tuple["Node", str | None]]:
        """Yield (node, property) pairs nobody claimed, recursively.

        A property is reported as ``(self, key)``; an unclaimed child block is
        reported as ``(child, None)`` and its subtree is not descended into,
        because reporting the outermost unknown thing once is more useful than
        reporting all of its innards.
        """
        for key in sorted(set(self.props) - self.consumed_props):
            yield self, key
        for child in self.children:
            if not child.consumed:
                yield child, None
            else:
                yield from child.unconsumed()


@dataclass
class ParsedDocument:
    """One TMDL document, parsed. The tree is kept for the normalizer."""

    source_path: str
    roots: list[Node] = field(default_factory=list)
    error: str | None = None

    @property
    def ok(self) -> bool:
        return self.error is None


# --- TMDL name helpers -------------------------------------------------------


def unquote_identifier(text: str) -> str:
    """`'It''s Table'` -> `It's Table`; a bare name is returned unchanged."""
    text = text.strip()
    if len(text) >= 2 and text.startswith("'") and text.endswith("'"):
        return text[1:-1].replace("''", "'")
    return text


def split_qualified_name(text: str) -> tuple[str, str]:
    """Split a TMDL `Table.Column` reference into its two halves.

    Splitting on the first ``.`` is wrong: a quoted table name may contain one,
    as in ``'Sales.Detail'.amount``. Quoted segments are therefore scanned rather
    than split.
    """
    text = text.strip()
    if not text:
        return "", ""

    if text.startswith("'"):
        index = 1
        while index < len(text):
            if text[index] == "'":
                if text.startswith("''", index):
                    index += 2
                    continue
                break
            index += 1
        table = text[: index + 1]
        remainder = text[index + 1:].lstrip()
        if remainder.startswith("."):
            remainder = remainder[1:]
        return unquote_identifier(table), unquote_identifier(remainder)

    table, separator, column = text.partition(".")
    if not separator:
        return unquote_identifier(table), ""
    return unquote_identifier(table), unquote_identifier(column)


# --- document parsing --------------------------------------------------------


def _indent_width(line: str) -> int:
    width = 0
    for char in line:
        if char == "\t":
            width += _TAB_WIDTH
        elif char == " ":
            width += 1
        else:
            break
    return width


def _split_block(text: str) -> tuple[str, str, str]:
    """Return (keyword, name, expression) for a block-opening line."""
    head, separator, expression = text.partition(" = ")
    if not separator and text.endswith(" ="):
        head, expression = text[:-2].rstrip(), ""
    elif not separator and text.endswith("="):
        head, expression = text[:-1].rstrip(), ""

    tokens = head.split(None, 1)
    keyword = tokens[0] if tokens else ""
    name = tokens[1] if len(tokens) > 1 else ""
    return keyword, unquote_identifier(name), expression.strip()


# Blocks that legitimately follow an expression body and are metadata about the object, not
# part of its expression. They are written `keyword = value` or `keyword Name = value`, so
# the `key: value` property test does not catch them - which is how a real model ended up
# with `changedProperty = FormatString` glued onto the end of a measure's DAX.
_POST_EXPRESSION_BLOCKS = frozenset({
    "annotation", "changedProperty", "extendedProperty", "sortByColumn", "variation",
    "refreshPolicy", "detailRowsDefinition", "formatStringDefinition", "calculationItem",
    "partition", "column", "measure", "hierarchy", "level", "translation", "object",
    "linguisticMetadata", "source", "relationship", "table", "role", "perspective",
})


def _ends_expression(stripped: str, indent: int, body_indent: int) -> bool:
    """Does this line close the expression body it appears inside?

    Two signals have to agree, because either alone is wrong. The keyword alone would
    truncate DAX on a line that merely starts with a table called `column`; the indent alone
    would truncate on a closing bracket that happens to sit at the property level.

    So: the line must open one of the metadata blocks that can follow a body, AND it must be
    no deeper than the body itself. A continuation of the DAX is always indented at least as
    far as the body's first line.
    """
    if body_indent >= 0 and indent > body_indent:
        return False
    head = stripped.split(None, 1)[0].split("=", 1)[0].strip()
    return head in _POST_EXPRESSION_BLOCKS


def parse_document(text: str, source_path: str | None = None) -> list[Node]:
    """Parse one TMDL document into a list of top-level nodes."""
    roots: list[Node] = []
    # Stack of (indent_width, node). A None node marks the document root.
    stack: list[tuple[int, Node | None]] = [(-1, None)]
    # A block whose line ended in `=` with nothing after it: every deeper line
    # that is not a `key: value` property belongs to its expression.
    open_expression: Node | None = None
    open_expression_indent = -1
    # Indent of the first line of the expression body. Metadata blocks that follow the body
    # sit at or above that level, so it is what tells a `changedProperty = FormatString`
    # line apart from a line of DAX. See the guard below.
    open_expression_body_indent = -1
    # A ``` fenced expression: TMDL wraps a body in fences when it contains lines that would
    # otherwise be read as structure. Inside one, nothing is parsed.
    open_fence: Node | None = None
    open_fence_lines: list[str] = []
    # `///` lines accumulate and attach to the next block as its description.
    doc_comment: list[str] = []

    for number, raw in enumerate(text.replace("\r\n", "\n").split("\n"), start=1):
        # Inside a fence nothing is structure - not a keyword, not an indent, not a comment
        # marker. A fenced DAX table constructor legitimately contains commented-out lines
        # and lines beginning with `column`, and treating either as TMDL truncates the body.
        if open_fence is not None:
            if raw.strip() == FENCE:
                open_fence.expression = "\n".join(open_fence_lines).strip()
                open_fence = None
                open_fence_lines = []
            else:
                open_fence_lines.append(raw.strip())
            continue

        if not raw.strip():
            continue
        stripped = raw.strip()
        indent = _indent_width(raw)

        # A doc comment describes the next object. An ordinary comment does not.
        if stripped.startswith(DOC_COMMENT_PREFIX):
            doc_comment.append(stripped[len(DOC_COMMENT_PREFIX):].strip())
            continue
        if stripped.startswith(LINE_COMMENT_PREFIX):
            continue

        if open_expression is not None:
            if indent > open_expression_indent and not _ends_expression(
                stripped, indent, open_expression_body_indent
            ):
                if _PROPERTY_RE.match(stripped):
                    key, value = _PROPERTY_RE.match(stripped).groups()  # type: ignore[union-attr]
                    open_expression.props[key] = value
                else:
                    if open_expression_body_indent < 0:
                        open_expression_body_indent = indent
                    open_expression.expression = (
                        open_expression.expression + "\n" + stripped
                    ).strip()
                continue
            open_expression = None
            open_expression_indent = -1
            open_expression_body_indent = -1

        # The (-1, None) sentinel is never popped, because a real line's indent is
        # always >= 0, so the stack cannot empty and there is always a parent.
        while stack[-1][0] >= indent:
            stack.pop()
        parent = stack[-1][1]

        match = _PROPERTY_RE.match(stripped)
        if match:
            key, value = match.groups()
            if parent is None:
                roots.append(Node(keyword=key, expression=value, source_line=number,
                                  source_path=source_path))
            else:
                parent.props[key] = value
            doc_comment.clear()
            continue

        # A lone identifier is a valueless property - TMDL writes `isKey` rather
        # than `isKey: true`. Keywords that legitimately stand alone, such as
        # `source`, are excluded because they open a block.
        if (parent is not None
                and stripped not in BLOCK_KEYWORDS
                and _BARE_FLAG_RE.fullmatch(stripped)):
            parent.props[stripped] = "true"
            doc_comment.clear()
            continue

        keyword, name, expression = _split_block(stripped)

        node = Node(keyword=keyword, name=name, expression=expression,
                    source_line=number, source_path=source_path)
        if doc_comment:
            node.description = "\n".join(doc_comment).strip() or None
            doc_comment.clear()

        if parent is None:
            roots.append(node)
        else:
            parent.children.append(node)
        stack.append((indent, node))

        if expression == FENCE and keyword in EXPRESSION_BLOCKS:
            # A fenced body: everything up to the closing fence is the expression, verbatim.
            # Indentation cannot end it, and neither can a keyword - which matters, because
            # a fenced DAX table constructor contains lines starting with `column` and `(`
            # that the indent-and-keyword heuristic below would happily cut the body at.
            open_fence = node
            open_fence_lines = []
            node.expression = ""
            continue

        if stripped.endswith("=") and not expression and keyword in EXPRESSION_BLOCKS:
            open_expression = node
            open_expression_indent = indent

    if open_fence is not None:
        # An unterminated fence means the rest of the document was swallowed. Keep what was
        # collected rather than discarding it, but the document is malformed.
        open_fence.expression = "\n".join(open_fence_lines).strip()
        raise TmdlParseError(
            f"unterminated ``` expression starting at line {open_fence.source_line}")

    return roots


def parse_file(document: TmdlFile) -> ParsedDocument:
    """Parse one file, turning a parse failure into a reportable result."""
    try:
        roots = parse_document(document.text, document.relative_path)
    except (TmdlParseError, RecursionError, ValueError) as exc:
        # One unparseable document must not cost us the rest of the model, so the
        # failure is returned for the validator to report.
        return ParsedDocument(
            source_path=document.relative_path,
            error=f"{type(exc).__name__}: {exc}",
        )
    return ParsedDocument(source_path=document.relative_path, roots=roots)


def parse_source(source: ModelSource) -> list[ParsedDocument]:
    """Parse every document the reader managed to read, in a stable order."""
    return [parse_file(document) for document in source.documents]
