import { randomUUID } from "node:crypto";
import type {
  BlueprintEngine,
  ChildSpawnDirective,
  CompiledAutomation,
  CompiledBlueprintScope,
  CompiledEdge,
  CompiledFactory,
  CompiledGate,
  CompiledOutputField,
  CompiledRunner,
  CompiledScopeStage,
  CompiledStage,
  CompiledWorker,
  GateCheckpoint,
  HarnessAdapter,
  HarnessDriver,
  HarnessRegistry,
  HarnessTurnResult,
  HookEngine,
  NotificationDispatcher,
  PreparedHookSession,
  RepoAttachment,
  RepoRef,
  RunArtifact,
  RunArtifactKind,
  RunnerLease,
  RunnerManager,
  RunStore,
  StageTransitionCall,
  TokenUsage,
  WorkerRunRecord,
  WorkItemRecord,
  WorkItemStatus,
} from "../contracts/index.js";

const DEFAULT_MAX_STAGE_VISITS = 25;
const ENGINE_CONTEXT_KEY = "__engine";
const VALID_ARTIFACT_KINDS = new Set<RunArtifactKind>([
  "PLAN",
  "PULL_REQUEST",
  "SCREENSHOT",
  "FILE",
  "TRANSCRIPT",
  "DIFF",
]);

/**
 * Dependencies required to construct a DefaultBlueprintEngine.
 */
export interface BlueprintEngineDeps {
  readonly store: RunStore;
  readonly runners: RunnerManager;
  readonly harnesses: HarnessRegistry;
  readonly hooks: HookEngine;
  readonly resolveSecrets?: (
    names: readonly string[],
  ) => Readonly<Record<string, string>> | Promise<Readonly<Record<string, string>>>;
  readonly maxStageVisits?: number;
  readonly notifications?: NotificationDispatcher;
  readonly onWorkItemCompleted?: (params: {
    readonly factory: CompiledFactory;
    readonly workItem: WorkItemRecord;
  }) => Promise<void>;
  readonly enforceOutputValidation?: boolean;
}

interface ScopeFrameState {
  readonly scopePath: readonly string[];
  readonly scopeStageName?: string;
  readonly scopeWorker: string;
  currentStageName?: string;
  pendingPhase: "enter_scope" | "run_stage" | "check_gates" | "select_transition";
  driverRunId?: string;
  readonly parentDriverRunId?: string;
  nextGateIndex: number;
}

interface WorkerSessionCheckpoint {
  readonly workerName: string;
  sessionId: string;
  readonly runId: string;
  turnCount: number;
  readonly driver: HarnessDriver;
  readonly model: string;
  usage?: TokenUsage;
  hasTranscriptArtifact?: boolean;
  hasDiffArtifact?: boolean;
}

interface PendingGateState {
  readonly gateId: string;
  readonly stageName: string;
  readonly gateName: string;
  readonly workerName: string;
  readonly gateIndex: number;
}

interface EngineCheckpointState {
  readonly branchName: string;
  readonly baseRefs?: Readonly<Record<string, string>>;
  readonly scopeStack: ScopeFrameState[];
  readonly workerSessions: Record<string, WorkerSessionCheckpoint>;
  stageVisits: number;
  lastStageName?: string;
  lastWorkerName?: string;
  lastOutputs?: Readonly<Record<string, unknown>>;
  lastSummary?: string;
  lastOutputText?: string;
  readonly gateAnswers: Record<string, string>;
  pendingGate?: PendingGateState;
}

interface ActiveWorkerRuntime {
  readonly checkpoint: WorkerSessionCheckpoint;
  readonly worker: CompiledWorker;
  readonly adapter: HarnessAdapter;
  readonly lease: RunnerLease;
  readonly hooks: PreparedHookSession;
  readonly env: Readonly<Record<string, string>> | undefined;
  reportedDenials: number;
}

interface LocatedStage {
  readonly scopePath: readonly string[];
  readonly scopeChain: readonly {
    readonly scopePath: readonly string[];
    readonly scopeStageName?: string;
    readonly scope: CompiledBlueprintScope;
  }[];
  readonly stage: CompiledStage;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mergeUsage(
  prev: TokenUsage | undefined,
  next: TokenUsage | undefined,
): TokenUsage | undefined {
  if (prev === undefined) {
    return next;
  }
  if (next === undefined) {
    return prev;
  }
  const cacheReadTokens =
    prev.cacheReadTokens !== undefined || next.cacheReadTokens !== undefined
      ? (prev.cacheReadTokens ?? 0) + (next.cacheReadTokens ?? 0)
      : undefined;
  const cacheWriteTokens =
    prev.cacheWriteTokens !== undefined || next.cacheWriteTokens !== undefined
      ? (prev.cacheWriteTokens ?? 0) + (next.cacheWriteTokens ?? 0)
      : undefined;
  const totalCostUsd =
    prev.totalCostUsd !== undefined || next.totalCostUsd !== undefined
      ? (prev.totalCostUsd ?? 0) + (next.totalCostUsd ?? 0)
      : undefined;
  return {
    inputTokens: prev.inputTokens + next.inputTokens,
    outputTokens: prev.outputTokens + next.outputTokens,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(totalCostUsd !== undefined ? { totalCostUsd } : {}),
  };
}

function combinePrompts(primary: string, secondary: string): string {
  const a = primary.trim();
  const b = secondary.trim();
  if (a.length === 0) {
    return b;
  }
  if (b.length === 0) {
    return a;
  }
  return `${a}\n\n${b}`;
}

function repoKey(repo: {
  readonly codeForge?: string;
  readonly owner: string;
  readonly name: string;
}): string {
  return `${repo.codeForge ?? ""}:${repo.owner}/${repo.name}`;
}

function resolveWorkerRequiredRepos(
  factory: CompiledFactory,
  worker: CompiledWorker,
): readonly RepoAttachment[] {
  const resolved: RepoAttachment[] = [];
  const seen = new Set<string>();

  for (const repo of factory.repositories) {
    if (!repo.deferred) {
      const key = repoKey(repo);
      if (!seen.has(key)) {
        seen.add(key);
        resolved.push(repo);
      }
    }
  }

  for (const ref of worker.requiredRepos) {
    const matches = factory.repositories.filter((repo) => {
      if (repo.owner !== ref.owner || repo.name !== ref.name) {
        return false;
      }
      if (ref.codeForge !== undefined && repo.codeForge !== ref.codeForge) {
        return false;
      }
      return true;
    });
    if (matches.length === 0) {
      throw new Error(
        `Worker "${worker.name}" requires unknown repository "${ref.owner}/${ref.name}"`,
      );
    }
    if (matches.length > 1) {
      throw new Error(
        `Worker "${worker.name}" repository reference "${ref.owner}/${ref.name}" is ambiguous without codeForge`,
      );
    }
    const match = matches[0];
    if (match !== undefined) {
      const key = repoKey(match);
      if (!seen.has(key)) {
        seen.add(key);
        resolved.push(match);
      }
    }
  }

  return resolved;
}

function resolveWorkerRunner(
  factory: CompiledFactory,
  worker: CompiledWorker,
): CompiledRunner {
  if (worker.runner !== undefined) {
    const runner = factory.runners[worker.runner];
    if (runner === undefined) {
      throw new Error(
        `Worker "${worker.name}" references unknown runner "${worker.runner}"`,
      );
    }
    return runner;
  }
  const preferred = factory.runners["default"] ?? factory.runners["local"];
  if (preferred !== undefined) {
    return preferred;
  }
  const firstKey = Object.keys(factory.runners)[0];
  if (firstKey !== undefined) {
    const first = factory.runners[firstKey];
    if (first !== undefined) {
      return first;
    }
  }
  throw new Error(`No runner configured for worker "${worker.name}"`);
}

function resolveDriverAndModel(
  harnesses: HarnessRegistry,
  worker: CompiledWorker,
): {
  readonly driver: HarnessDriver;
  readonly model: string;
  readonly reasoningLevel?: string;
  readonly adapter: HarnessAdapter;
} {
  if (worker.harness !== undefined) {
    const harnessType = worker.harness.type;
    if (harnessType.trim().length === 0) {
      throw new Error(`Worker "${worker.name}" has an empty harness driver`);
    }
    if (harnesses.has !== undefined && !harnesses.has(harnessType)) {
      throw new Error(
        `Worker "${worker.name}" uses unsupported harness driver "${harnessType}"`,
      );
    }
    const adapter = harnesses.get(harnessType);
    return {
      driver: harnessType,
      model: worker.harness.model,
      reasoningLevel: worker.harness.reasoningLevel,
      adapter,
    };
  }
  if (worker.model === undefined || worker.model.length === 0) {
    throw new Error(
      `Worker "${worker.name}" has neither harness nor model configured`,
    );
  }
  try {
    const agyAdapter = harnesses.get("agy");
    return {
      driver: "agy",
      model: worker.model,
      adapter: agyAdapter,
    };
  } catch {
    const claudeAdapter = harnesses.get("claude-code");
    return {
      driver: "claude-code",
      model: worker.model,
      adapter: claudeAdapter,
    };
  }
}

function applyAutomationWorkerOverrides(
  worker: CompiledWorker,
  automation: CompiledAutomation,
): CompiledWorker {
  const mergedRepos: RepoRef[] = [...worker.requiredRepos];
  const seen = new Set(mergedRepos.map((r) => repoKey(r)));
  for (const repo of automation.requiredRepos ?? []) {
    const key = repoKey(repo);
    if (!seen.has(key)) {
      seen.add(key);
      mergedRepos.push(repo);
    }
  }

  let model = worker.model;
  let harness = worker.harness;
  if (automation.harness !== undefined) {
    harness = automation.harness;
    model = undefined;
  } else if (automation.model !== undefined) {
    model = automation.model;
    harness = undefined;
  }

  return {
    ...worker,
    model,
    harness,
    runner: automation.runner ?? worker.runner,
    secrets: automation.secrets ?? worker.secrets,
    mcpServers: automation.mcpServers ?? worker.mcpServers,
    requiredRepos: mergedRepos,
  };
}

function locateStageInScope(
  scope: CompiledBlueprintScope,
  targetStageName: string,
  scopePath: readonly string[],
  scopeChain: readonly {
    readonly scopePath: readonly string[];
    readonly scopeStageName?: string;
    readonly scope: CompiledBlueprintScope;
  }[],
): LocatedStage | undefined {
  const direct = scope.stages[targetStageName];
  if (direct !== undefined) {
    return {
      scopePath,
      scopeChain,
      stage: direct,
    };
  }
  for (const stage of Object.values(scope.stages)) {
    if (stage.kind === "scope") {
      const childPath = [...scopePath, stage.name];
      const childChain = [
        ...scopeChain,
        {
          scopePath: childPath,
          scopeStageName: stage.name,
          scope: stage.scope,
        },
      ];
      const found = locateStageInScope(
        stage.scope,
        targetStageName,
        childPath,
        childChain,
      );
      if (found !== undefined) {
        return found;
      }
    }
  }
  return undefined;
}

function resolveScopeByPath(
  root: CompiledBlueprintScope,
  scopePath: readonly string[],
): CompiledBlueprintScope {
  let current = root;
  for (const segment of scopePath) {
    const stage = current.stages[segment];
    if (stage === undefined || stage.kind !== "scope") {
      throw new Error(`Invalid blueprint scope path: "${scopePath.join("/")}"`);
    }
    current = stage.scope;
  }
  return current;
}

function buildContextWithCheckpoint(
  baseContext: Readonly<Record<string, unknown>>,
  checkpoint: EngineCheckpointState,
): Readonly<Record<string, unknown>> {
  return {
    ...baseContext,
    branchName: checkpoint.branchName,
    [ENGINE_CONTEXT_KEY]: checkpoint,
  };
}

function extractBaseContext(
  context: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const baseContext: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(context)) {
    if (k !== ENGINE_CONTEXT_KEY) {
      baseContext[k] = v;
    }
  }
  return baseContext;
}

function parseArtifactEntry(raw: unknown): RunArtifact | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const kind = raw["kind"];
  const title = raw["title"];
  if (
    typeof kind !== "string" ||
    !VALID_ARTIFACT_KINDS.has(kind as RunArtifactKind) ||
    typeof title !== "string" ||
    title.trim().length === 0
  ) {
    return undefined;
  }
  const id =
    typeof raw["id"] === "string" && raw["id"].trim().length > 0
      ? raw["id"]
      : randomUUID();
  const createdAt =
    typeof raw["createdAt"] === "string" && raw["createdAt"].trim().length > 0
      ? raw["createdAt"]
      : new Date().toISOString();
  return {
    id,
    kind: kind as RunArtifactKind,
    title,
    ...(typeof raw["uri"] === "string" ? { uri: raw["uri"] } : {}),
    ...(typeof raw["path"] === "string" ? { path: raw["path"] } : {}),
    ...(typeof raw["mimeType"] === "string"
      ? { mimeType: raw["mimeType"] }
      : {}),
    ...(isRecord(raw["metadata"])
      ? { metadata: raw["metadata"] as Readonly<Record<string, unknown>> }
      : {}),
    createdAt,
  };
}

