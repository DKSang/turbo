import type {
  CompiledFactory,
  CompiledHookSource,
  CompiledWorker,
  HookEngine,
  HookEvent,
  HookSessionReport,
  HookVerdict,
  McpServerConfig,
  PreparedHookSession,
  RepoAttachment,
  ResolvedRepoCheckout,
} from "../contracts/index.js";
import {
  ConcurrencySemaphore,
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_POST_TOOL_TIMEOUT_MS,
  DEFAULT_PRE_TOOL_TIMEOUT_MS,
  executeHookCommand,
  matchesHookCommand,
  mergeHookOutcomes,
} from "./executor.js";
import {
  collectOrderedHookSources,
  loadCursorSourceFromBase,
  mergeLoadedSourceRecord,
  repoMatchesRef,
  resolveHookSourceAtPrepare,
} from "./loader.js";
import { evaluateScopedMcpGuard } from "./mcp-guard.js";
import type {
  HookEngineOptions,
  LoadedHookCommand,
  LoadedHookSourceRecord,
  PendingDeferredHookSource,
  ResolvedHookEngineConfig,
} from "./types.js";

function resolveEngineConfig(options?: HookEngineOptions): ResolvedHookEngineConfig {
  const preToolTimeoutMs = options?.preToolTimeoutMs ?? options?.defaultTimeoutMs ?? DEFAULT_PRE_TOOL_TIMEOUT_MS;
  const postToolTimeoutMs = options?.postToolTimeoutMs ?? options?.defaultTimeoutMs ?? DEFAULT_POST_TOOL_TIMEOUT_MS;
  const defaultTimeoutMs = options?.defaultTimeoutMs ?? DEFAULT_PRE_TOOL_TIMEOUT_MS;
  const maxOutputBytes = options?.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const maxConcurrency = options?.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;

  if (!Number.isFinite(preToolTimeoutMs) || preToolTimeoutMs <= 0) {
    throw new Error(`Invalid preToolTimeoutMs: ${preToolTimeoutMs}`);
  }
  if (!Number.isFinite(postToolTimeoutMs) || postToolTimeoutMs <= 0) {
    throw new Error(`Invalid postToolTimeoutMs: ${postToolTimeoutMs}`);
  }
  if (!Number.isFinite(maxOutputBytes) || maxOutputBytes <= 0) {
    throw new Error(`Invalid maxOutputBytes: ${maxOutputBytes}`);
  }
  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) {
    throw new Error(`Invalid maxConcurrency: ${maxConcurrency}`);
  }

  return {
    preToolTimeoutMs,
    postToolTimeoutMs,
    defaultTimeoutMs,
    maxOutputBytes,
    maxConcurrency,
  };
}

/**
 * Active hook session evaluating events, scoped MCP permissions, and deferred repository hooks.
 */
export class DefaultPreparedHookSession implements PreparedHookSession {
  readonly sessionId: string;
  readonly workItemId: string;
  readonly workspaceDir: string;
  readonly mcpServers: Readonly<Record<string, McpServerConfig>>;

  private readonly records: LoadedHookSourceRecord[];
  private readonly pendingDeferred: PendingDeferredHookSource[];
  private readonly config: ResolvedHookEngineConfig;
  private readonly semaphore: ConcurrencySemaphore;
  private readonly denials: HookVerdict[] = [];
  private readonly failures: HookVerdict[];
  private readonly refreshCallbacks: Array<() => void> = [];
  private totalInvocations = 0;
  private disposed = false;

  constructor(params: {
    readonly sessionId: string;
    readonly workItemId: string;
    readonly workspaceDir: string;
    readonly mcpServers: Readonly<Record<string, McpServerConfig>>;
    readonly records: LoadedHookSourceRecord[];
    readonly pendingDeferred: PendingDeferredHookSource[];
    readonly initialFailures: HookVerdict[];
    readonly config: ResolvedHookEngineConfig;
  }) {
    this.sessionId = params.sessionId;
    this.workItemId = params.workItemId;
    this.workspaceDir = params.workspaceDir;
    this.mcpServers = params.mcpServers;
    this.records = params.records;
    this.pendingDeferred = params.pendingDeferred;
    this.failures = [...params.initialFailures];
    this.config = params.config;
    this.semaphore = new ConcurrencySemaphore(params.config.maxConcurrency);
  }

  get sources(): readonly CompiledHookSource[] {
    return this.records.map((record) => record.source);
  }

  getLoadedCommands(): readonly LoadedHookCommand[] {
    return this.records.flatMap((record) => record.commands);
  }

  getEngineConfig(): ResolvedHookEngineConfig {
    return this.config;
  }

  onDeferredLoaded(callback: () => void): void {
    this.refreshCallbacks.push(callback);
  }

