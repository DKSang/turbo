import type {
  CompiledGate,
  CompiledOutputField,
  StageRoleOverride,
} from "./compiled.js";

export interface BlueprintGraphNode {
  readonly id: string;
  readonly kind: "start" | "end" | "leaf" | "scope";
  readonly scopeId: string;
  readonly name: string;
  readonly displayName?: string;
  readonly description?: string;
  readonly worker: string;
  readonly inputs?: string;
  readonly outputs?: string;
  readonly outputFields?: readonly CompiledOutputField[];
  readonly roleOverride?: StageRoleOverride;
  readonly gates: readonly CompiledGate[];
  readonly prompt?: string;
  readonly promptFile?: string;
}

export interface BlueprintGraphEdge {
  readonly id: string;
  readonly scopeId: string;
  readonly from: string;
  readonly to: string;
  readonly when?: string;
  readonly unconditional: boolean;
}

export interface BlueprintGraphScope {
  readonly id: string;
  readonly parentScopeId?: string;
  readonly name: string;
  readonly worker: string;
  readonly nodeIds: readonly string[];
  readonly edgeIds: readonly string[];
  readonly childScopeIds: readonly string[];
}

export interface BlueprintGraph {
  readonly factoryName: string;
  readonly foremanWorker: string;
  readonly rootScopeId: string;
  readonly scopes: readonly BlueprintGraphScope[];
  readonly nodes: readonly BlueprintGraphNode[];
  readonly edges: readonly BlueprintGraphEdge[];
}