function extractCheckpointFromContext(
  context: Readonly<Record<string, unknown>>,
): EngineCheckpointState {
  const raw = context[ENGINE_CONTEXT_KEY];
  if (!isRecord(raw)) {
    throw new Error("Work item context is missing serialized engine state");
  }
  if (
    typeof raw["branchName"] !== "string" ||
    !Array.isArray(raw["scopeStack"]) ||
    !isRecord(raw["workerSessions"]) ||
    typeof raw["stageVisits"] !== "number"
  ) {
    throw new Error("Work item serialized engine state is malformed");
  }

  const scopeStack: ScopeFrameState[] = [];
  for (const frame of raw["scopeStack"]) {
    if (
      !isRecord(frame) ||
      !Array.isArray(frame["scopePath"]) ||
      typeof frame["scopeWorker"] !== "string" ||
      typeof frame["pendingPhase"] !== "string"
    ) {
      throw new Error("Serialized scope stack frame is malformed");
    }
    const pendingPhase = frame["pendingPhase"];
    if (
      pendingPhase !== "enter_scope" &&
      pendingPhase !== "run_stage" &&
      pendingPhase !== "check_gates" &&
      pendingPhase !== "select_transition"
    ) {
      throw new Error(`Invalid scope frame phase: "${pendingPhase}"`);
    }
    scopeStack.push({
      scopePath: frame["scopePath"].map((item) => String(item)),
      scopeStageName:
        typeof frame["scopeStageName"] === "string"
          ? frame["scopeStageName"]
          : undefined,
      scopeWorker: frame["scopeWorker"],
      currentStageName:
        typeof frame["currentStageName"] === "string"
          ? frame["currentStageName"]
          : undefined,
      pendingPhase,
      driverRunId:
        typeof frame["driverRunId"] === "string"
          ? frame["driverRunId"]
          : undefined,
      parentDriverRunId:
        typeof frame["parentDriverRunId"] === "string"
          ? frame["parentDriverRunId"]
          : undefined,
      nextGateIndex:
        typeof frame["nextGateIndex"] === "number" ? frame["nextGateIndex"] : 0,
    });
  }

  const workerSessions: Record<string, WorkerSessionCheckpoint> = {};
  for (const [name, session] of Object.entries(raw["workerSessions"])) {
    if (
      !isRecord(session) ||
      typeof session["workerName"] !== "string" ||
      typeof session["sessionId"] !== "string" ||
      typeof session["runId"] !== "string" ||
      typeof session["turnCount"] !== "number" ||
      typeof session["driver"] !== "string" ||
      typeof session["model"] !== "string"
    ) {
      throw new Error(`Serialized worker session "${name}" is malformed`);
    }
    const driver = session["driver"];
    if (driver.trim().length === 0) {
      throw new Error(`Invalid serialized driver "${driver}"`);
    }
    workerSessions[name] = {
      workerName: session["workerName"],
      sessionId: session["sessionId"],
      runId: session["runId"],
      turnCount: session["turnCount"],
      driver,
      model: session["model"],
      usage: isRecord(session["usage"])
        ? (session["usage"] as unknown as TokenUsage)
        : undefined,
      hasTranscriptArtifact: session["hasTranscriptArtifact"] === true,
      hasDiffArtifact: session["hasDiffArtifact"] === true,
    };
  }

  const gateAnswers: Record<string, string> = {};
  if (isRecord(raw["gateAnswers"])) {
    for (const [key, val] of Object.entries(raw["gateAnswers"])) {
      if (typeof val === "string") {
        gateAnswers[key] = val;
      }
    }
  }

  let pendingGate: PendingGateState | undefined;
  if (isRecord(raw["pendingGate"])) {
    const pg = raw["pendingGate"];
    if (
      typeof pg["gateId"] === "string" &&
      typeof pg["stageName"] === "string" &&
      typeof pg["gateName"] === "string" &&
      typeof pg["workerName"] === "string" &&
      typeof pg["gateIndex"] === "number"
    ) {
      pendingGate = {
        gateId: pg["gateId"],
        stageName: pg["stageName"],
        gateName: pg["gateName"],
        workerName: pg["workerName"],
        gateIndex: pg["gateIndex"],
      };
    }
  }

  return {
    branchName: raw["branchName"],
    baseRefs: isRecord(raw["baseRefs"])
      ? (raw["baseRefs"] as Readonly<Record<string, string>>)
      : undefined,
    scopeStack,
    workerSessions,
    stageVisits: raw["stageVisits"],
    lastStageName:
      typeof raw["lastStageName"] === "string"
        ? raw["lastStageName"]
        : undefined,
    lastWorkerName:
      typeof raw["lastWorkerName"] === "string"
        ? raw["lastWorkerName"]
        : undefined,
    lastOutputs: isRecord(raw["lastOutputs"])
      ? (raw["lastOutputs"] as Readonly<Record<string, unknown>>)
      : undefined,
    lastSummary:
      typeof raw["lastSummary"] === "string" ? raw["lastSummary"] : undefined,
    lastOutputText:
      typeof raw["lastOutputText"] === "string"
        ? raw["lastOutputText"]
        : undefined,
    gateAnswers,
    pendingGate,
  };
}

function formatEdgeOptions(edges: readonly CompiledEdge[]): string {
  return edges
    .map((edge) =>
      edge.when !== undefined
        ? `- ${edge.stage}: when ${edge.when}`
        : `- ${edge.stage}: unconditional`,
    )
    .join("\n");
}

function collectOutputValidationErrors(params: {
  readonly outputFields: readonly CompiledOutputField[] | undefined;
  readonly outputs: Readonly<Record<string, unknown>> | undefined;
  readonly enforceRequired: boolean;
}): string[] {
  const fields = params.outputFields;
  if (fields === undefined || fields.length === 0) {
    return [];
  }
  const errors: string[] = [];
  const outputs = params.outputs;

  for (const field of fields) {
    const rawValue =
      outputs !== undefined && Object.prototype.hasOwnProperty.call(outputs, field.name)
        ? outputs[field.name]
        : undefined;
    const hasValue =
      rawValue !== undefined &&
      rawValue !== null &&
      (typeof rawValue !== "string" || rawValue.trim().length > 0);

    if (params.enforceRequired && field.required && !hasValue) {
      errors.push(`Missing required output field "${field.name}"`);
      continue;
    }

    if (
      hasValue &&
      field.allowedValues !== undefined &&
      field.allowedValues.length > 0
    ) {
      const stringValue =
        typeof rawValue === "string"
          ? rawValue.trim()
          : typeof rawValue === "boolean" || typeof rawValue === "number"
            ? String(rawValue)
            : undefined;
      if (
        stringValue === undefined ||
        !field.allowedValues.includes(stringValue)
      ) {
        errors.push(
          `Output field "${field.name}" value ${JSON.stringify(rawValue)} is not in allowed values [${field.allowedValues.join(", ")}]`,
        );
      }
    }
  }
  return errors;
}

function formatStageOutputsSpec(
  outputs: string | undefined,
  outputFields: readonly CompiledOutputField[] | undefined,
): string | undefined {
  if (outputs !== undefined && outputs.length > 0) {
    return outputs;
  }
  if (outputFields === undefined || outputFields.length === 0) {
    return undefined;
  }
  return outputFields
    .map((f) =>
      f.allowedValues !== undefined && f.allowedValues.length > 0
        ? `${f.name}: one of ${f.allowedValues.join(", ")} (${f.description})`
        : `${f.name}: ${f.description}`,
    )
    .join("\n");
}

function formatStagePrompt(params: {
  readonly workItemPrompt: string;
  readonly stagePrompt: string;
  readonly stageName: string;
  readonly inputs?: string;
  readonly outputs?: string;
  readonly outputFields?: readonly CompiledOutputField[];
  readonly gates: readonly CompiledGate[];
  readonly edges: readonly CompiledEdge[];
  readonly state: EngineCheckpointState;
}): string {
  const sections: string[] = [
    `Work Item Prompt:\n${params.workItemPrompt}`,
    `Stage "${params.stageName}" Instructions:\n${params.stagePrompt}`,
  ];
  if (params.inputs !== undefined && params.inputs.length > 0) {
    sections.push(`Expected Stage Inputs:\n${params.inputs}`);
  }
  const effectiveOutputs = formatStageOutputsSpec(
    params.outputs,
    params.outputFields,
  );
  if (effectiveOutputs !== undefined && effectiveOutputs.length > 0) {
    sections.push(`Expected Stage Outputs:\n${effectiveOutputs}`);
  }
  if (params.state.lastStageName !== undefined) {
    const handoffLines = [
      `Previous Stage: ${params.state.lastStageName} (worker: ${params.state.lastWorkerName ?? "unknown"})`,
    ];
    if (params.state.lastSummary !== undefined) {
      handoffLines.push(`Previous Summary: ${params.state.lastSummary}`);
    }
    if (params.state.lastOutputs !== undefined) {
      handoffLines.push(
        `Previous Outputs: ${JSON.stringify(params.state.lastOutputs)}`,
      );
    }
    sections.push(handoffLines.join("\n"));
  }
  if (Object.keys(params.state.gateAnswers).length > 0) {
    sections.push(
      `Gate Answers:\n${JSON.stringify(params.state.gateAnswers)}`,
    );
  }
  if (params.gates.length > 0) {
    const gateLines = params.gates.map(
      (g) =>
        `- ${g.name}${g.when !== undefined ? ` (when: ${g.when})` : " (unconditional)"}: ${g.prompt} [outputs: ${g.outputs}]`,
    );
    sections.push(`Declared Gates:\n${gateLines.join("\n")}`);
  }
  if (params.edges.length > 0) {
    sections.push(`Outgoing Transitions:\n${formatEdgeOptions(params.edges)}`);
  }
  return sections.join("\n\n");
}

function formatRoutingPrompt(params: {
  readonly workItemPrompt: string;
  readonly label: string;
  readonly edges: readonly CompiledEdge[];
  readonly state: EngineCheckpointState;
}): string {
  const sections: string[] = [
    `Work Item Prompt:\n${params.workItemPrompt}`,
    `Select next stage for ${params.label}. Choose one of:\n${formatEdgeOptions(params.edges)}`,
  ];
  if (params.state.lastSummary !== undefined) {
    sections.push(`Last Summary:\n${params.state.lastSummary}`);
  }
  if (params.state.lastOutputs !== undefined) {
    sections.push(`Last Outputs:\n${JSON.stringify(params.state.lastOutputs)}`);
  }
  if (Object.keys(params.state.gateAnswers).length > 0) {
    sections.push(
      `Gate Answers:\n${JSON.stringify(params.state.gateAnswers)}`,
    );
  }
  return sections.join("\n\n");
}

function formatGateResumePrompt(params: {
  readonly workItemPrompt: string;
  readonly gate: GateCheckpoint;
  readonly edges: readonly CompiledEdge[];
  readonly state: EngineCheckpointState;
}): string {
  const sections: string[] = [
    `Work Item Prompt:\n${params.workItemPrompt}`,
    `Gate "${params.gate.gateName}" on stage "${params.gate.stageName}" answered.`,
    `Gate Prompt: ${params.gate.prompt}`,
    `Expected Outputs: ${params.gate.expectedOutputs}`,
    `Human Answer: ${params.gate.answer ?? ""}${params.gate.answeredBy !== undefined ? ` (by ${params.gate.answeredBy})` : ""}`,
  ];
  if (params.edges.length > 0) {
    sections.push(
      `Select outgoing transition:\n${formatEdgeOptions(params.edges)}`,
    );
  }
  if (params.state.lastSummary !== undefined) {
    sections.push(`Last Summary:\n${params.state.lastSummary}`);
  }
  return sections.join("\n\n");
}

function formatForemanSynthesisPrompt(params: {
  readonly workItem: WorkItemRecord;
  readonly state: EngineCheckpointState;
}): string {
  const artifactSummaries = params.workItem.artifacts.map((a) => ({
    kind: a.kind,
    title: a.title,
    ...(a.uri !== undefined ? { uri: a.uri } : {}),
    ...(a.path !== undefined ? { path: a.path } : {}),
  }));
  const sections: string[] = [
    `Work Item Prompt:\n${params.workItem.prompt}`,
    `Synthesize the final delivery summary for completed work item "${params.workItem.title}" (${params.workItem.id}).`,
    `Last Stage: ${params.state.lastStageName ?? "unknown"} (worker: ${params.state.lastWorkerName ?? "unknown"})`,
  ];
  if (params.state.lastSummary !== undefined) {
    sections.push(`Last Summary:\n${params.state.lastSummary}`);
  }
  if (params.state.lastOutputs !== undefined) {
    sections.push(`Last Outputs:\n${JSON.stringify(params.state.lastOutputs)}`);
  }
  if (artifactSummaries.length > 0) {
    sections.push(`Delivered Artifacts:\n${JSON.stringify(artifactSummaries)}`);
  }
  sections.push(
    "Respond with a concise final synthesis of what was delivered, verified, and any remaining follow-ups.",
  );
  return sections.join("\n\n");
}

