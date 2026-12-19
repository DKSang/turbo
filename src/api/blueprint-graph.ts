import type {
  BlueprintGraph,
  BlueprintGraphEdge,
  BlueprintGraphNode,
  BlueprintGraphScope,
  CompiledBlueprintScope,
  CompiledEdge,
  CompiledFactory,
  CompiledStage,
} from "../contracts/index.js";

const ROOT_SCOPE_ID = "root";

function resolveTargetNodeId(scopeId: string, stageName: string): string {
  return stageName === "end" ? `${scopeId}::end` : `${scopeId}::${stageName}`;
}

function orderedStageEntries(scope: CompiledBlueprintScope): readonly CompiledStage[] {
  const seen = new Set<string>();
  const ordered: CompiledStage[] = [];
  for (const name of scope.stageOrder) {
    const stage = scope.stages[name];
    if (stage !== undefined && !seen.has(name)) {
      seen.add(name);
      ordered.push(stage);
    }
  }
  for (const [name, stage] of Object.entries(scope.stages)) {
    if (!seen.has(name)) {
      seen.add(name);
      ordered.push(stage);
    }
  }
  return ordered;
}

function collectScope(
  scopeId: string,
  name: string,
  parentScopeId: string | undefined,
  scope: CompiledBlueprintScope,
  scopes: BlueprintGraphScope[],
  nodes: BlueprintGraphNode[],
  edges: BlueprintGraphEdge[],
): void {
  const nodeIds: string[] = [];
  const edgeIds: string[] = [];
  const childScopeIds: string[] = [];

  const startId = `${scopeId}::start`;
  const endId = `${scopeId}::end`;
  nodeIds.push(startId, endId);
  nodes.push({
    id: startId,
    kind: "start",
    scopeId,
    name: "start",
    worker: scope.worker,
    gates: [],
  });
  nodes.push({
    id: endId,
    kind: "end",
    scopeId,
    name: "end",
    worker: scope.worker,
    gates: [],
  });

  let edgeIndex = 0;
  const pushEdge = (from: string, compiledEdge: CompiledEdge): void => {
    const edgeId = `${scopeId}::edge::${edgeIndex}`;
    edgeIndex += 1;
    edgeIds.push(edgeId);
    edges.push({
      id: edgeId,
      scopeId,
      from,
      to: resolveTargetNodeId(scopeId, compiledEdge.stage),
      ...(compiledEdge.when !== undefined ? { when: compiledEdge.when } : {}),
      unconditional: compiledEdge.unconditional,
    });
  };

  for (const edge of scope.start) {
    pushEdge(startId, edge);
  }

  for (const stage of orderedStageEntries(scope)) {
    const stageId = `${scopeId}::${stage.name}`;
    nodeIds.push(stageId);
    nodes.push({
      id: stageId,
      kind: stage.kind,
      scopeId,
      name: stage.name,
      ...(stage.displayName !== undefined ? { displayName: stage.displayName } : {}),
      ...(stage.description !== undefined ? { description: stage.description } : {}),
      worker: stage.worker,
      ...(stage.inputs !== undefined ? { inputs: stage.inputs } : {}),
      ...(stage.outputs !== undefined ? { outputs: stage.outputs } : {}),
      ...(stage.outputFields !== undefined ? { outputFields: stage.outputFields } : {}),
      ...(stage.roleOverride !== undefined ? { roleOverride: stage.roleOverride } : {}),
      gates: stage.gates,
      ...(stage.kind === "leaf" ? { prompt: stage.prompt } : {}),
      ...(stage.kind === "leaf" && stage.promptFile !== undefined
        ? { promptFile: stage.promptFile }
        : {}),
    });

    for (const edge of stage.to) {
      pushEdge(stageId, edge);
    }

    if (stage.kind === "scope") {
      childScopeIds.push(stageId);
      collectScope(
        stageId,
        stage.name,
        scopeId,
        stage.scope,
        scopes,
        nodes,
        edges,
      );
    }
  }

  scopes.push({
    id: scopeId,
    ...(parentScopeId !== undefined ? { parentScopeId } : {}),
    name,
    worker: scope.worker,
    nodeIds,
    edgeIds,
    childScopeIds,
  });
}

/**
 * Projects a compiled factory blueprint (including nested scopes and disconnected stages) into a BlueprintGraph.
 */
