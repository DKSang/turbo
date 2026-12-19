import type {
  CompiledFactory,
  CompiledHookSource,
  CompiledRunner,
  CompiledWorker,
  RepoAttachment,
} from "./compiled.js";
import type { ValidationResult } from "./diagnostics.js";
import type { ScoreRecord } from "./eval.js";

export interface CompileOptions {
  readonly strict?: boolean;
  readonly resolveImports?: boolean;
  readonly sharedSourceRoots?: Readonly<Record<string, string>>;
}

export interface CompilerService {
  compile(factoryRoot: string, options?: CompileOptions): Promise<CompiledFactory>;
  validate(
    factoryRoot: string,
    options?: CompileOptions,
  ): Promise<ValidationResult<CompiledFactory>>;
}

export type HookEventType =
  | "PreToolUse"
  | "PostToolUse"
  | "BeforeShellExecution"
  | "AfterShellExecution"
  | "Stop"
  | "SessionStart"
  | "SessionEnd";

export interface HookEvent {
  readonly event: HookEventType;
  readonly toolName?: string;
  readonly toolInput?: Readonly<Record<string, unknown>>;
  readonly command?: string;
  readonly filePath?: string;
  readonly cwd: string;
  readonly sessionId: string;
  readonly workItemId: string;
  readonly rawPayload?: Readonly<Record<string, unknown>>;
}

export type HookVerdictDecision = "allow" | "deny" | "ask" | "fail_run";

export interface HookVerdict {
  readonly decision: HookVerdictDecision;
  readonly reason?: string;
  readonly sourcePath?: string;
  readonly strict: boolean;
  readonly durationMs: number;
  readonly error?: string;
}

export interface HookSessionReport {
  readonly sessionId: string;
  readonly workItemId: string;
  readonly loadedSources: readonly CompiledHookSource[];
  readonly totalInvocations: number;
  readonly denials: readonly HookVerdict[];
  readonly failures: readonly HookVerdict[];
}

export interface PreparedHookSession {
  readonly sessionId: string;
  readonly workItemId: string;
  readonly sources: readonly CompiledHookSource[];
  evaluate(event: HookEvent): Promise<HookVerdict>;
  loadDeferred(repoRoot: string, repo: RepoAttachment): Promise<void>;
  getReport(): HookSessionReport;
  dispose(): Promise<void>;
}

export interface HookEngine {
  prepare(params: {
    readonly factory: CompiledFactory;
    readonly worker: CompiledWorker;
    readonly workItemId: string;
    readonly sessionId: string;
    readonly workspaceDir: string;
    readonly preparedRepos?: readonly ResolvedRepoCheckout[];
  }): Promise<PreparedHookSession>;
}

export interface ResolvedRepoCheckout {
  readonly attachment: RepoAttachment;
  readonly checkoutPath: string;
  readonly branch: string;
  readonly commitSha: string;
}

export interface ExecOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

export interface ExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly timedOut: boolean;
}

export interface SpawnStreamRequest {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly stdinPayload?: string;
}

export interface SpawnStreamHandle {
  readonly pid?: number;
  readonly stdin?: NodeJS.WritableStream | null;
  readonly stdout: NodeJS.ReadableStream;
  readonly stderr: NodeJS.ReadableStream;
  kill(): void;
  wait(): Promise<{
    readonly exitCode: number;
    readonly signal?: string | null;
  }>;
}

export interface RunnerLease {
  readonly leaseId: string;
  readonly runner: CompiledRunner;
  readonly workDir: string;
  readonly repos: readonly ResolvedRepoCheckout[];
  exec(command: string, options?: ExecOptions): Promise<ExecResult>;
  spawnStream?(req: SpawnStreamRequest): Promise<SpawnStreamHandle>;
  dispose(): Promise<void>;
}

export interface RunnerManager {
  acquire(params: {
    readonly factory: CompiledFactory;
    readonly runner: CompiledRunner;
    readonly workItemId: string;
    readonly requiredRepos: readonly RepoAttachment[];
    readonly secrets?: Readonly<Record<string, string>>;
    readonly branchName?: string;
    readonly baseRefs?: Readonly<Record<string, string>>;
  }): Promise<RunnerLease>;
  prewarm?(params: {
    readonly factory: CompiledFactory;
    readonly runner: CompiledRunner;
    readonly count?: number;
  }): Promise<number>;
  cleanupStale(maxAgeMs?: number): Promise<number>;
}

export type HarnessDriver =
  | "agy"
  | "claude-code"
  | "codex"
  | "custom"
  | (string & {});

export interface StageTransitionCall {
  readonly toStage: string;
  readonly summary?: string;
  readonly outputs?: Readonly<Record<string, unknown>>;
}

export interface GateOpenCall {
  readonly gateName: string;
  readonly prompt: string;
  readonly outputs: string;
  readonly context?: Readonly<Record<string, unknown>>;
}

export interface TokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly totalCostUsd?: number;
}

