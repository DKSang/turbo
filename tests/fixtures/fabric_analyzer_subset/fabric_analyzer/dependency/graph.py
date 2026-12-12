"""The dependency graph - nodes, edges, and cycle-safe traversal.

Phase D builds one graph per semantic model. Nodes are model objects and the report objects
that point at them; edges record *why* one depends on the other, because the edge type is
what later decides which usage signal gets set.

Traversal has to tolerate cycles. A measure that references itself is invalid DAX, but a
measure pair that references each other through a third is not obviously wrong to a parser,
and real models do contain chains deep enough that a naive walk is a stack risk. Every walk
here is iterative and keeps a visited set.
"""
from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass, field
from typing import Any, Iterable, Iterator

# Edge types. The first four come from the spec; the last is the addition this model's data
# forced - a field parameter makes an object reachable without any visual binding to it.
EDGE_DIRECT_REPORT = "direct_report_reference"
EDGE_DAX = "dax_reference"
EDGE_STRUCTURAL = "structural_relationship_endpoint"
EDGE_SECURITY = "security_role_filter_reference"
EDGE_FIELD_PARAMETER = "field_parameter_entry"

# Node kinds.
KIND_TABLE = "table"
KIND_COLUMN = "column"
KIND_MEASURE = "measure"
KIND_REPORT = "report"
KIND_PAGE = "page"
KIND_VISUAL = "visual"
KIND_RELATIONSHIP = "relationship"
KIND_ROLE = "role"
KIND_FIELD_PARAMETER = "field_parameter"
KIND_HIERARCHY = "hierarchy"


def object_id(kind: str, table: str, name: str = "") -> str:
    """The canonical identifier used everywhere downstream.

    `column:Sales[Amount]`, `measure:Sales[Total]`, `table:Sales`. One format, because Phase
    E and F join on these strings and a second format would silently fail to match rather
    than raise.
    """
    if kind == KIND_TABLE or not name:
        return f"{kind}:{table}"
    return f"{kind}:{table}[{name}]"


@dataclass
class Node:
    id: str
    kind: str
    table: str = ""
    name: str = ""
    label: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {"id": self.id, "kind": self.kind, "table": self.table,
                "name": self.name, "label": self.label}


@dataclass
class Edge:
    source: str
    target: str
    edge_type: str
    evidence: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {"from": self.source, "to": self.target,
                "dependency_type": self.edge_type, "evidence": self.evidence}


@dataclass
class DependencyGraph:
    nodes: dict[str, Node] = field(default_factory=dict)
    edges: list[Edge] = field(default_factory=list)

    def add_node(self, node: Node) -> Node:
        return self.nodes.setdefault(node.id, node)

    def add_edge(self, source: str, target: str, edge_type: str,
                 evidence: dict[str, Any] | None = None) -> None:
        self.edges.append(Edge(source, target, edge_type, evidence or {}))

    # -- indexes -------------------------------------------------------------

    def outgoing(self, edge_types: Iterable[str] | None = None) -> dict[str, list[Edge]]:
        wanted = set(edge_types) if edge_types else None
        index: dict[str, list[Edge]] = defaultdict(list)
        for edge in self.edges:
            if wanted is None or edge.edge_type in wanted:
                index[edge.source].append(edge)
        return index

    def incoming(self, edge_types: Iterable[str] | None = None) -> dict[str, list[Edge]]:
        wanted = set(edge_types) if edge_types else None
        index: dict[str, list[Edge]] = defaultdict(list)
        for edge in self.edges:
            if wanted is None or edge.edge_type in wanted:
                index[edge.target].append(edge)
        return index

    def targets_of(self, edge_type: str) -> set[str]:
        return {e.target for e in self.edges if e.edge_type == edge_type}

    # -- traversal -----------------------------------------------------------

    def reachable(self, roots: Iterable[str],
                  edge_types: Iterable[str]) -> set[str]:
        """Everything reachable from `roots` along the given edge types.

        A root appears in the result only when some other live object points at it, which is
        a genuine second fact about it - a measure offered by a field parameter *and* called
        by another measure carries both signals. Subtracting the roots would be tidier to
        read and would quietly collapse two independent facts into one, which is the exact
        thing Phase D is built not to do.
        """
        index = self.outgoing(edge_types)
        seen: set[str] = set()
        stack = list(roots)
        while stack:
            current = stack.pop()
            for edge in index.get(current, ()):
                if edge.target == current:
                    continue  # a self-reference is not a dependency
                if edge.target not in seen:
                    seen.add(edge.target)
                    stack.append(edge.target)
        return seen

    def paths_to(self, target: str, limit: int = 4) -> list[list[Edge]]:
        """Up to `limit` chains of edges that end at `target`, nearest first.

        Used for evidence, not analysis, so breadth-first and capped: a reader needs one
        convincing chain, not every chain.
        """
        index = self.incoming()
        found: list[list[Edge]] = []
        queue: list[tuple[str, list[Edge], set[str]]] = [(target, [], {target})]
        while queue and len(found) < limit:
            node, chain, visited = queue.pop(0)
            parents = index.get(node, ())
            if not parents and chain:
                found.append(chain)
                continue
            for edge in parents:
                if edge.source in visited:
                    continue
                extended = [edge, *chain]
                if len(found) + len(queue) >= limit * 4:
                    break
                if edge.source.startswith((f"{KIND_VISUAL}:", f"{KIND_RELATIONSHIP}:",
                                           f"{KIND_ROLE}:", f"{KIND_FIELD_PARAMETER}:")):
                    found.append(extended)
                    if len(found) >= limit:
                        break
                else:
                    queue.append((edge.source, extended, visited | {edge.source}))
        return found

    def to_dict(self) -> dict[str, Any]:
        return {
            "nodes": [self.nodes[i].to_dict() for i in sorted(self.nodes)],
            "edges": [e.to_dict() for e in sorted(
                self.edges, key=lambda e: (e.edge_type, e.source, e.target))],
        }

    def __iter__(self) -> Iterator[Node]:
        return iter(self.nodes.values())