export function buildBlueprintGraph(factory: CompiledFactory): BlueprintGraph {
  const scopes: BlueprintGraphScope[] = [];
  const nodes: BlueprintGraphNode[] = [];
  const edges: BlueprintGraphEdge[] = [];

  if (factory.blueprint === undefined) {
    const startId = `${ROOT_SCOPE_ID}::start`;
    const endId = `${ROOT_SCOPE_ID}::end`;
    nodes.push(
      {
        id: startId,
        kind: "start",
        scopeId: ROOT_SCOPE_ID,
        name: "start",
        worker: factory.foremanWorker,
        gates: [],
      },
      {
        id: endId,
        kind: "end",
        scopeId: ROOT_SCOPE_ID,
        name: "end",
        worker: factory.foremanWorker,
        gates: [],
      },
    );
    scopes.push({
      id: ROOT_SCOPE_ID,
      name: ROOT_SCOPE_ID,
      worker: factory.foremanWorker,
      nodeIds: [startId, endId],
      edgeIds: [],
      childScopeIds: [],
    });
  } else {
    collectScope(
      ROOT_SCOPE_ID,
      ROOT_SCOPE_ID,
      undefined,
      factory.blueprint,
      scopes,
      nodes,
      edges,
    );
  }

  return {
    factoryName: factory.name,
    foremanWorker: factory.foremanWorker,
    rootScopeId: ROOT_SCOPE_ID,
    scopes,
    nodes,
    edges,
  };
}

function sanitizeId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_]/g, "_");
}

function truncateLabel(text: string, maxLen = 72): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLen) {
    return normalized;
  }
  return `${normalized.slice(0, maxLen - 3)}...`;
}

function escapeMermaidLabel(text: string): string {
  return text
    .replace(/\r?\n/g, " ")
    .replace(/"/g, "#quot;")
    .replace(/[<>]/g, (ch) => (ch === "<" ? "#lt;" : "#gt;"));
}

function escapeDotString(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r?\n/g, "\\n");
}

function formatNodeMermaidLabel(node: BlueprintGraphNode): string {
  if (node.kind === "start") {
    return `start (${node.worker})`;
  }
  if (node.kind === "end") {
    return "end";
  }
  const title = node.displayName ?? node.name;
  const parts: string[] = [title, `[${node.worker}]`];
  if (node.gates.length > 0) {
    parts.push(`gate: ${node.gates.map((g) => g.name).join(", ")}`);
  }
  return parts.map(escapeMermaidLabel).join("<br/>");
}

function formatNodeDotLabel(node: BlueprintGraphNode): string {
  if (node.kind === "start") {
    return `start\\n(${escapeDotString(node.worker)})`;
  }
  if (node.kind === "end") {
    return "end";
  }
  const title = escapeDotString(node.displayName ?? node.name);
  const worker = escapeDotString(node.worker);
  const parts = [title, `[${worker}]`];
  if (node.gates.length > 0) {
    const gateNames = node.gates.map((g) => escapeDotString(g.name)).join(", ");
    parts.push(`gate: ${gateNames}`);
  }
  return parts.join("\\n");
}

/**
 * Renders a BlueprintGraph as a valid Mermaid flowchart TD definition with nested scope subgraphs.
 */
export function renderBlueprintMermaid(graph: BlueprintGraph): string {
  const scopeById = new Map<string, BlueprintGraphScope>();
  for (const scope of graph.scopes) {
    scopeById.set(scope.id, scope);
  }
  const nodeById = new Map<string, BlueprintGraphNode>();
  for (const node of graph.nodes) {
    nodeById.set(node.id, node);
  }
  const childScopeSet = new Set<string>();
  for (const scope of graph.scopes) {
    for (const childId of scope.childScopeIds) {
      childScopeSet.add(childId);
    }
  }

  const lines: string[] = ["flowchart TD"];

  const emitScope = (scopeId: string, indent: string): void => {
    const scope = scopeById.get(scopeId);
    if (scope === undefined) {
      return;
    }
    const isRoot = scopeId === graph.rootScopeId;
    if (!isRoot) {
      const scopeNode = nodeById.get(scopeId);
      const gateSuffix =
        scopeNode !== undefined && scopeNode.gates.length > 0
          ? ` | gate: ${scopeNode.gates.map((g) => g.name).join(", ")}`
          : "";
      const title = escapeMermaidLabel(
        `${scopeNode?.displayName ?? scope.name} [${scope.worker}]${gateSuffix}`,
      );
      lines.push(`${indent}subgraph sg_${sanitizeId(scopeId)}["${title}"]`);
    }
    const innerIndent = isRoot ? indent : `${indent}  `;
    for (const nodeId of scope.nodeIds) {
      const node = nodeById.get(nodeId);
      if (node === undefined) {
        continue;
      }
      if (childScopeSet.has(nodeId)) {
        emitScope(nodeId, innerIndent);
        continue;
      }
      const id = `n_${sanitizeId(nodeId)}`;
      const label = formatNodeMermaidLabel(node);
      if (node.kind === "start") {
        lines.push(`${innerIndent}${id}(["${label}"])`);
      } else if (node.kind === "end") {
        lines.push(`${innerIndent}${id}((("${label}")))`);
      } else if (node.gates.length > 0) {
        lines.push(`${innerIndent}${id}{{"${label}"}}`);
      } else {
        lines.push(`${innerIndent}${id}["${label}"]`);
      }
    }
    if (!isRoot) {
      lines.push(`${indent}end`);
    }
  };

  emitScope(graph.rootScopeId, "  ");

  const resolveEndpoint = (nodeId: string): string => {
    return childScopeSet.has(nodeId)
      ? `sg_${sanitizeId(nodeId)}`
      : `n_${sanitizeId(nodeId)}`;
  };

  for (const edge of graph.edges) {
    const from = resolveEndpoint(edge.from);
    const to = resolveEndpoint(edge.to);
    if (edge.when !== undefined && edge.when.trim().length > 0) {
      const label = escapeMermaidLabel(truncateLabel(edge.when, 56));
      lines.push(`  ${from} -->|"${label}"| ${to}`);
    } else {
      lines.push(`  ${from} --> ${to}`);
    }
  }

  return lines.join("\n");
}