export interface HarnessTurnInput {
  readonly sessionId: string;
  readonly workItemId: string;
  readonly stageName?: string;
  readonly worker: CompiledWorker;
  readonly prompt: string;
  readonly systemPrompt: string;
  readonly lease: RunnerLease;
  readonly hooks: PreparedHookSession;
  readonly model?: string;
  readonly reasoningLevel?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly resumeSession?: boolean;
}

export interface ChildSpawnDirective {
  readonly title: string;
  readonly prompt: string;
  readonly entryStage?: string;
  readonly entryWorker?: string;
  readonly context?: Readonly<Record<string, unknown>>;
}

export interface HarnessTurnResult {
  readonly sessionId: string;
  readonly success: boolean;
  readonly outputText: string;
  readonly transition?: StageTransitionCall;
  readonly gateOpen?: GateOpenCall;
  readonly spawns?: readonly ChildSpawnDirective[];
  readonly usage?: TokenUsage;
  readonly durationMs: number;
  readonly error?: string;
  readonly rawEvents?: readonly Record<string, unknown>[];
}

export interface HarnessAdapter {
  readonly driver: HarnessDriver;
  runTurn(input: HarnessTurnInput): Promise<HarnessTurnResult>;
  closeSession?(sessionId: string): Promise<void>;
}

export interface HarnessRegistry {
  get(driver: HarnessDriver): HarnessAdapter;
  register?(adapter: HarnessAdapter): void;
  has?(driver: string): boolean;
}

export type WorkItemStatus =
  | "queued"
  | "running"
  | "waiting_human"
  | "completed"
  | "failed"
  | "cancelled";

export type RunArtifactKind =
  | "PLAN"
  | "PULL_REQUEST"
  | "SCREENSHOT"
  | "FILE"
  | "TRANSCRIPT"
  | "DIFF";

export interface RunArtifact {
  readonly id: string;
  readonly kind: RunArtifactKind;
  readonly title: string;
  readonly uri?: string;
  readonly path?: string;
  readonly mimeType?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly createdAt: string;
}

export interface GateCheckpoint {
  readonly id: string;
  readonly workItemId: string;
  readonly stageName: string;
  readonly gateName: string;
  readonly prompt: string;
  readonly expectedOutputs: string;
  readonly status: "open" | "answered" | "cancelled";
  readonly openedAt: string;
  readonly answeredAt?: string;
  readonly answer?: string;
  readonly answeredBy?: string;
}

export interface WorkerRunRecord {
  readonly runId: string;
  readonly workItemId: string;
  readonly parentRunId?: string;
  readonly stageName?: string;
  readonly workerName: string;
  readonly driver: HarnessDriver;
  readonly model: string;
  readonly sessionId: string;
  readonly status: "running" | "completed" | "failed" | "waiting_human";
  readonly startedAt: string;
  readonly finishedAt?: string;
  readonly usage?: TokenUsage;
  readonly transcriptPath?: string;
  readonly diffPath?: string;
  readonly error?: string;
}

export interface WorkItemRecord {
  readonly id: string;
  readonly factoryName: string;
  readonly title: string;
  readonly prompt: string;
  readonly status: WorkItemStatus;
  readonly entryType: "foreman" | "worker" | "stage" | "automation";
  readonly entryTarget: string;
  readonly parentWorkItemId?: string;
  readonly childWorkItemIds?: readonly string[];
  readonly foremanSummary?: string;
  readonly currentStage?: string;
  readonly activeWorker?: string;
  readonly activeSessionId?: string;
  readonly context: Readonly<Record<string, unknown>>;
  readonly artifacts: readonly RunArtifact[];
  readonly openGateId?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt?: string;
  readonly error?: string;
}