function formatAskForemanPrompt(params: {
  readonly workItem: WorkItemRecord;
  readonly question: string;
  readonly recentEvents: readonly {
    readonly timestamp: string;
    readonly type: string;
    readonly stageName?: string;
    readonly workerName?: string;
  }[];
  readonly runs: readonly WorkerRunRecord[];
  readonly openGates: readonly GateCheckpoint[];
}): string {
  const sections: string[] = [
    `Read-only Status Question:\n${params.question}`,
    [
      `Work Item: ${params.workItem.id} (${params.workItem.title})`,
      `Status: ${params.workItem.status}`,
      `Current Stage: ${params.workItem.currentStage ?? "none"}`,
      `Active Worker: ${params.workItem.activeWorker ?? "none"}`,
      `Original Prompt: ${params.workItem.prompt}`,
    ].join("\n"),
  ];
  if (params.workItem.artifacts.length > 0) {
    sections.push(
      `Artifacts:\n${JSON.stringify(
        params.workItem.artifacts.map((a) => ({
          kind: a.kind,
          title: a.title,
          uri: a.uri,
          path: a.path,
        })),
      )}`,
    );
  }
  if (params.openGates.length > 0) {
    sections.push(
      `Open Gates:\n${JSON.stringify(
        params.openGates.map((g) => ({
          id: g.id,
          gateName: g.gateName,
          stageName: g.stageName,
          prompt: g.prompt,
        })),
      )}`,
    );
  }
  if (params.runs.length > 0) {
    sections.push(
      `Worker Runs:\n${JSON.stringify(
        params.runs.map((r) => ({
          workerName: r.workerName,
          stageName: r.stageName,
          status: r.status,
          model: r.model,
        })),
      )}`,
    );
  }
  if (params.recentEvents.length > 0) {
    sections.push(
      `Recent Events:\n${params.recentEvents
        .map(
          (e) =>
            `- [${e.timestamp}] ${e.type}${e.stageName ? ` stage=${e.stageName}` : ""}${e.workerName ? ` worker=${e.workerName}` : ""}`,
        )
        .join("\n")}`,
    );
  }
  sections.push(
    "Answer the question concisely using only the observed work item state. Do not modify files or emit transition/gate directives.",
  );
  return sections.join("\n\n");
}

function formatFollowupPrompt(params: {
  readonly prompt: string;
  readonly author?: string;
  readonly stageName?: string;
  readonly edges?: readonly CompiledEdge[];
}): string {
  const sections: string[] = [
    `Human Follow-up${params.author !== undefined ? ` (from ${params.author})` : ""}:\n${params.prompt}`,
  ];
  if (params.stageName !== undefined) {
    sections.push(`Current Stage: ${params.stageName}`);
  }
  if (params.edges !== undefined && params.edges.length > 0) {
    sections.push(`Available Transitions:\n${formatEdgeOptions(params.edges)}`);
  }
  return sections.join("\n\n");
}

/**
 * DefaultBlueprintEngine orchestrates Open Factory Spec v0.2.0 blueprints,
 * warm worker sessions, cross-worker child runs, nested scopes, and durable gates.
 */
export class DefaultBlueprintEngine implements BlueprintEngine {
  private readonly deps: BlueprintEngineDeps;
  private readonly maxStageVisits: number;
  private readonly cancelledWorkItems = new Set<string>();
  private readonly transcriptLinesByRunId = new Map<string, string[]>();

  constructor(deps: BlueprintEngineDeps) {
    this.deps = deps;
    const configuredMax = deps.maxStageVisits ?? DEFAULT_MAX_STAGE_VISITS;
    if (!Number.isInteger(configuredMax) || configuredMax <= 0) {
      throw new Error(
        `maxStageVisits must be a positive integer (got ${configuredMax})`,
      );
    }
    this.maxStageVisits = configuredMax;
  }

  private async emitEvent(params: {
    readonly workItemId: string;
    readonly runId?: string;
    readonly type: string;
    readonly stageName?: string;
    readonly workerName?: string;
    readonly payload?: Readonly<Record<string, unknown>>;
  }): Promise<void> {
    await this.deps.store.appendEvent({
      id: randomUUID(),
      workItemId: params.workItemId,
      runId: params.runId,
      timestamp: new Date().toISOString(),
      type: params.type,
      stageName: params.stageName,
      workerName: params.workerName,
      payload: params.payload ?? {},
    });
  }

  private async recordArtifactsFromOutputs(
    workItemId: string,
    outputs: Readonly<Record<string, unknown>> | undefined,
  ): Promise<void> {
    if (outputs === undefined) {
      return;
    }
    const candidates: unknown[] = [];
    if (Array.isArray(outputs["artifacts"])) {
      candidates.push(...outputs["artifacts"]);
    }
    if (isRecord(outputs["artifact"])) {
      candidates.push(outputs["artifact"]);
    }
    for (const candidate of candidates) {
      const artifact = parseArtifactEntry(candidate);
      if (artifact !== undefined) {
        await this.deps.store.addArtifact(workItemId, artifact);
      }
    }
  }

  private async resolveScopedSecrets(
    worker: CompiledWorker,
  ): Promise<Readonly<Record<string, string>> | undefined> {
    const names = new Set<string>(worker.secrets);
    if (worker.harness?.auth?.source === "secret") {
      names.add(worker.harness.auth.secretName);
    }
    if (names.size === 0 || this.deps.resolveSecrets === undefined) {
      return undefined;
    }
    return this.deps.resolveSecrets([...names]);
  }

  private async ensureWorkerRuntime(params: {
    readonly factory: CompiledFactory;
    readonly workItemId: string;
    readonly worker: CompiledWorker;
    readonly state: EngineCheckpointState;
    readonly runtimes: Map<string, ActiveWorkerRuntime>;
    readonly stageName?: string;
    readonly parentRunId?: string;
  }): Promise<ActiveWorkerRuntime> {
    const existingRuntime = params.runtimes.get(params.worker.name);
    if (existingRuntime !== undefined) {
      return existingRuntime;
    }

    if (params.runtimes.size > 0) {
      await this.disposeRuntimes(params.runtimes, false);
    }

    const existingCheckpoint = params.state.workerSessions[params.worker.name];
    const driverInfo = resolveDriverAndModel(this.deps.harnesses, params.worker);
    const runner = resolveWorkerRunner(params.factory, params.worker);
    const requiredRepos = resolveWorkerRequiredRepos(
      params.factory,
      params.worker,
    );
    const secrets = await this.resolveScopedSecrets(params.worker);

    const lease = await this.deps.runners.acquire({
      factory: params.factory,
      runner,
      workItemId: params.workItemId,
      requiredRepos,
      secrets,
      branchName: params.state.branchName,
      baseRefs: params.state.baseRefs,
    });

    const sessionId = existingCheckpoint?.sessionId ?? randomUUID();
    let hooks: PreparedHookSession;
    try {
      hooks = await this.deps.hooks.prepare({
        factory: params.factory,
        worker: params.worker,
        workItemId: params.workItemId,
        sessionId,
        workspaceDir: lease.workDir,
        preparedRepos: lease.repos,
      });
    } catch (error) {
      await lease.dispose();
      throw error;
    }

    let checkpoint: WorkerSessionCheckpoint;
    if (existingCheckpoint !== undefined) {
      checkpoint = existingCheckpoint;
      await this.deps.store.updateWorkerRun(checkpoint.runId, {
        status: "running",
      });
    } else {
      const runId = randomUUID();
      checkpoint = {
        workerName: params.worker.name,
        sessionId,
        runId,
        turnCount: 0,
        driver: driverInfo.driver,
        model: driverInfo.model,
      };
      params.state.workerSessions[params.worker.name] = checkpoint;
      const runRecord: WorkerRunRecord = {
        runId,
        workItemId: params.workItemId,
        parentRunId: params.parentRunId,
        stageName: params.stageName,
        workerName: params.worker.name,
        driver: driverInfo.driver,
        model: driverInfo.model,
        sessionId,
        status: "running",
        startedAt: new Date().toISOString(),
      };
      await this.deps.store.recordWorkerRun(runRecord);
      await this.emitEvent({
        workItemId: params.workItemId,
        runId,
        type: "worker_run_started",
        stageName: params.stageName,
        workerName: params.worker.name,
        payload: {
          sessionId,
          parentRunId: params.parentRunId,
          driver: driverInfo.driver,
          model: driverInfo.model,
        },
      });
    }

    const runtime: ActiveWorkerRuntime = {
      checkpoint,
      worker: params.worker,
      adapter: driverInfo.adapter,
      lease,
      hooks,
      env: secrets,
      reportedDenials: hooks.getReport().denials.length,
    };
    params.runtimes.set(params.worker.name, runtime);
    return runtime;
  }

  private async captureRunTraces(params: {
    readonly workItemId: string;
    readonly stageName?: string;
    readonly prompt: string;
    readonly runtime: ActiveWorkerRuntime;
    readonly result: HarnessTurnResult;
  }): Promise<{
    readonly transcriptPath?: string;
    readonly diffPath?: string;
  }> {
    const runId = params.runtime.checkpoint.runId;
    let transcriptPath: string | undefined;
    let diffPath: string | undefined;

    if (this.deps.store.saveRunTranscript !== undefined) {
      let lines = this.transcriptLinesByRunId.get(runId);
      if (lines === undefined) {
        lines = [];
        if (this.deps.store.getRunTranscript !== undefined) {
          try {
            const existing = await this.deps.store.getRunTranscript(
              params.workItemId,
              runId,
            );
            if (existing !== undefined && existing.trim().length > 0) {
              lines.push(...existing.trimEnd().split(/\r?\n/));
            }
          } catch {
          }
        }
        this.transcriptLinesByRunId.set(runId, lines);
      }

      lines.push(
        JSON.stringify({
          type: "turn",
          timestamp: new Date().toISOString(),
          stageName: params.stageName,
          workerName: params.runtime.worker.name,
          turnCount: params.runtime.checkpoint.turnCount,
          prompt: params.prompt,
          outputText: params.result.outputText,
          usage: params.result.usage,
          success: params.result.success,
          durationMs: params.result.durationMs,
        }),
      );
      for (const rawEvent of params.result.rawEvents ?? []) {
        lines.push(JSON.stringify(rawEvent));
      }

      transcriptPath = await this.deps.store.saveRunTranscript(
        params.workItemId,
        runId,
        `${lines.join("\n")}\n`,
      );

      if (!params.runtime.checkpoint.hasTranscriptArtifact) {
        params.runtime.checkpoint.hasTranscriptArtifact = true;
        await this.deps.store.addArtifact(params.workItemId, {
          id: `transcript-${runId}`,
          kind: "TRANSCRIPT",
          title: `Transcript (${params.runtime.worker.name})`,
          path: transcriptPath,
          mimeType: "application/x-ndjson",
          metadata: {
            runId,
            workerName: params.runtime.worker.name,
          },
          createdAt: new Date().toISOString(),
        });
      }
    }

    if (
      params.runtime.lease.repos.length > 0 &&
      this.deps.store.saveRunDiff !== undefined
    ) {
      const diffChunks: string[] = [];
      for (const repo of params.runtime.lease.repos) {
        try {
          let diffRes = await params.runtime.lease.exec(
            "git diff HEAD~1..HEAD",
            { cwd: repo.checkoutPath },
          );
          if (diffRes.exitCode !== 0 || diffRes.stdout.trim().length === 0) {
            diffRes = await params.runtime.lease.exec("git diff", {
              cwd: repo.checkoutPath,
            });
          }
          if (diffRes.exitCode === 0 && diffRes.stdout.trim().length > 0) {
            diffChunks.push(
              params.runtime.lease.repos.length > 1
                ? `=== ${repo.attachment.owner}/${repo.attachment.name} ===\n${diffRes.stdout}`
                : diffRes.stdout,
            );
          }
        } catch {
        }
      }

      if (diffChunks.length > 0) {
        diffPath = await this.deps.store.saveRunDiff(
          params.workItemId,
          runId,
          diffChunks.join("\n"),
        );
        if (!params.runtime.checkpoint.hasDiffArtifact) {
          params.runtime.checkpoint.hasDiffArtifact = true;
          await this.deps.store.addArtifact(params.workItemId, {
            id: `diff-${runId}`,
            kind: "DIFF",
            title: `Git Diff (${params.runtime.worker.name})`,
            path: diffPath,
            mimeType: "text/x-diff",
            metadata: {
              runId,
              workerName: params.runtime.worker.name,
            },
            createdAt: new Date().toISOString(),
          });
        }
      }
    }

    return { transcriptPath, diffPath };
  }