/**
 * Renders a BlueprintGraph as a valid Graphviz DOT digraph with cluster subgraphs for nested scopes.
 */
export function renderBlueprintDot(graph: BlueprintGraph): string {
  const scopeById = new Map<string, BlueprintGraphScope>();
  for (const scope of graph.scopes) {
    scopeById.set(scope.id, scope);
  }
  const nodeById = new Map<string, BlueprintGraphNode>();
  for (const node of graph.nodes) {
    nodeById.set(node.id, node);
  }
  const childScopeSet = new Set<string>();
  for (const scope of graph.scopes) {
    for (const childId of scope.childScopeIds) {
      childScopeSet.add(childId);
    }
  }

  const lines: string[] = [
    `digraph "${escapeDotString(graph.factoryName)}" {`,
    "  compound=true;",
    "  rankdir=TB;",
    '  node [fontname="Helvetica", fontsize=11];',
    '  edge [fontname="Helvetica", fontsize=9];',
  ];

  const emitScope = (scopeId: string, indent: string): void => {
    const scope = scopeById.get(scopeId);
    if (scope === undefined) {
      return;
    }
    const isRoot = scopeId === graph.rootScopeId;
    if (!isRoot) {
      const scopeNode = nodeById.get(scopeId);
      const gateSuffix =
        scopeNode !== undefined && scopeNode.gates.length > 0
          ? `\ngate: ${scopeNode.gates.map((g) => g.name).join(", ")}`
          : "";
      const title = escapeDotString(
        `${scopeNode?.displayName ?? scope.name} [${scope.worker}]${gateSuffix}`,
      );
      lines.push(`${indent}subgraph "cluster_${sanitizeId(scopeId)}" {`);
      lines.push(`${indent}  label="${title}";`);
      lines.push(`${indent}  style="rounded,dashed";`);
    }
    const innerIndent = isRoot ? indent : `${indent}  `;
    for (const nodeId of scope.nodeIds) {
      const node = nodeById.get(nodeId);
      if (node === undefined) {
        continue;
      }
      if (childScopeSet.has(nodeId)) {
        emitScope(nodeId, innerIndent);
        continue;
      }
      const id = `n_${sanitizeId(nodeId)}`;
      const label = formatNodeDotLabel(node);
      if (node.kind === "start") {
        lines.push(`${innerIndent}${id} [label="${label}", shape=oval];`);
      } else if (node.kind === "end") {
        lines.push(`${innerIndent}${id} [label="${label}", shape=doublecircle];`);
      } else if (node.gates.length > 0) {
        lines.push(`${innerIndent}${id} [label="${label}", shape=box, style="rounded,bold"];`);
      } else {
        lines.push(`${innerIndent}${id} [label="${label}", shape=box, style="rounded"];`);
      }
    }
    if (!isRoot) {
      lines.push(`${indent}}`);
    }
  };

  emitScope(graph.rootScopeId, "  ");

  const resolveEndpoint = (nodeId: string): { readonly ref: string; readonly cluster?: string } => {
    const scope = scopeById.get(nodeId);
    if (scope !== undefined && childScopeSet.has(nodeId)) {
      return {
        ref: `n_${sanitizeId(`${nodeId}::start`)}`,
        cluster: `cluster_${sanitizeId(nodeId)}`,
      };
    }
    return { ref: `n_${sanitizeId(nodeId)}` };
  };

  for (const edge of graph.edges) {
    const from = resolveEndpoint(edge.from);
    const to = resolveEndpoint(edge.to);
    const attrs: string[] = [];
    if (edge.when !== undefined && edge.when.trim().length > 0) {
      attrs.push(`label="${escapeDotString(truncateLabel(edge.when, 56))}"`);
    }
    if (from.cluster !== undefined) {
      attrs.push(`ltail="${from.cluster}"`);
    }
    if (to.cluster !== undefined) {
      attrs.push(`lhead="${to.cluster}"`);
    }
    const attrStr = attrs.length > 0 ? ` [${attrs.join(", ")}]` : "";
    lines.push(`  ${from.ref} -> ${to.ref}${attrStr};`);
  }

  lines.push("}");
  return lines.join("\n");
}