export interface RunEvent {
  readonly id: string;
  readonly workItemId: string;
  readonly runId?: string;
  readonly timestamp: string;
  readonly type: string;
  readonly stageName?: string;
  readonly workerName?: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface WorkerMetricBreakdown {
  readonly runs: number;
  readonly costUsd: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface MetricsTimeseriesPoint {
  readonly bucketStart: string;
  readonly workItems: number;
  readonly completedWorkItems: number;
  readonly mergedPrs: number;
  readonly costUsd: number;
  readonly costPerMergedPrUsd: number | null;
}

export interface FactoryMetricsSummary {
  readonly totalWorkItems: number;
  readonly byStatus: Readonly<Record<WorkItemStatus, number>>;
  readonly totalRuns: number;
  readonly totalDurationMs: number;
  readonly totalCostUsd: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly hookDenials: number;
  readonly openGates: number;
  readonly totalPullRequestsOpened?: number;
  readonly mergedPullRequests: number;
  readonly mergeRate?: number | null;
  readonly scorerPassRate?: number | null;
  readonly costPerMergedPrUsd: number | null;
  readonly byWorker?: Readonly<Record<string, WorkerMetricBreakdown>>;
}

export interface RunStore {
  createWorkItem(
    input: Omit<WorkItemRecord, "createdAt" | "updatedAt">,
  ): Promise<WorkItemRecord>;
  getWorkItem(id: string): Promise<WorkItemRecord | undefined>;
  listWorkItems(filter?: {
    readonly status?: WorkItemStatus;
    readonly limit?: number;
  }): Promise<readonly WorkItemRecord[]>;
  updateWorkItem(
    id: string,
    patch: Partial<WorkItemRecord>,
  ): Promise<WorkItemRecord>;
  recordWorkerRun(run: WorkerRunRecord): Promise<void>;
  updateWorkerRun(runId: string, patch: Partial<WorkerRunRecord>): Promise<void>;
  listWorkerRuns(workItemId: string): Promise<readonly WorkerRunRecord[]>;
  saveGateCheckpoint(gate: GateCheckpoint): Promise<void>;
  getGateCheckpoint(gateId: string): Promise<GateCheckpoint | undefined>;
  listOpenGates(workItemId?: string): Promise<readonly GateCheckpoint[]>;
  appendEvent(event: RunEvent): Promise<void>;
  listEvents(workItemId: string, since?: string): Promise<readonly RunEvent[]>;
  addArtifact(workItemId: string, artifact: RunArtifact): Promise<void>;
  recordScore(score: ScoreRecord): Promise<void>;
  listScores(filter?: {
    readonly workItemId?: string;
    readonly scorerSlug?: string;
    readonly passed?: boolean;
  }): Promise<readonly ScoreRecord[]>;
  saveRunTranscript?(
    workItemId: string,
    runId: string,
    content: string,
  ): Promise<string>;
  getRunTranscript?(
    workItemId: string,
    runId: string,
  ): Promise<string | undefined>;
  saveRunDiff?(
    workItemId: string,
    runId: string,
    diff: string,
  ): Promise<string>;
  getRunDiff?(
    workItemId: string,
    runId: string,
  ): Promise<string | undefined>;
  getMetricsSummary(): Promise<FactoryMetricsSummary>;
  getMetricsTimeseries?(options?: {
    readonly bucket?: "day" | "week";
    readonly limit?: number;
  }): Promise<readonly MetricsTimeseriesPoint[]>;
  recoverInterruptedRuns?(reason?: string): Promise<readonly WorkItemRecord[]>;
}

export interface BlueprintEngine {
  startWorkItem(params: {
    readonly factory: CompiledFactory;
    readonly prompt: string;
    readonly title?: string;
    readonly entryStage?: string;
    readonly entryWorker?: string;
    readonly automationName?: string;
    readonly parentWorkItemId?: string;
    readonly context?: Readonly<Record<string, unknown>>;
    readonly baseRefs?: Readonly<Record<string, string>>;
  }): Promise<WorkItemRecord>;
  resumeGate(params: {
    readonly factory: CompiledFactory;
    readonly workItemId: string;
    readonly gateId: string;
    readonly answer: string;
    readonly answeredBy?: string;
  }): Promise<WorkItemRecord>;
  sendFollowup(params: {
    readonly factory: CompiledFactory;
    readonly workItemId: string;
    readonly prompt: string;
    readonly author?: string;
  }): Promise<WorkItemRecord>;
  askForeman?(params: {
    readonly factory: CompiledFactory;
    readonly workItemId: string;
    readonly question: string;
  }): Promise<{
    readonly answer: string;
    readonly status: WorkItemStatus;
    readonly currentStage?: string;
    readonly activeWorker?: string;
  }>;
  cancelWorkItem(workItemId: string, reason?: string): Promise<WorkItemRecord>;
}

export type TelemetryLogLevel = "info" | "warn" | "error";

export type TelemetryMessageLevel =
  | "debug"
  | "info"
  | "warning"
  | "error"
  | "fatal";

export type TelemetryMetricKind = "count" | "gauge" | "distribution";

export type TelemetryAttributeValue = string | number | boolean;

export interface TelemetrySpanContext {
  readonly name: string;
  readonly op: string;
  readonly attributes?: Readonly<Record<string, TelemetryAttributeValue>>;
}

export interface TelemetryReporter {
  readonly enabled: boolean;
  captureException(
    error: unknown,
    context?: Readonly<Record<string, unknown>>,
  ): string | undefined;
  captureMessage(
    message: string,
    level?: TelemetryMessageLevel,
    context?: Readonly<Record<string, unknown>>,
  ): string | undefined;
  withSpan<T>(
    options: TelemetrySpanContext,
    fn: () => Promise<T> | T,
  ): Promise<T>;
  log(
    level: TelemetryLogLevel,
    message: string,
    attributes?: Readonly<Record<string, TelemetryAttributeValue>>,
  ): void;
  recordMetric(
    kind: TelemetryMetricKind,
    name: string,
    value: number,
    attributes?: Readonly<Record<string, TelemetryAttributeValue>>,
  ): void;
  flush(timeoutMs?: number): Promise<boolean>;
}