  private async runWorkerTurn(params: {
    readonly factory: CompiledFactory;
    readonly workItemId: string;
    readonly worker: CompiledWorker;
    readonly prompt: string;
    readonly state: EngineCheckpointState;
    readonly runtimes: Map<string, ActiveWorkerRuntime>;
    readonly stageName?: string;
    readonly parentRunId?: string;
    readonly modelOverride?: string;
    readonly reasoningLevelOverride?: string;
  }): Promise<{
    readonly runtime: ActiveWorkerRuntime;
    readonly result: HarnessTurnResult;
  }> {
    const runtime = await this.ensureWorkerRuntime({
      factory: params.factory,
      workItemId: params.workItemId,
      worker: params.worker,
      state: params.state,
      runtimes: params.runtimes,
      stageName: params.stageName,
      parentRunId: params.parentRunId,
    });

    const resumeSession = runtime.checkpoint.turnCount > 0;
    const effectiveModel = params.modelOverride ?? runtime.checkpoint.model;
    const effectiveReasoningLevel =
      params.reasoningLevelOverride ?? runtime.worker.harness?.reasoningLevel;

    const previousSessionId = runtime.checkpoint.sessionId;
    const result = await runtime.adapter.runTurn({
      sessionId: previousSessionId,
      workItemId: params.workItemId,
      stageName: params.stageName,
      worker: runtime.worker,
      prompt: params.prompt,
      systemPrompt: runtime.worker.prompt,
      lease: runtime.lease,
      hooks: runtime.hooks,
      model: effectiveModel,
      reasoningLevel: effectiveReasoningLevel,
      env: runtime.env,
      resumeSession,
    });

    const returnedSessionId =
      typeof result.sessionId === "string" && result.sessionId.trim().length > 0
        ? result.sessionId.trim()
        : undefined;
    if (
      returnedSessionId !== undefined &&
      returnedSessionId !== previousSessionId
    ) {
      runtime.checkpoint.sessionId = returnedSessionId;
    }

    runtime.checkpoint.turnCount += 1;
    runtime.checkpoint.usage = mergeUsage(
      runtime.checkpoint.usage,
      result.usage,
    );

    const traces = await this.captureRunTraces({
      workItemId: params.workItemId,
      stageName: params.stageName,
      prompt: params.prompt,
      runtime,
      result,
    });

    await this.deps.store.updateWorkerRun(runtime.checkpoint.runId, {
      sessionId: runtime.checkpoint.sessionId,
      usage: runtime.checkpoint.usage,
      ...(traces.transcriptPath !== undefined
        ? { transcriptPath: traces.transcriptPath }
        : {}),
      ...(traces.diffPath !== undefined ? { diffPath: traces.diffPath } : {}),
    });

    if (runtime.checkpoint.sessionId !== previousSessionId) {
      const latestItem = await this.deps.store.getWorkItem(params.workItemId);
      const baseContext =
        latestItem !== undefined ? extractBaseContext(latestItem.context) : {};
      await this.deps.store.updateWorkItem(params.workItemId, {
        activeSessionId: runtime.checkpoint.sessionId,
        context: buildContextWithCheckpoint(baseContext, params.state),
      });
    }

    const report = runtime.hooks.getReport();
    while (runtime.reportedDenials < report.denials.length) {
      const denial = report.denials[runtime.reportedDenials];
      runtime.reportedDenials += 1;
      if (denial !== undefined) {
        await this.emitEvent({
          workItemId: params.workItemId,
          runId: runtime.checkpoint.runId,
          type: "hook_denial",
          stageName: params.stageName,
          workerName: runtime.worker.name,
          payload: {
            decision: denial.decision,
            reason: denial.reason,
            sourcePath: denial.sourcePath,
            strict: denial.strict,
          },
        });
      }
    }

    await this.emitEvent({
      workItemId: params.workItemId,
      runId: runtime.checkpoint.runId,
      type: "worker_turn_completed",
      stageName: params.stageName,
      workerName: runtime.worker.name,
      payload: {
        sessionId: runtime.checkpoint.sessionId,
        resumeSession,
        turnCount: runtime.checkpoint.turnCount,
        success: result.success,
        durationMs: result.durationMs,
        model: effectiveModel,
      },
    });

    return { runtime, result };
  }

  private async disposeRuntimes(
    runtimes: Map<string, ActiveWorkerRuntime>,
    closeSessions: boolean,
  ): Promise<void> {
    for (const runtime of runtimes.values()) {
      if (closeSessions && runtime.adapter.closeSession !== undefined) {
        try {
          await runtime.adapter.closeSession(runtime.checkpoint.sessionId);
        } catch {
        }
      }
      try {
        await runtime.hooks.dispose();
      } catch {
      }
      try {
        await runtime.lease.dispose();
      } catch {
      }
    }
    runtimes.clear();
  }

  private async finalizeWorkerRuns(params: {
    readonly state: EngineCheckpointState;
    readonly status: "completed" | "failed";
    readonly failingRunId?: string;
    readonly error?: string;
  }): Promise<void> {
    const now = new Date().toISOString();
    for (const session of Object.values(params.state.workerSessions)) {
      const isFailing =
        params.status === "failed" &&
        (params.failingRunId === undefined ||
          session.runId === params.failingRunId);
      await this.deps.store.updateWorkerRun(session.runId, {
        status: isFailing ? "failed" : "completed",
        finishedAt: now,
        usage: session.usage,
        ...(isFailing && params.error !== undefined
          ? { error: params.error }
          : {}),
      });
    }
  }

  private async validateAndRetryStageOutputs(params: {
    readonly factory: CompiledFactory;
    readonly workItemId: string;
    readonly stage: CompiledStage;
    readonly worker: CompiledWorker;
    readonly state: EngineCheckpointState;
    readonly runtimes: Map<string, ActiveWorkerRuntime>;
    readonly parentRunId?: string;
    readonly initialRuntime: ActiveWorkerRuntime;
    readonly initialResult: HarnessTurnResult;
  }): Promise<{
    readonly runtime: ActiveWorkerRuntime;
    readonly result: HarnessTurnResult;
  }> {
    if (
      !params.initialResult.success ||
      params.initialResult.gateOpen !== undefined ||
      params.stage.outputFields === undefined ||
      params.stage.outputFields.length === 0
    ) {
      return {
        runtime: params.initialRuntime,
        result: params.initialResult,
      };
    }

    const enforceRequired =
      params.stage.kind === "leaf" &&
      (this.deps.enforceOutputValidation === true ||
        params.factory.extensions?.["x-turbo-strictOutputs"] === true);

    const errors = collectOutputValidationErrors({
      outputFields: params.stage.outputFields,
      outputs: params.initialResult.transition?.outputs,
      enforceRequired,
    });
    if (errors.length === 0) {
      return {
        runtime: params.initialRuntime,
        result: params.initialResult,
      };
    }

    await this.emitEvent({
      workItemId: params.workItemId,
      runId: params.initialRuntime.checkpoint.runId,
      type: "output_validation_retry",
      stageName: params.stage.name,
      workerName: params.worker.name,
      payload: { errors },
    });

    const outputsSpec = formatStageOutputsSpec(
      params.stage.outputs,
      params.stage.outputFields,
    );
    const correctivePrompt = [
      `Stage "${params.stage.name}" output validation failed:`,
      ...errors.map((err) => `- ${err}`),
      outputsSpec !== undefined
        ? `Expected Stage Outputs:\n${outputsSpec}`
        : undefined,
      "Please emit a valid <factory-transition> JSON payload with conforming outputs.",
    ]
      .filter((part): part is string => part !== undefined)
      .join("\n\n");

    const retry = await this.runWorkerTurn({
      factory: params.factory,
      workItemId: params.workItemId,
      worker: params.worker,
      prompt: correctivePrompt,
      state: params.state,
      runtimes: params.runtimes,
      stageName: params.stage.name,
      parentRunId: params.parentRunId,
      modelOverride: params.stage.roleOverride?.model,
      reasoningLevelOverride: params.stage.roleOverride?.reasoningLevel,
    });

    if (!retry.result.success) {
      throw new Error(
        retry.result.error ??
          `Worker "${params.worker.name}" failed during output validation retry on stage "${params.stage.name}"`,
      );
    }

    if (retry.result.gateOpen === undefined) {
      const retryErrors = collectOutputValidationErrors({
        outputFields: params.stage.outputFields,
        outputs: retry.result.transition?.outputs,
        enforceRequired,
      });
      if (retryErrors.length > 0) {
        throw new Error(
          `Output validation failed on stage "${params.stage.name}": ${retryErrors.join("; ")}`,
        );
      }
    }

    return retry;
  }

  private async evaluateConditionalScopeGate(params: {
    readonly factory: CompiledFactory;
    readonly workItem: WorkItemRecord;
    readonly scopeStage: CompiledScopeStage;
    readonly scopeFrame: ScopeFrameState;
    readonly gate: CompiledGate;
    readonly state: EngineCheckpointState;
    readonly runtimes: Map<string, ActiveWorkerRuntime>;
  }): Promise<{
    readonly shouldOpen: boolean;
    readonly promptOverride?: string;
    readonly outputsOverride?: string;
    readonly transition?: StageTransitionCall;
    readonly runtimeRunId?: string;
  }> {
    const lastOutputs = params.state.lastOutputs;
    const explicitTrigger =
      lastOutputs?.["gateOpen"] === true ||
      lastOutputs?.["gateOpen"] === params.gate.name ||
      lastOutputs?.["openGate"] === true ||
      lastOutputs?.["openGate"] === params.gate.name ||
      lastOutputs?.["result"] === "pr_delivered" ||
      lastOutputs?.["prDelivered"] === true;

    if (explicitTrigger) {
      return { shouldOpen: true };
    }

    const explicitDecline =
      lastOutputs?.["gateOpen"] === false ||
      lastOutputs?.["skipGate"] === true ||
      lastOutputs?.["skipGate"] === params.gate.name ||
      lastOutputs?.["result"] === "answered" ||
      lastOutputs?.["result"] === "declined" ||
      lastOutputs?.["goal"] === "answer";

    if (explicitDecline) {
      return { shouldOpen: false };
    }

    const scopeWorker = params.factory.workers[params.scopeStage.worker];
    if (scopeWorker === undefined) {
      throw new Error(
        `Stage "${params.scopeStage.name}" references unknown worker "${params.scopeStage.worker}"`,
      );
    }

    const decisionPrompt = [
      `Work Item Prompt:\n${params.workItem.prompt}`,
      `Evaluate conditional gate "${params.gate.name}" on scope stage "${params.scopeStage.name}".`,
      `Gate Condition (when): ${params.gate.when ?? ""}`,
      `Gate Prompt: ${params.gate.prompt}`,
      `Expected Gate Outputs: ${params.gate.outputs}`,
      params.state.lastStageName !== undefined
        ? `Inner Scope Final Stage: ${params.state.lastStageName} (worker: ${params.state.lastWorkerName ?? "unknown"})`
        : undefined,
      params.state.lastSummary !== undefined
        ? `Inner Scope Summary: ${params.state.lastSummary}`
        : undefined,
      params.state.lastOutputs !== undefined
        ? `Inner Scope Outputs: ${JSON.stringify(params.state.lastOutputs)}`
        : undefined,
      `If the gate condition applies, emit <factory-gate>{"gateName":"${params.gate.name}","prompt":"${params.gate.prompt}","outputs":"${params.gate.outputs}"}</factory-gate>. Otherwise respond without opening the gate.`,
    ]
      .filter((s): s is string => s !== undefined)
      .join("\n\n");

    const parentRunId =
      params.scopeStage.worker === params.scopeFrame.scopeWorker
        ? params.scopeFrame.parentDriverRunId
        : params.scopeFrame.driverRunId;

    const { runtime, result } = await this.runWorkerTurn({
      factory: params.factory,
      workItemId: params.workItem.id,
      worker: scopeWorker,
      prompt: decisionPrompt,
      state: params.state,
      runtimes: params.runtimes,
      stageName: params.scopeStage.name,
      parentRunId,
      modelOverride: params.scopeStage.roleOverride?.model,
      reasoningLevelOverride: params.scopeStage.roleOverride?.reasoningLevel,
    });

    if (!result.success) {
      throw new Error(
        result.error ??
          `Worker "${scopeWorker.name}" failed evaluating conditional gate "${params.gate.name}" on stage "${params.scopeStage.name}"`,
      );
    }

    await this.recordArtifactsFromOutputs(
      params.workItem.id,
      result.transition?.outputs,
    );
    await this.recordArtifactsFromOutputs(
      params.workItem.id,
      result.gateOpen?.context,
    );

    if (result.gateOpen !== undefined && result.gateOpen.gateName === params.gate.name) {
      return {
        shouldOpen: true,
        promptOverride: result.gateOpen.prompt,
        outputsOverride: result.gateOpen.outputs,
        runtimeRunId: runtime.checkpoint.runId,
      };
    }

    const turnOutputs = result.transition?.outputs;
    if (
      turnOutputs?.["gateOpen"] === true ||
      turnOutputs?.["gateOpen"] === params.gate.name ||
      turnOutputs?.["openGate"] === params.gate.name
    ) {
      return {
        shouldOpen: true,
        runtimeRunId: runtime.checkpoint.runId,
      };
    }

    return {
      shouldOpen: false,
      transition: result.transition,
      runtimeRunId: runtime.checkpoint.runId,
    };
  }

  private async spawnChildWorkItemsIfRequested(params: {
    readonly factory: CompiledFactory;
    readonly parentWorkItemId: string;
    readonly parentRunId?: string;
    readonly stageName?: string;
    readonly workerName?: string;
    readonly spawns: readonly ChildSpawnDirective[] | undefined;
  }): Promise<WorkItemRecord | undefined> {
    if (params.spawns === undefined || params.spawns.length === 0) {
      return this.deps.store.getWorkItem(params.parentWorkItemId);
    }
    const children = await Promise.all(
      params.spawns.map((spawn) =>
        this.startWorkItem({
          factory: params.factory,
          title: spawn.title,
          prompt: spawn.prompt,
          entryStage: spawn.entryStage,
          entryWorker: spawn.entryWorker,
          context: spawn.context,
          parentWorkItemId: params.parentWorkItemId,
        }),
      ),
    );
    const parent = await this.deps.store.getWorkItem(params.parentWorkItemId);
    const existingIds = parent?.childWorkItemIds ?? [];
    const mergedIds = [...existingIds];
    for (const child of children) {
      if (!mergedIds.includes(child.id)) {
        mergedIds.push(child.id);
      }
    }
    const updated = await this.deps.store.updateWorkItem(
      params.parentWorkItemId,
      {
        childWorkItemIds: mergedIds,
      },
    );
    await this.emitEvent({
      workItemId: params.parentWorkItemId,
      runId: params.parentRunId,
      type: "child_work_items_spawned",
      stageName: params.stageName,
      workerName: params.workerName,
      payload: {
        childWorkItemIds: children.map((c) => c.id),
        count: children.length,
      },
    });
    return updated;
  }