  async evaluate(event: HookEvent): Promise<HookVerdict> {
    const startedAt = Date.now();
    this.totalInvocations += 1;

    if (this.disposed) {
      const verdict: HookVerdict = {
        decision: "deny",
        reason: "Hook session has been disposed",
        error: "Hook session has been disposed",
        strict: true,
        durationMs: Math.max(0, Date.now() - startedAt),
      };
      this.denials.push(verdict);
      this.failures.push(verdict);
      return verdict;
    }

    const mcpDenial = evaluateScopedMcpGuard(event, this.mcpServers, startedAt);
    if (mcpDenial) {
      this.denials.push(mcpDenial);
      return mcpDenial;
    }

    const matchingCommands = this.getLoadedCommands().filter((command) =>
      matchesHookCommand(command, event),
    );
    if (matchingCommands.length === 0) {
      return {
        decision: "allow",
        strict: false,
        durationMs: Math.max(0, Date.now() - startedAt),
      };
    }

    const outcomes = await Promise.all(
      matchingCommands.map((command) =>
        executeHookCommand(command, event, this.config, this.semaphore),
      ),
    );

    for (const outcome of outcomes) {
      if (outcome.failed) {
        this.failures.push(outcome.verdict);
      }
    }

    const merged = mergeHookOutcomes(outcomes, Math.max(0, Date.now() - startedAt));
    if (merged.decision === "deny" || merged.decision === "fail_run") {
      this.denials.push(merged);
    }

    return merged;
  }

  async loadDeferred(repoRoot: string, repo: RepoAttachment): Promise<void> {
    const remaining: PendingDeferredHookSource[] = [];
    const matched: PendingDeferredHookSource[] = [];

    for (const entry of this.pendingDeferred) {
      const ref = entry.source.repository;
      if (ref && repoMatchesRef(repo, ref)) {
        matched.push(entry);
      } else {
        remaining.push(entry);
      }
    }

    if (matched.length === 0) {
      return;
    }

    this.pendingDeferred.length = 0;
    this.pendingDeferred.push(...remaining);

    for (const entry of matched) {
      const outcome = loadCursorSourceFromBase(entry.source, repoRoot);
      if (outcome.kind === "loaded") {
        mergeLoadedSourceRecord(this.records, outcome.record);
      } else if (outcome.kind === "missing") {
        this.failures.push({
          decision: "deny",
          reason: outcome.reason,
          error: outcome.reason,
          sourcePath: outcome.targetPath,
          strict: entry.source.strict,
          durationMs: 0,
        });
      }
    }

    for (const callback of this.refreshCallbacks) {
      callback();
    }
  }

  getReport(): HookSessionReport {
    return {
      sessionId: this.sessionId,
      workItemId: this.workItemId,
      loadedSources: this.sources,
      totalInvocations: this.totalInvocations,
      denials: [...this.denials],
      failures: [...this.failures],
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
  }
}

/**
 * Default fail-closed Open Factory HookEngine supporting Cursor-format hooks and scoped MCP enforcement.
 */
export class DefaultHookEngine implements HookEngine {
  private readonly config: ResolvedHookEngineConfig;

  constructor(options?: HookEngineOptions) {
    this.config = resolveEngineConfig(options);
  }

  async prepare(params: {
    readonly factory: CompiledFactory;
    readonly worker: CompiledWorker;
    readonly workItemId: string;
    readonly sessionId: string;
    readonly workspaceDir: string;
    readonly preparedRepos?: readonly ResolvedRepoCheckout[];
  }): Promise<PreparedHookSession> {
    const orderedSources = collectOrderedHookSources(params.factory, params.worker);
    const records: LoadedHookSourceRecord[] = [];
    const pendingDeferred: PendingDeferredHookSource[] = [];
    const initialFailures: HookVerdict[] = [];

    for (const source of orderedSources) {
      const outcome = resolveHookSourceAtPrepare(
        source,
        params.factory,
        params.preparedRepos,
      );
      if (outcome.kind === "loaded") {
        mergeLoadedSourceRecord(records, outcome.record);
      } else if (outcome.kind === "deferred") {
        pendingDeferred.push(outcome.pending);
      } else {
        initialFailures.push({
          decision: "deny",
          reason: outcome.reason,
          error: outcome.reason,
          sourcePath: outcome.targetPath,
          strict: source.strict,
          durationMs: 0,
        });
      }
    }

    return new DefaultPreparedHookSession({
      sessionId: params.sessionId,
      workItemId: params.workItemId,
      workspaceDir: params.workspaceDir,
      mcpServers: params.worker.mcpServers,
      records,
      pendingDeferred,
      initialFailures,
      config: this.config,
    });
  }
}

/**
 * Creates a fail-closed HookEngine instance.
 */
export function createHookEngine(options?: HookEngineOptions): HookEngine {
  return new DefaultHookEngine(options);
}
