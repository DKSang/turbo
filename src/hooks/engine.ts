import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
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
import { evaluateComputerUseGuard } from "./computer-use.js";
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
import { stageAgyWorkspaceHooks, writeClaudeHookSettings } from "./shims.js";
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

function sanitizeSessionFileToken(sessionId: string): string {
  const sanitized = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_");
  return sanitized.length > 0 ? sanitized : "session";
}

function isCursorHooksSource(source: CompiledHookSource): boolean {
  const normalized = source.path.replaceAll("\\", "/").toLowerCase();
  return normalized.includes(".cursor/hooks") || normalized.endsWith(".cursor/hooks.json");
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
  private readonly computerUseAllowed: boolean;
  private readonly runnerName?: string;
  private readonly semaphore: ConcurrencySemaphore;
  private readonly denials: HookVerdict[] = [];
  private readonly failures: HookVerdict[];
  private readonly refreshCallbacks: Array<() => void> = [];
  private readonly shimHandles: Array<{ dispose(): Promise<void> }> = [];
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
    readonly computerUseAllowed?: boolean;
    readonly runnerName?: string;
  }) {
    this.sessionId = params.sessionId;
    this.workItemId = params.workItemId;
    this.workspaceDir = params.workspaceDir;
    this.mcpServers = params.mcpServers;
    this.records = params.records;
    this.pendingDeferred = params.pendingDeferred;
    this.failures = [...params.initialFailures];
    this.config = params.config;
    this.computerUseAllowed = params.computerUseAllowed ?? true;
    this.runnerName = params.runnerName;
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

  isComputerUseAllowed(): boolean {
    return this.computerUseAllowed;
  }

  attachShimHandle(handle: { dispose(): Promise<void> }): void {
    this.shimHandles.push(handle);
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

    const computerUseDenial = evaluateComputerUseGuard(
      event,
      this.computerUseAllowed,
      this.runnerName,
      startedAt,
    );
    if (computerUseDenial) {
      this.denials.push(computerUseDenial);
      return computerUseDenial;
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
    const handles = this.shimHandles.splice(0, this.shimHandles.length);
    for (let i = handles.length - 1; i >= 0; i -= 1) {
      await handles[i]!.dispose();
    }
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

    const runner =
      params.worker.runner !== undefined
        ? params.factory.runners[params.worker.runner]
        : undefined;
    const computerUseAllowed = runner?.capabilities.computerUse !== false;

    const session = new DefaultPreparedHookSession({
      sessionId: params.sessionId,
      workItemId: params.workItemId,
      workspaceDir: params.workspaceDir,
      mcpServers: params.worker.mcpServers,
      records,
      pendingDeferred,
      initialFailures,
      config: this.config,
      computerUseAllowed,
      runnerName: runner?.name ?? params.worker.runner,
    });

    if (
      params.workspaceDir.trim().length > 0 &&
      existsSync(params.workspaceDir) &&
      statSync(params.workspaceDir).isDirectory()
    ) {
      const resolvedWorkspaceDir = resolve(params.workspaceDir);
      const safeSessionId = sanitizeSessionFileToken(params.sessionId);
      const factoryHooksDir = join(resolvedWorkspaceDir, ".factory-hooks");

      try {
        const claudeHandle = await writeClaudeHookSettings({
          session,
          workspaceDir: resolvedWorkspaceDir,
          stateDir: factoryHooksDir,
          settingsPath: join(
            factoryHooksDir,
            `claude-settings-${safeSessionId}.json`,
          ),
          shimScriptPath: join(
            factoryHooksDir,
            `claude-hook-shim-${safeSessionId}.mjs`,
          ),
          shimConfigPath: join(
            factoryHooksDir,
            `claude-hook-config-${safeSessionId}.json`,
          ),
          computerUseAllowed,
        });
        session.attachShimHandle(claudeHandle);

        const shouldStageAgy =
          params.worker.harness?.type === "agy" ||
          orderedSources.some(isCursorHooksSource) ||
          existsSync(join(resolvedWorkspaceDir, ".cursor", "hooks"));

        if (shouldStageAgy) {
          const agyHandle = await stageAgyWorkspaceHooks({
            session,
            workspaceDir: resolvedWorkspaceDir,
            stateDir: factoryHooksDir,
            shimScriptPath: join(
              factoryHooksDir,
              `agy-hook-shim-${safeSessionId}.mjs`,
            ),
            shimConfigPath: join(
              factoryHooksDir,
              `agy-hook-config-${safeSessionId}.json`,
            ),
            computerUseAllowed,
          });
          session.attachShimHandle(agyHandle);
        }
      } catch (error) {
        await session.dispose();
        throw error;
      }
    }

    return session;
  }
}

/**
 * Creates a fail-closed HookEngine instance.
 */
export function createHookEngine(options?: HookEngineOptions): HookEngine {
  return new DefaultHookEngine(options);
}