  private async synthesizeForemanSummary(params: {
    readonly factory: CompiledFactory;
    readonly workItem: WorkItemRecord;
    readonly state: EngineCheckpointState;
    readonly runtimes: Map<string, ActiveWorkerRuntime>;
  }): Promise<string | undefined> {
    if (
      params.workItem.entryType !== "foreman" ||
      params.state.lastWorkerName === undefined ||
      params.state.lastWorkerName === params.factory.foremanWorker
    ) {
      return undefined;
    }
    const foremanWorker = params.factory.workers[params.factory.foremanWorker];
    const foremanSession = params.state.workerSessions[params.factory.foremanWorker];
    if (foremanWorker === undefined || foremanSession === undefined) {
      return undefined;
    }

    try {
      const { runtime, result } = await this.runWorkerTurn({
        factory: params.factory,
        workItemId: params.workItem.id,
        worker: foremanWorker,
        prompt: formatForemanSynthesisPrompt({
          workItem: params.workItem,
          state: params.state,
        }),
        state: params.state,
        runtimes: params.runtimes,
      });

      if (!result.success) {
        await this.emitEvent({
          workItemId: params.workItem.id,
          runId: runtime.checkpoint.runId,
          type: "foreman_summary_failed",
          workerName: foremanWorker.name,
          payload: {
            error: result.error ?? "Foreman synthesis turn failed",
          },
        });
        return params.state.lastSummary;
      }

      const summary =
        result.transition?.summary?.trim() ||
        result.outputText.trim() ||
        params.state.lastSummary;

      await this.recordArtifactsFromOutputs(
        params.workItem.id,
        result.transition?.outputs,
      );

      await this.emitEvent({
        workItemId: params.workItem.id,
        runId: runtime.checkpoint.runId,
        type: "foreman_summary_completed",
        workerName: foremanWorker.name,
        payload: {
          summaryLength: summary?.length ?? 0,
        },
      });

      return summary;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await this.emitEvent({
        workItemId: params.workItem.id,
        runId: foremanSession.runId,
        type: "foreman_summary_failed",
        workerName: foremanWorker.name,
        payload: { error: message },
      });
      return params.state.lastSummary;
    }
  }

  private async notifyWorkItemCompleted(
    factory: CompiledFactory,
    workItem: WorkItemRecord,
  ): Promise<void> {
    if (this.deps.onWorkItemCompleted === undefined) {
      return;
    }
    try {
      await this.deps.onWorkItemCompleted({ factory, workItem });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await this.emitEvent({
        workItemId: workItem.id,
        type: "work_item_completed_hook_failed",
        stageName: workItem.currentStage,
        workerName: workItem.activeWorker,
        payload: { error: message },
      });
    }
  }

  private async openGateAndPause(params: {
    readonly factory: CompiledFactory;
    readonly workItem: WorkItemRecord;
    readonly baseContext: Readonly<Record<string, unknown>>;
    readonly state: EngineCheckpointState;
    readonly stageName: string;
    readonly gate: CompiledGate;
    readonly gateIndex: number;
    readonly workerName: string;
    readonly promptOverride?: string;
    readonly outputsOverride?: string;
    readonly runtimes: Map<string, ActiveWorkerRuntime>;
  }): Promise<WorkItemRecord> {
    const gateId = randomUUID();
    const now = new Date().toISOString();
    const checkpoint: GateCheckpoint = {
      id: gateId,
      workItemId: params.workItem.id,
      stageName: params.stageName,
      gateName: params.gate.name,
      prompt: params.promptOverride ?? params.gate.prompt,
      expectedOutputs: params.outputsOverride ?? params.gate.outputs,
      status: "open",
      openedAt: now,
    };
    await this.deps.store.saveGateCheckpoint(checkpoint);

    const workerSession = params.state.workerSessions[params.workerName];
    if (workerSession !== undefined) {
      await this.deps.store.updateWorkerRun(workerSession.runId, {
        status: "waiting_human",
        usage: workerSession.usage,
      });
    }

    params.state.pendingGate = {
      gateId,
      stageName: params.stageName,
      gateName: params.gate.name,
      workerName: params.workerName,
      gateIndex: params.gateIndex,
    };

    const updated = await this.deps.store.updateWorkItem(params.workItem.id, {
      status: "waiting_human",
      currentStage: params.stageName,
      activeWorker: params.workerName,
      activeSessionId: workerSession?.sessionId,
      openGateId: gateId,
      context: buildContextWithCheckpoint(params.baseContext, params.state),
    });

    await this.emitEvent({
      workItemId: params.workItem.id,
      runId: workerSession?.runId,
      type: "gate_opened",
      stageName: params.stageName,
      workerName: params.workerName,
      payload: {
        gateId,
        gateName: params.gate.name,
        prompt: checkpoint.prompt,
        expectedOutputs: checkpoint.expectedOutputs,
      },
    });

    if (this.deps.notifications !== undefined) {
      try {
        await this.deps.notifications.notifyGateOpened({
          factory: params.factory,
          workItem: updated,
          gate: checkpoint,
          stageName: params.stageName,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await this.emitEvent({
          workItemId: params.workItem.id,
          runId: workerSession?.runId,
          type: "gate_notification_failed",
          stageName: params.stageName,
          workerName: params.workerName,
          payload: {
            gateId,
            gateName: params.gate.name,
            error: message,
          },
        });
      }
    }

    await this.disposeRuntimes(params.runtimes, false);
    return updated;
  }

  private async failWorkItem(params: {
    readonly workItem: WorkItemRecord;
    readonly baseContext: Readonly<Record<string, unknown>>;
    readonly state: EngineCheckpointState;
    readonly error: string;
    readonly failingRunId?: string;
    readonly runtimes: Map<string, ActiveWorkerRuntime>;
  }): Promise<WorkItemRecord> {
    await this.finalizeWorkerRuns({
      state: params.state,
      status: "failed",
      failingRunId: params.failingRunId,
      error: params.error,
    });
    const updated = await this.deps.store.updateWorkItem(params.workItem.id, {
      status: "failed",
      error: params.error,
      completedAt: new Date().toISOString(),
      openGateId: undefined,
      context: buildContextWithCheckpoint(params.baseContext, params.state),
    });
    await this.emitEvent({
      workItemId: params.workItem.id,
      runId: params.failingRunId,
      type: "work_item_failed",
      stageName: updated.currentStage,
      workerName: updated.activeWorker,
      payload: { error: params.error },
    });
    await this.disposeRuntimes(params.runtimes, true);
    return updated;
  }

  private async selectEdge(params: {
    readonly factory: CompiledFactory;
    readonly workItem: WorkItemRecord;
    readonly edges: readonly CompiledEdge[];
    readonly scopeFrame: ScopeFrameState;
    readonly label: string;
    readonly allowEnd: boolean;
    readonly candidateTransition?: StageTransitionCall;
    readonly state: EngineCheckpointState;
    readonly runtimes: Map<string, ActiveWorkerRuntime>;
  }): Promise<string> {
    if (params.edges.length === 0) {
      throw new Error(`No outgoing edges defined for ${params.label}`);
    }

    const legalTargets = new Set(params.edges.map((e) => e.stage));
    const singleEdge = params.edges[0];
    const isSingleUnconditional =
      params.edges.length === 1 &&
      singleEdge !== undefined &&
      (singleEdge.unconditional || singleEdge.when === undefined);

    let chosenTarget: string | undefined;

    if (params.candidateTransition !== undefined) {
      chosenTarget = params.candidateTransition.toStage;
    } else if (isSingleUnconditional && singleEdge !== undefined) {
      chosenTarget = singleEdge.stage;
    } else {
      const scopeWorker = params.factory.workers[params.scopeFrame.scopeWorker];
      if (scopeWorker === undefined) {
        throw new Error(
          `Scope worker "${params.scopeFrame.scopeWorker}" not found in factory`,
        );
      }
      const { runtime, result } = await this.runWorkerTurn({
        factory: params.factory,
        workItemId: params.workItem.id,
        worker: scopeWorker,
        prompt: formatRoutingPrompt({
          workItemPrompt: params.workItem.prompt,
          label: params.label,
          edges: params.edges,
          state: params.state,
        }),
        state: params.state,
        runtimes: params.runtimes,
        stageName: params.scopeFrame.currentStageName ?? params.scopeFrame.scopeStageName,
        parentRunId: params.scopeFrame.parentDriverRunId,
      });
      if (params.scopeFrame.driverRunId === undefined) {
        params.scopeFrame.driverRunId = runtime.checkpoint.runId;
      }
      if (!result.success) {
        throw new Error(
          result.error ?? `Routing turn failed for ${params.label}`,
        );
      }
      if (result.transition?.summary !== undefined) {
        params.state.lastSummary = result.transition.summary;
      }
      if (result.transition?.outputs !== undefined) {
        params.state.lastOutputs = result.transition.outputs;
      }
      chosenTarget = result.transition?.toStage;
    }

    if (chosenTarget === undefined || chosenTarget.length === 0) {
      throw new Error(
        `No transition target selected for ${params.label} (legal targets: ${[...legalTargets].join(", ")})`,
      );
    }
    if (!legalTargets.has(chosenTarget)) {
      throw new Error(
        `Illegal transition target "${chosenTarget}" from ${params.label} (legal targets: ${[...legalTargets].join(", ")})`,
      );
    }
    if (!params.allowEnd && chosenTarget === "end") {
      throw new Error(`Transition target "end" is illegal for ${params.label}`);
    }
    return chosenTarget;
  }

  private async runScopeLoop(params: {
    readonly factory: CompiledFactory;
    readonly workItem: WorkItemRecord;
    readonly baseContext: Readonly<Record<string, unknown>>;
    readonly state: EngineCheckpointState;
    readonly runtimes: Map<string, ActiveWorkerRuntime>;
    readonly initialTransition?: StageTransitionCall;
  }): Promise<WorkItemRecord> {
    const blueprint = params.factory.blueprint;
    if (blueprint === undefined) {
      throw new Error("Factory has no blueprint");
    }

    let currentWorkItem = params.workItem;
    let pendingTransition = params.initialTransition;
    let lastActiveRunId: string | undefined;

    try {
      while (params.state.scopeStack.length > 0) {
        if (this.cancelledWorkItems.has(currentWorkItem.id)) {
          await this.disposeRuntimes(params.runtimes, true);
          const latest = await this.deps.store.getWorkItem(currentWorkItem.id);
          return latest ?? currentWorkItem;
        }

        const topFrame =
          params.state.scopeStack[params.state.scopeStack.length - 1];
        if (topFrame === undefined) {
          break;
        }
        const scope = resolveScopeByPath(blueprint, topFrame.scopePath);

        if (topFrame.pendingPhase === "enter_scope") {
          const scopeLabel =
            topFrame.scopeStageName !== undefined
              ? `scope "${topFrame.scopeStageName}" start`
              : "blueprint start";
          const nextStageName = await this.selectEdge({
            factory: params.factory,
            workItem: currentWorkItem,
            edges: scope.start,
            scopeFrame: topFrame,
            label: scopeLabel,
            allowEnd: false,
            state: params.state,
            runtimes: params.runtimes,
          });
          if (scope.stages[nextStageName] === undefined) {
            throw new Error(
              `Start edge targets unknown stage "${nextStageName}" in ${scopeLabel}`,
            );
          }
          topFrame.currentStageName = nextStageName;
          topFrame.pendingPhase = "run_stage";
          topFrame.nextGateIndex = 0;
          continue;
        }

        const currentStageName = topFrame.currentStageName;
        if (currentStageName === undefined) {
          throw new Error("Active scope frame has no currentStageName");
        }
        const stage = scope.stages[currentStageName];
        if (stage === undefined) {
          throw new Error(`Stage "${currentStageName}" not found in scope`);
        }

        if (topFrame.pendingPhase === "run_stage") {
          params.state.stageVisits += 1;
          if (params.state.stageVisits > this.maxStageVisits) {
            throw new Error(
              `maxStageVisits (${this.maxStageVisits}) exceeded at stage "${stage.name}"`,
            );
          }

          currentWorkItem = await this.deps.store.updateWorkItem(
            currentWorkItem.id,
            {
              currentStage: stage.name,
              activeWorker: stage.worker,
              activeSessionId:
                params.state.workerSessions[stage.worker]?.sessionId,
              context: buildContextWithCheckpoint(
                params.baseContext,
                params.state,
              ),
            },
          );

          await this.emitEvent({
            workItemId: currentWorkItem.id,
            runId: params.state.workerSessions[stage.worker]?.runId,
            type: "stage_entered",
            stageName: stage.name,
            workerName: stage.worker,
            payload: {
              kind: stage.kind,
              visit: params.state.stageVisits,
            },
          });

          if (stage.kind === "scope") {
            topFrame.pendingPhase = "check_gates";
            topFrame.nextGateIndex = 0;
            params.state.scopeStack.push({
              scopePath: [...topFrame.scopePath, stage.name],
              scopeStageName: stage.name,
              scopeWorker: stage.worker,
              pendingPhase: "enter_scope",
              parentDriverRunId: topFrame.driverRunId,
              nextGateIndex: 0,
            });
            continue;
          }

          const worker = params.factory.workers[stage.worker];
          if (worker === undefined) {
            throw new Error(
              `Stage "${stage.name}" references unknown worker "${stage.worker}"`,
            );
          }

          const parentRunId =
            stage.worker === topFrame.scopeWorker
              ? topFrame.parentDriverRunId
              : topFrame.driverRunId;

          const turn = await this.runWorkerTurn({
            factory: params.factory,
            workItemId: currentWorkItem.id,
            worker,
            prompt: formatStagePrompt({
              workItemPrompt: currentWorkItem.prompt,
              stagePrompt: stage.prompt,
              stageName: stage.name,
              inputs: stage.inputs,
              outputs: stage.outputs,
              outputFields: stage.outputFields,
              gates: stage.gates,
              edges: stage.to,
              state: params.state,
            }),
            state: params.state,
            runtimes: params.runtimes,
            stageName: stage.name,
            parentRunId,
            modelOverride: stage.roleOverride?.model,
            reasoningLevelOverride: stage.roleOverride?.reasoningLevel,
          });
          lastActiveRunId = turn.runtime.checkpoint.runId;

          const validated = await this.validateAndRetryStageOutputs({
            factory: params.factory,
            workItemId: currentWorkItem.id,
            stage,
            worker,
            state: params.state,
            runtimes: params.runtimes,
            parentRunId,
            initialRuntime: turn.runtime,
            initialResult: turn.result,
          });
          const runtime = validated.runtime;
          const result = validated.result;
          lastActiveRunId = runtime.checkpoint.runId;

          if (stage.worker === topFrame.scopeWorker) {
            topFrame.driverRunId = runtime.checkpoint.runId;
          }

          params.state.lastStageName = stage.name;
          params.state.lastWorkerName = stage.worker;
          params.state.lastOutputText = result.outputText;
          params.state.lastSummary =
            result.transition?.summary ?? result.outputText;
          if (result.transition?.outputs !== undefined) {
            params.state.lastOutputs = result.transition.outputs;
          }

          await this.recordArtifactsFromOutputs(
            currentWorkItem.id,
            result.transition?.outputs,
          );
          await this.recordArtifactsFromOutputs(
            currentWorkItem.id,
            result.gateOpen?.context,
          );
          currentWorkItem =
            (await this.deps.store.getWorkItem(currentWorkItem.id)) ??
            currentWorkItem;

          if (!result.success) {
            throw new Error(
              result.error ??
                `Worker "${stage.worker}" failed on stage "${stage.name}"`,
            );
          }

          if (result.spawns !== undefined && result.spawns.length > 0) {
            currentWorkItem =
              (await this.spawnChildWorkItemsIfRequested({
                factory: params.factory,
                parentWorkItemId: currentWorkItem.id,
                parentRunId: runtime.checkpoint.runId,
                stageName: stage.name,
                workerName: stage.worker,
                spawns: result.spawns,
              })) ?? currentWorkItem;
          }

          if (result.gateOpen !== undefined) {
            const gateName = result.gateOpen.gateName;
            const gateIndex = stage.gates.findIndex((g) => g.name === gateName);
            if (gateIndex < 0) {
              throw new Error(
                `Stage "${stage.name}" tried to open undeclared gate "${gateName}"`,
              );
            }
            const declaredGate = stage.gates[gateIndex];
            if (declaredGate === undefined) {
              throw new Error(`Gate "${gateName}" missing on stage "${stage.name}"`);
            }
            topFrame.pendingPhase = "check_gates";
            topFrame.nextGateIndex = gateIndex + 1;
            return this.openGateAndPause({
              factory: params.factory,
              workItem: currentWorkItem,
              baseContext: params.baseContext,
              state: params.state,
              stageName: stage.name,
              gate: declaredGate,
              gateIndex,
              workerName: stage.worker,
              promptOverride: result.gateOpen.prompt,
              outputsOverride: result.gateOpen.outputs,
              runtimes: params.runtimes,
            });
          }

          pendingTransition = result.transition;
          topFrame.pendingPhase = "check_gates";
          topFrame.nextGateIndex = 0;
          continue;
        }

        if (topFrame.pendingPhase === "check_gates") {
          let paused = false;
          for (let i = topFrame.nextGateIndex; i < stage.gates.length; i += 1) {
            const gate = stage.gates[i];
            if (gate === undefined) {
              continue;
            }
            if (gate.when === undefined) {
              topFrame.nextGateIndex = i + 1;
              paused = true;
              return this.openGateAndPause({
                factory: params.factory,
                workItem: currentWorkItem,
                baseContext: params.baseContext,
                state: params.state,
                stageName: stage.name,
                gate,
                gateIndex: i,
                workerName: stage.worker,
                runtimes: params.runtimes,
              });
            }
            if (stage.kind === "scope") {
              const decision = await this.evaluateConditionalScopeGate({
                factory: params.factory,
                workItem: currentWorkItem,
                scopeStage: stage,
                scopeFrame: topFrame,
                gate,
                state: params.state,
                runtimes: params.runtimes,
              });
              if (decision.runtimeRunId !== undefined) {
                lastActiveRunId = decision.runtimeRunId;
              }
              if (
                decision.transition !== undefined &&
                pendingTransition === undefined
              ) {
                pendingTransition = decision.transition;
              }
              currentWorkItem =
                (await this.deps.store.getWorkItem(currentWorkItem.id)) ??
                currentWorkItem;
              if (decision.shouldOpen) {
                topFrame.nextGateIndex = i + 1;
                paused = true;
                return this.openGateAndPause({
                  factory: params.factory,
                  workItem: currentWorkItem,
                  baseContext: params.baseContext,
                  state: params.state,
                  stageName: stage.name,
                  gate,
                  gateIndex: i,
                  workerName: stage.worker,
                  promptOverride: decision.promptOverride,
                  outputsOverride: decision.outputsOverride,
                  runtimes: params.runtimes,
                });
              }
            }
          }
          if (!paused) {
            topFrame.pendingPhase = "select_transition";
          }
          continue;
        }

        if (topFrame.pendingPhase === "select_transition") {
          const candidate = pendingTransition;
          pendingTransition = undefined;
          const nextTarget = await this.selectEdge({
            factory: params.factory,
            workItem: currentWorkItem,
            edges: stage.to,
            scopeFrame: topFrame,
            label: `stage "${stage.name}"`,
            allowEnd: true,
            candidateTransition: candidate,
            state: params.state,
            runtimes: params.runtimes,
          });

          await this.emitEvent({
            workItemId: currentWorkItem.id,
            type: "stage_transition",
            stageName: stage.name,
            workerName: stage.worker,
            payload: {
              fromStage: stage.name,
              toStage: nextTarget,
            },
          });

          if (nextTarget === "end") {
            params.state.scopeStack.pop();
            continue;
          }

          if (scope.stages[nextTarget] === undefined) {
            throw new Error(
              `Stage "${stage.name}" transition targets unknown stage "${nextTarget}"`,
            );
          }
          topFrame.currentStageName = nextTarget;
          topFrame.pendingPhase = "run_stage";
          topFrame.nextGateIndex = 0;
        }
      }

      if (this.cancelledWorkItems.has(currentWorkItem.id)) {
        await this.disposeRuntimes(params.runtimes, true);
        const latest = await this.deps.store.getWorkItem(currentWorkItem.id);
        return latest ?? currentWorkItem;
      }

      const foremanSummary = await this.synthesizeForemanSummary({
        factory: params.factory,
        workItem: currentWorkItem,
        state: params.state,
        runtimes: params.runtimes,
      });

      await this.finalizeWorkerRuns({
        state: params.state,
        status: "completed",
      });

      const finalWorker = params.state.lastWorkerName ?? currentWorkItem.activeWorker;
      const finalSessionId =
        finalWorker !== undefined
          ? params.state.workerSessions[finalWorker]?.sessionId
          : currentWorkItem.activeSessionId;

      const completed = await this.deps.store.updateWorkItem(
        currentWorkItem.id,
        {
          status: "completed",
          openGateId: undefined,
          ...(finalSessionId !== undefined
            ? { activeSessionId: finalSessionId }
            : {}),
          ...(foremanSummary !== undefined ? { foremanSummary } : {}),
          completedAt: new Date().toISOString(),
          context: buildContextWithCheckpoint(params.baseContext, params.state),
        },
      );

      await this.emitEvent({
        workItemId: completed.id,
        type: "work_item_completed",
        stageName: completed.currentStage,
        workerName: completed.activeWorker,
        payload: {
          stageVisits: params.state.stageVisits,
        },
      });

      await this.disposeRuntimes(params.runtimes, true);
      await this.notifyWorkItemCompleted(params.factory, completed);
      return completed;
    } catch (error) {
      const message =
        error instanceof Error ? error.message : String(error);
      return this.failWorkItem({
        workItem: currentWorkItem,
        baseContext: params.baseContext,
        state: params.state,
        error: message,
        failingRunId: lastActiveRunId,
        runtimes: params.runtimes,
      });
    }
  }

  private async runSingleWorkerWorkItem(params: {
    readonly factory: CompiledFactory;
    readonly workItem: WorkItemRecord;
    readonly worker: CompiledWorker;
    readonly prompt: string;
    readonly baseContext: Readonly<Record<string, unknown>>;
    readonly state: EngineCheckpointState;
  }): Promise<WorkItemRecord> {
    const runtimes = new Map<string, ActiveWorkerRuntime>();
    let runId: string | undefined;
    try {
      const { runtime, result } = await this.runWorkerTurn({
        factory: params.factory,
        workItemId: params.workItem.id,
        worker: params.worker,
        prompt: params.prompt,
        state: params.state,
        runtimes,
      });
      runId = runtime.checkpoint.runId;
      if (!result.success) {
        throw new Error(
          result.error ?? `Worker "${params.worker.name}" failed`,
        );
      }

      params.state.lastWorkerName = params.worker.name;
      params.state.lastOutputText = result.outputText;
      params.state.lastSummary = result.transition?.summary ?? result.outputText;
      if (result.transition?.outputs !== undefined) {
        params.state.lastOutputs = result.transition.outputs;
      }

      await this.recordArtifactsFromOutputs(
        params.workItem.id,
        result.transition?.outputs,
      );
      await this.recordArtifactsFromOutputs(
        params.workItem.id,
        result.gateOpen?.context,
      );

      if (result.spawns !== undefined && result.spawns.length > 0) {
        await this.spawnChildWorkItemsIfRequested({
          factory: params.factory,
          parentWorkItemId: params.workItem.id,
          parentRunId: runId,
          workerName: params.worker.name,
          spawns: result.spawns,
        });
      }

      await this.finalizeWorkerRuns({
        state: params.state,
        status: "completed",
      });

      const completed = await this.deps.store.updateWorkItem(
        params.workItem.id,
        {
          status: "completed",
          activeWorker: params.worker.name,
          activeSessionId: runtime.checkpoint.sessionId,
          completedAt: new Date().toISOString(),
          context: buildContextWithCheckpoint(params.baseContext, params.state),
        },
      );

      await this.emitEvent({
        workItemId: completed.id,
        runId,
        type: "work_item_completed",
        workerName: params.worker.name,
        payload: {},
      });

      await this.disposeRuntimes(runtimes, true);
      await this.notifyWorkItemCompleted(params.factory, completed);
      return completed;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return this.failWorkItem({
        workItem: params.workItem,
        baseContext: params.baseContext,
        state: params.state,
        error: message,
        failingRunId: runId,
        runtimes,
      });
    }
  }

  async startWorkItem(params: {
    readonly factory: CompiledFactory;
    readonly prompt: string;
    readonly title?: string;
    readonly entryStage?: string;
    readonly entryWorker?: string;
    readonly automationName?: string;
    readonly parentWorkItemId?: string;
    readonly context?: Readonly<Record<string, unknown>>;
    readonly baseRefs?: Readonly<Record<string, string>>;
  }): Promise<WorkItemRecord> {
    if (params.entryStage !== undefined && params.entryWorker !== undefined) {
      throw new Error(
        "Specify at most one of automationName, entryStage, or entryWorker",
      );
    }

    const workItemId = randomUUID();
    const branchName = `factory/${workItemId}`;
    const baseContext = params.context ?? {};
    const title =
      params.title ??
      (params.prompt.trim().slice(0, 80) || `${params.factory.name} task`);

    let entryType: WorkItemRecord["entryType"] = "foreman";
    let entryTarget = params.factory.foremanWorker;
    let effectivePrompt = params.prompt;
    let singleWorker: CompiledWorker | undefined;
    let scopeStack: ScopeFrameState[] = [];

    if (params.automationName !== undefined) {
      const automation = params.factory.automations[params.automationName];
      if (automation === undefined) {
        throw new Error(`Automation "${params.automationName}" not found`);
      }
      if (!automation.enabled) {
        throw new Error(`Automation "${params.automationName}" is disabled`);
      }
      if (
        params.entryStage !== undefined &&
        (automation.target.kind !== "stage" ||
          automation.target.stage !== params.entryStage)
      ) {
        throw new Error(
          `Automation "${params.automationName}" does not match entryStage "${params.entryStage}"`,
        );
      }
      if (
        params.entryWorker !== undefined &&
        (automation.target.kind !== "worker" ||
          automation.target.worker !== params.entryWorker)
      ) {
        throw new Error(
          `Automation "${params.automationName}" does not match entryWorker "${params.entryWorker}"`,
        );
      }
      entryType = "automation";
      entryTarget = params.automationName;
      effectivePrompt = combinePrompts(automation.prompt, params.prompt);

      if (automation.target.kind === "worker") {
        const baseWorker = params.factory.workers[automation.target.worker];
        if (baseWorker === undefined) {
          throw new Error(
            `Automation "${params.automationName}" targets unknown worker "${automation.target.worker}"`,
          );
        }
        singleWorker = applyAutomationWorkerOverrides(baseWorker, automation);
      } else {
        const blueprint = params.factory.blueprint;
        if (blueprint === undefined) {
          throw new Error(
            `Automation "${params.automationName}" targets stage "${automation.target.stage}", but factory has no blueprint`,
          );
        }
        const located = locateStageInScope(
          blueprint,
          automation.target.stage,
          [],
          [{ scopePath: [], scope: blueprint }],
        );
        if (located === undefined) {
          throw new Error(
            `Automation "${params.automationName}" targets unknown stage "${automation.target.stage}"`,
          );
        }
        scopeStack = buildScopeStackForLocatedStage(blueprint, located);
      }
    } else if (params.entryStage !== undefined) {
      const blueprint = params.factory.blueprint;
      if (blueprint === undefined) {
        throw new Error(
          `Cannot start at entryStage "${params.entryStage}" because factory has no blueprint`,
        );
      }
      const located = locateStageInScope(
        blueprint,
        params.entryStage,
        [],
        [{ scopePath: [], scope: blueprint }],
      );
      if (located === undefined) {
        throw new Error(
          `entryStage "${params.entryStage}" not found in factory blueprint`,
        );
      }
      entryType = "stage";
      entryTarget = params.entryStage;
      scopeStack = buildScopeStackForLocatedStage(blueprint, located);
    } else if (params.entryWorker !== undefined) {
      const worker = params.factory.workers[params.entryWorker];
      if (worker === undefined) {
        throw new Error(`entryWorker "${params.entryWorker}" not found`);
      }
      entryType = "worker";
      entryTarget = params.entryWorker;
      singleWorker = worker;
    } else if (params.factory.blueprint !== undefined) {
      const rootWorker = params.factory.workers[params.factory.blueprint.worker];
      if (rootWorker === undefined) {
        throw new Error(
          `Blueprint root worker "${params.factory.blueprint.worker}" not found`,
        );
      }
      entryType = "foreman";
      entryTarget = params.factory.blueprint.worker;
      scopeStack = [
        {
          scopePath: [],
          scopeWorker: params.factory.blueprint.worker,
          pendingPhase: "enter_scope",
          nextGateIndex: 0,
        },
      ];
    } else {
      const foreman = params.factory.workers[params.factory.foremanWorker];
      if (foreman === undefined) {
        throw new Error(
          `Foreman worker "${params.factory.foremanWorker}" not found`,
        );
      }
      entryType = "foreman";
      entryTarget = params.factory.foremanWorker;
      singleWorker = foreman;
    }

    const state: EngineCheckpointState = {
      branchName,
      baseRefs: params.baseRefs,
      scopeStack,
      workerSessions: {},
      stageVisits: 0,
      gateAnswers: {},
    };

    const workItem = await this.deps.store.createWorkItem({
      id: workItemId,
      factoryName: params.factory.name,
      title,
      prompt: effectivePrompt,
      status: "running",
      entryType,
      entryTarget,
      ...(params.parentWorkItemId !== undefined
        ? { parentWorkItemId: params.parentWorkItemId }
        : {}),
      currentStage:
        scopeStack[scopeStack.length - 1]?.currentStageName ?? undefined,
      activeWorker: singleWorker?.name,
      context: buildContextWithCheckpoint(baseContext, state),
      artifacts: [],
    });

    await this.emitEvent({
      workItemId: workItem.id,
      type: "work_item_started",
      stageName: workItem.currentStage,
      workerName: singleWorker?.name,
      payload: {
        entryType,
        entryTarget,
        branchName,
        ...(params.parentWorkItemId !== undefined
          ? { parentWorkItemId: params.parentWorkItemId }
          : {}),
      },
    });

    if (singleWorker !== undefined) {
      return this.runSingleWorkerWorkItem({
        factory: params.factory,
        workItem,
        worker: singleWorker,
        prompt: effectivePrompt,
        baseContext,
        state,
      });
    }

    const runtimes = new Map<string, ActiveWorkerRuntime>();
    return this.runScopeLoop({
      factory: params.factory,
      workItem,
      baseContext,
      state,
      runtimes,
    });
  }

  async resumeGate(params: {
    readonly factory: CompiledFactory;
    readonly workItemId: string;
    readonly gateId: string;
    readonly answer: string;
    readonly answeredBy?: string;
  }): Promise<WorkItemRecord> {
    const workItem = await this.deps.store.getWorkItem(params.workItemId);
    if (workItem === undefined) {
      throw new Error(`Work item "${params.workItemId}" not found`);
    }
    if (workItem.status !== "waiting_human") {
      throw new Error(
        `Work item "${params.workItemId}" is not waiting on a gate (status: "${workItem.status}")`,
      );
    }
    if (workItem.openGateId !== params.gateId) {
      throw new Error(
        `Work item "${params.workItemId}" openGateId "${workItem.openGateId ?? ""}" does not match "${params.gateId}"`,
      );
    }

    const gate = await this.deps.store.getGateCheckpoint(params.gateId);
    if (gate === undefined) {
      throw new Error(`Gate checkpoint "${params.gateId}" not found`);
    }
    if (gate.workItemId !== params.workItemId) {
      throw new Error(
        `Gate checkpoint "${params.gateId}" belongs to work item "${gate.workItemId}"`,
      );
    }
    if (gate.status !== "open") {
      throw new Error(
        `Gate checkpoint "${params.gateId}" is not open (status: "${gate.status}")`,
      );
    }

    const blueprint = params.factory.blueprint;
    if (blueprint === undefined) {
      throw new Error("Factory has no blueprint for gate resumption");
    }

    const state = extractCheckpointFromContext(workItem.context);
    const baseContext = extractBaseContext(workItem.context);

    const answeredAt = new Date().toISOString();
    const answeredGate: GateCheckpoint = {
      ...gate,
      status: "answered",
      answer: params.answer,
      answeredBy: params.answeredBy,
      answeredAt,
    };
    await this.deps.store.saveGateCheckpoint(answeredGate);

    state.gateAnswers[gate.gateName] = params.answer;
    state.gateAnswers[`${gate.stageName}.${gate.gateName}`] = params.answer;
    const pendingGate = state.pendingGate;
    state.pendingGate = undefined;

    const workerName = pendingGate?.workerName ?? workItem.activeWorker;
    if (workerName === undefined) {
      throw new Error(
        `Cannot determine worker to resume gate "${params.gateId}"`,
      );
    }
    const worker = params.factory.workers[workerName];
    if (worker === undefined) {
      throw new Error(`Worker "${workerName}" not found in factory`);
    }

    let runningItem = await this.deps.store.updateWorkItem(workItem.id, {
      status: "running",
      openGateId: undefined,
      context: buildContextWithCheckpoint(baseContext, state),
    });

    await this.emitEvent({
      workItemId: workItem.id,
      runId: state.workerSessions[workerName]?.runId,
      type: "gate_answered",
      stageName: gate.stageName,
      workerName,
      payload: {
        gateId: gate.id,
        gateName: gate.gateName,
        answer: params.answer,
        answeredBy: params.answeredBy,
      },
    });

    const runtimes = new Map<string, ActiveWorkerRuntime>();
    const topFrame = state.scopeStack[state.scopeStack.length - 1];
    if (topFrame === undefined || topFrame.currentStageName === undefined) {
      return this.failWorkItem({
        workItem: runningItem,
        baseContext,
        state,
        error: "Serialized scope stack is empty on gate resume",
        runtimes,
      });
    }

    const scope = resolveScopeByPath(blueprint, topFrame.scopePath);
    const stage = scope.stages[topFrame.currentStageName];
    if (stage === undefined) {
      return this.failWorkItem({
        workItem: runningItem,
        baseContext,
        state,
        error: `Stage "${topFrame.currentStageName}" not found on gate resume`,
        runtimes,
      });
    }

    let resumeRunId: string | undefined;
    try {
      const parentRunId =
        workerName === topFrame.scopeWorker
          ? topFrame.parentDriverRunId
          : topFrame.driverRunId;

      const turn = await this.runWorkerTurn({
        factory: params.factory,
        workItemId: runningItem.id,
        worker,
        prompt: formatGateResumePrompt({
          workItemPrompt: runningItem.prompt,
          gate: answeredGate,
          edges: stage.to,
          state,
        }),
        state,
        runtimes,
        stageName: stage.name,
        parentRunId,
        modelOverride: stage.roleOverride?.model,
        reasoningLevelOverride: stage.roleOverride?.reasoningLevel,
      });
      resumeRunId = turn.runtime.checkpoint.runId;

      const validated = await this.validateAndRetryStageOutputs({
        factory: params.factory,
        workItemId: runningItem.id,
        stage,
        worker,
        state,
        runtimes,
        parentRunId,
        initialRuntime: turn.runtime,
        initialResult: turn.result,
      });
      const runtime = validated.runtime;
      const result = validated.result;
      resumeRunId = runtime.checkpoint.runId;

      if (workerName === topFrame.scopeWorker && topFrame.driverRunId === undefined) {
        topFrame.driverRunId = runtime.checkpoint.runId;
      }

      state.lastStageName = stage.name;
      state.lastWorkerName = workerName;
      state.lastOutputText = result.outputText;
      if (result.transition?.summary !== undefined) {
        state.lastSummary = result.transition.summary;
      }
      if (result.transition?.outputs !== undefined) {
        state.lastOutputs = result.transition.outputs;
      }

      await this.recordArtifactsFromOutputs(
        runningItem.id,
        result.transition?.outputs,
      );
      await this.recordArtifactsFromOutputs(
        runningItem.id,
        result.gateOpen?.context,
      );
      runningItem =
        (await this.deps.store.getWorkItem(runningItem.id)) ?? runningItem;

      if (!result.success) {
        throw new Error(
          result.error ?? `Worker "${workerName}" failed after gate resume`,
        );
      }

      if (result.spawns !== undefined && result.spawns.length > 0) {
        runningItem =
          (await this.spawnChildWorkItemsIfRequested({
            factory: params.factory,
            parentWorkItemId: runningItem.id,
            parentRunId: runtime.checkpoint.runId,
            stageName: stage.name,
            workerName,
            spawns: result.spawns,
          })) ?? runningItem;
      }

      if (result.gateOpen !== undefined) {
        const nextGateName = result.gateOpen.gateName;
        const gateIndex = stage.gates.findIndex((g) => g.name === nextGateName);
        if (gateIndex < 0) {
          throw new Error(
            `Stage "${stage.name}" tried to open undeclared gate "${nextGateName}"`,
          );
        }
        const declaredGate = stage.gates[gateIndex];
        if (declaredGate === undefined) {
          throw new Error(`Gate "${nextGateName}" missing on stage "${stage.name}"`);
        }
        topFrame.pendingPhase = "check_gates";
        topFrame.nextGateIndex = gateIndex + 1;
        return this.openGateAndPause({
          factory: params.factory,
          workItem: runningItem,
          baseContext,
          state,
          stageName: stage.name,
          gate: declaredGate,
          gateIndex,
          workerName,
          promptOverride: result.gateOpen.prompt,
          outputsOverride: result.gateOpen.outputs,
          runtimes,
        });
      }

      return this.runScopeLoop({
        factory: params.factory,
        workItem: runningItem,
        baseContext,
        state,
        runtimes,
        initialTransition: result.transition,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return this.failWorkItem({
        workItem: runningItem,
        baseContext,
        state,
        error: message,
        failingRunId: resumeRunId,
        runtimes,
      });
    }
  }

  async sendFollowup(params: {
    readonly factory: CompiledFactory;
    readonly workItemId: string;
    readonly prompt: string;
    readonly author?: string;
  }): Promise<WorkItemRecord> {
    if (params.prompt.trim().length === 0) {
      throw new Error("Follow-up prompt must not be empty");
    }
    const workItem = await this.deps.store.getWorkItem(params.workItemId);
    if (workItem === undefined) {
      throw new Error(`Work item "${params.workItemId}" not found`);
    }
    if (workItem.status === "cancelled") {
      throw new Error(`Work item "${params.workItemId}" is cancelled`);
    }

    const baseContext = extractBaseContext(workItem.context);
    let state: EngineCheckpointState;
    if (workItem.context[ENGINE_CONTEXT_KEY] !== undefined) {
      state = extractCheckpointFromContext(workItem.context);
    } else {
      const existingRuns = await this.deps.store.listWorkerRuns(workItem.id);
      const workerSessions: Record<string, WorkerSessionCheckpoint> = {};
      for (const run of existingRuns) {
        workerSessions[run.workerName] = {
          workerName: run.workerName,
          sessionId: run.sessionId,
          runId: run.runId,
          turnCount: 1,
          driver: run.driver,
          model: run.model,
          usage: run.usage,
        };
      }
      const rawBranch = workItem.context["branchName"];
      state = {
        branchName:
          typeof rawBranch === "string" && rawBranch.length > 0
            ? rawBranch
            : `factory/${workItem.id}`,
        scopeStack: [],
        workerSessions,
        stageVisits: 0,
        lastStageName: workItem.currentStage,
        lastWorkerName: workItem.activeWorker,
        gateAnswers: {},
      };
    }

    const workerName =
      workItem.activeWorker ?? state.lastWorkerName ?? params.factory.foremanWorker;
    const worker = params.factory.workers[workerName];
    if (worker === undefined) {
      throw new Error(`Worker "${workerName}" not found in factory`);
    }

    const wasWaitingHuman = workItem.status === "waiting_human";
    const originalOpenGateId = workItem.openGateId;

    const topFrame = state.scopeStack[state.scopeStack.length - 1];
    let currentStage: CompiledStage | undefined;
    if (params.factory.blueprint !== undefined) {
      if (topFrame?.currentStageName !== undefined) {
        const scope = resolveScopeByPath(
          params.factory.blueprint,
          topFrame.scopePath,
        );
        currentStage = scope.stages[topFrame.currentStageName];
      } else if (workItem.currentStage !== undefined) {
        currentStage = locateStageInScope(
          params.factory.blueprint,
          workItem.currentStage,
          [],
          [{ scopePath: [], scope: params.factory.blueprint }],
        )?.stage;
      }
    }

    let runningItem = await this.deps.store.updateWorkItem(workItem.id, {
      status: "running",
      activeWorker: workerName,
      activeSessionId: state.workerSessions[workerName]?.sessionId,
      context: buildContextWithCheckpoint(baseContext, state),
    });

    await this.emitEvent({
      workItemId: workItem.id,
      runId: state.workerSessions[workerName]?.runId,
      type: "followup_received",
      stageName: currentStage?.name ?? workItem.currentStage,
      workerName,
      payload: {
        prompt: params.prompt,
        ...(params.author !== undefined ? { author: params.author } : {}),
      },
    });

    const runtimes = new Map<string, ActiveWorkerRuntime>();
    let followupRunId: string | undefined;

    try {
      const parentRunId =
        topFrame !== undefined
          ? workerName === topFrame.scopeWorker
            ? topFrame.parentDriverRunId
            : topFrame.driverRunId
          : undefined;

      const { runtime, result } = await this.runWorkerTurn({
        factory: params.factory,
        workItemId: runningItem.id,
        worker,
        prompt: formatFollowupPrompt({
          prompt: params.prompt,
          author: params.author,
          stageName: currentStage?.name ?? runningItem.currentStage,
          edges: currentStage?.to,
        }),
        state,
        runtimes,
        stageName: currentStage?.name ?? runningItem.currentStage,
        parentRunId,
        modelOverride: currentStage?.roleOverride?.model,
        reasoningLevelOverride: currentStage?.roleOverride?.reasoningLevel,
      });
      followupRunId = runtime.checkpoint.runId;

      state.lastWorkerName = workerName;
      state.lastOutputText = result.outputText;
      state.lastSummary = result.transition?.summary ?? result.outputText;
      if (result.transition?.outputs !== undefined) {
        state.lastOutputs = result.transition.outputs;
      }

      await this.recordArtifactsFromOutputs(
        runningItem.id,
        result.transition?.outputs,
      );
      await this.recordArtifactsFromOutputs(
        runningItem.id,
        result.gateOpen?.context,
      );
      runningItem =
        (await this.deps.store.getWorkItem(runningItem.id)) ?? runningItem;

      if (!result.success) {
        throw new Error(
          result.error ?? `Worker "${workerName}" failed during follow-up`,
        );
      }

      if (result.spawns !== undefined && result.spawns.length > 0) {
        runningItem =
          (await this.spawnChildWorkItemsIfRequested({
            factory: params.factory,
            parentWorkItemId: runningItem.id,
            parentRunId: runtime.checkpoint.runId,
            stageName: currentStage?.name ?? runningItem.currentStage,
            workerName,
            spawns: result.spawns,
          })) ?? runningItem;
      }

      if (result.gateOpen !== undefined) {
        if (originalOpenGateId !== undefined) {
          const prevGate =
            await this.deps.store.getGateCheckpoint(originalOpenGateId);
          if (prevGate !== undefined && prevGate.status === "open") {
            await this.deps.store.saveGateCheckpoint({
              ...prevGate,
              status: "cancelled",
              answer: "Superseded by follow-up gate",
              answeredBy: params.author ?? "followup",
              answeredAt: new Date().toISOString(),
            });
          }
          state.pendingGate = undefined;
        }

        if (currentStage !== undefined) {
          const nextGateName = result.gateOpen.gateName;
          const gateIndex = currentStage.gates.findIndex(
            (g) => g.name === nextGateName,
          );
          if (gateIndex < 0) {
            throw new Error(
              `Stage "${currentStage.name}" tried to open undeclared gate "${nextGateName}"`,
            );
          }
          const declaredGate = currentStage.gates[gateIndex];
          if (declaredGate === undefined) {
            throw new Error(
              `Gate "${nextGateName}" missing on stage "${currentStage.name}"`,
            );
          }
          if (topFrame !== undefined) {
            topFrame.pendingPhase = "check_gates";
            topFrame.nextGateIndex = gateIndex + 1;
          }
          return this.openGateAndPause({
            factory: params.factory,
            workItem: runningItem,
            baseContext,
            state,
            stageName: currentStage.name,
            gate: declaredGate,
            gateIndex,
            workerName,
            promptOverride: result.gateOpen.prompt,
            outputsOverride: result.gateOpen.outputs,
            runtimes,
          });
        }

        const dynamicGate: CompiledGate = {
          name: result.gateOpen.gateName,
          prompt: result.gateOpen.prompt,
          outputs: result.gateOpen.outputs,
        };
        return this.openGateAndPause({
          factory: params.factory,
          workItem: runningItem,
          baseContext,
          state,
          stageName: runningItem.currentStage ?? "followup",
          gate: dynamicGate,
          gateIndex: 0,
          workerName,
          promptOverride: result.gateOpen.prompt,
          outputsOverride: result.gateOpen.outputs,
          runtimes,
        });
      }

      if (result.transition !== undefined) {
        if (originalOpenGateId !== undefined) {
          const prevGate =
            await this.deps.store.getGateCheckpoint(originalOpenGateId);
          if (prevGate !== undefined && prevGate.status === "open") {
            await this.deps.store.saveGateCheckpoint({
              ...prevGate,
              status: "answered",
              answer: "followup_transition",
              answeredBy: params.author ?? "followup",
              answeredAt: new Date().toISOString(),
            });
          }
          state.pendingGate = undefined;
        }

        if (params.factory.blueprint !== undefined) {
          if (state.scopeStack.length > 0) {
            return this.runScopeLoop({
              factory: params.factory,
              workItem: runningItem,
              baseContext,
              state,
              runtimes,
              initialTransition: result.transition,
            });
          }
          if (result.transition.toStage !== "end") {
            const located = locateStageInScope(
              params.factory.blueprint,
              result.transition.toStage,
              [],
              [{ scopePath: [], scope: params.factory.blueprint }],
            );
            if (located === undefined) {
              throw new Error(
                `Illegal transition target "${result.transition.toStage}" during follow-up`,
              );
            }
            state.scopeStack.push(
              ...buildScopeStackForLocatedStage(
                params.factory.blueprint,
                located,
              ),
            );
            return this.runScopeLoop({
              factory: params.factory,
              workItem: runningItem,
              baseContext,
              state,
              runtimes,
            });
          }
        }
      }

      if (wasWaitingHuman && originalOpenGateId !== undefined) {
        await this.deps.store.updateWorkerRun(runtime.checkpoint.runId, {
          status: "waiting_human",
          usage: runtime.checkpoint.usage,
        });
        const paused = await this.deps.store.updateWorkItem(runningItem.id, {
          status: "waiting_human",
          openGateId: originalOpenGateId,
          activeWorker: workerName,
          activeSessionId: runtime.checkpoint.sessionId,
          context: buildContextWithCheckpoint(baseContext, state),
        });
        await this.disposeRuntimes(runtimes, false);
        return paused;
      }

      await this.finalizeWorkerRuns({
        state,
        status: "completed",
      });

      const completed = await this.deps.store.updateWorkItem(runningItem.id, {
        status: "completed",
        openGateId: undefined,
        activeWorker: workerName,
        activeSessionId: runtime.checkpoint.sessionId,
        completedAt: new Date().toISOString(),
        error: undefined,
        context: buildContextWithCheckpoint(baseContext, state),
      });

      await this.emitEvent({
        workItemId: completed.id,
        runId: runtime.checkpoint.runId,
        type: "work_item_completed",
        stageName: completed.currentStage,
        workerName,
        payload: {
          followup: true,
        },
      });

      await this.disposeRuntimes(runtimes, true);
      await this.notifyWorkItemCompleted(params.factory, completed);
      return completed;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return this.failWorkItem({
        workItem: runningItem,
        baseContext,
        state,
        error: message,
        failingRunId: followupRunId,
        runtimes,
      });
    }
  }

  async askForeman(params: {
    readonly factory: CompiledFactory;
    readonly workItemId: string;
    readonly question: string;
  }): Promise<{
    readonly answer: string;
    readonly status: WorkItemStatus;
    readonly currentStage?: string;
    readonly activeWorker?: string;
  }> {
    if (params.question.trim().length === 0) {
      throw new Error("Question for foreman must not be empty");
    }
    const workItem = await this.deps.store.getWorkItem(params.workItemId);
    if (workItem === undefined) {
      throw new Error(`Work item "${params.workItemId}" not found`);
    }
    const foreman = params.factory.workers[params.factory.foremanWorker];
    if (foreman === undefined) {
      throw new Error(
        `Foreman worker "${params.factory.foremanWorker}" not found in factory`,
      );
    }

    const [events, runs, openGates] = await Promise.all([
      this.deps.store.listEvents(workItem.id),
      this.deps.store.listWorkerRuns(workItem.id),
      this.deps.store.listOpenGates(workItem.id),
    ]);
    const recentEvents = events.slice(-25);

    const driverInfo = resolveDriverAndModel(this.deps.harnesses, foreman);
    const runner = resolveWorkerRunner(params.factory, foreman);
    const requiredRepos = resolveWorkerRequiredRepos(params.factory, foreman);
    const secrets = await this.resolveScopedSecrets(foreman);

    const qaId = randomUUID();
    const qaSessionId = `foreman-qa-${qaId}`;
    const lease = await this.deps.runners.acquire({
      factory: params.factory,
      runner,
      workItemId: workItem.id,
      requiredRepos,
      secrets,
      branchName: qaSessionId,
    });

    let hooks: PreparedHookSession | undefined;
    try {
      hooks = await this.deps.hooks.prepare({
        factory: params.factory,
        worker: foreman,
        workItemId: workItem.id,
        sessionId: qaSessionId,
        workspaceDir: lease.workDir,
        preparedRepos: lease.repos,
      });

      const result = await driverInfo.adapter.runTurn({
        sessionId: qaSessionId,
        workItemId: workItem.id,
        worker: foreman,
        prompt: formatAskForemanPrompt({
          workItem,
          question: params.question,
          recentEvents,
          runs,
          openGates,
        }),
        systemPrompt: foreman.prompt,
        lease,
        hooks,
        model: driverInfo.model,
        reasoningLevel: driverInfo.reasoningLevel,
        env: secrets,
        resumeSession: false,
      });

      if (!result.success) {
        throw new Error(result.error ?? "Foreman Q&A turn failed");
      }

      const latest = await this.deps.store.getWorkItem(workItem.id);
      const current = latest ?? workItem;
      return {
        answer: result.outputText,
        status: current.status,
        currentStage: current.currentStage,
        activeWorker: current.activeWorker,
      };
    } finally {
      if (driverInfo.adapter.closeSession !== undefined) {
        try {
          await driverInfo.adapter.closeSession(qaSessionId);
        } catch {
        }
      }
      if (hooks !== undefined) {
        try {
          await hooks.dispose();
        } catch {
        }
      }
      try {
        await lease.dispose();
      } catch {
      }
    }
  }

  async cancelWorkItem(
    workItemId: string,
    reason?: string,
  ): Promise<WorkItemRecord> {
    const existing = await this.deps.store.getWorkItem(workItemId);
    if (existing === undefined) {
      throw new Error(`Work item "${workItemId}" not found`);
    }
    if (existing.status === "cancelled") {
      return existing;
    }

    this.cancelledWorkItems.add(workItemId);
    const now = new Date().toISOString();

    const openGates = await this.deps.store.listOpenGates(workItemId);
    for (const gate of openGates) {
      await this.deps.store.saveGateCheckpoint({
        ...gate,
        status: "cancelled",
        answeredAt: now,
        answer: reason ?? "Work item cancelled",
      });
    }

    const runs = await this.deps.store.listWorkerRuns(workItemId);
    for (const run of runs) {
      if (run.status === "running" || run.status === "waiting_human") {
        await this.deps.store.updateWorkerRun(run.runId, {
          status: "failed",
          finishedAt: now,
          error: reason ?? "Work item cancelled",
        });
      }
    }

    const updated = await this.deps.store.updateWorkItem(workItemId, {
      status: "cancelled",
      openGateId: undefined,
      completedAt: now,
      error: reason,
    });

    await this.emitEvent({
      workItemId,
      type: "work_item_cancelled",
      stageName: updated.currentStage,
      workerName: updated.activeWorker,
      payload: {
        reason: reason ?? "cancelled",
        cancelledGates: openGates.map((g) => g.id),
      },
    });

    return updated;
  }
}

function buildScopeStackForLocatedStage(
  root: CompiledBlueprintScope,
  located: LocatedStage,
): ScopeFrameState[] {
  const stack: ScopeFrameState[] = [];
  for (let i = 0; i < located.scopeChain.length; i += 1) {
    const entry = located.scopeChain[i];
    if (entry === undefined) {
      continue;
    }
    const isLeafContainer = i === located.scopeChain.length - 1;
    const nextEntry = located.scopeChain[i + 1];
    const currentStageName = isLeafContainer
      ? located.stage.name
      : nextEntry?.scopeStageName;
    stack.push({
      scopePath: entry.scopePath,
      scopeStageName: entry.scopeStageName,
      scopeWorker: entry.scope.worker,
      currentStageName,
      pendingPhase: isLeafContainer ? "run_stage" : "check_gates",
      nextGateIndex: 0,
    });
  }
  if (stack.length === 0) {
    stack.push({
      scopePath: [],
      scopeWorker: root.worker,
      currentStageName: located.stage.name,
      pendingPhase: "run_stage",
      nextGateIndex: 0,
    });
  }
  return stack;
}

/**
 * Create a DefaultBlueprintEngine wired to the provided store, runners, harnesses, and hooks.
 */
export function createBlueprintEngine(
  deps: BlueprintEngineDeps,
): BlueprintEngine {
  return new DefaultBlueprintEngine(deps);
}
