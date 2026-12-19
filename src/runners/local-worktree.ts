import type {
  CompiledFactory,
  CompiledRunner,
  ExecOptions,
  ExecResult,
  NetworkPolicy,
  RepoAttachment,
  ResolvedRepoCheckout,
  RunnerLease,
  RunnerManager,
  SpawnStreamHandle,
  SpawnStreamRequest,
} from "../contracts/index.js";
import {
  buildGovernanceEnv,
  buildScopedSecretEnv,
  mergeCommandEnv,
} from "./env.js";
import { execShellCommand, spawnStreamProcess } from "./process.js";
import { registerWarmLeaseRebinder } from "./warm-state.js";
import {
  cleanupStaleRunnerStates,
  prepareRunnerWorkspace,
  type RemoteUrlResolver,
} from "./worktrees.js";

export interface LocalWorktreeRunnerOptions {
  readonly gitBinary?: string;
  readonly defaultMaxAgeMs?: number;
  readonly stateRoots?: readonly string[];
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly remoteUrlResolver?: RemoteUrlResolver;
  readonly remoteUrlMap?: Readonly<Record<string, string>>;
}

const DEFAULT_STALE_MAX_AGE_MS = 3_600_000;

function buildLocalNetworkEnv(
  policy: NetworkPolicy | undefined,
): Record<string, string> {
  const env: Record<string, string> = {};
  if (policy === undefined) {
    return env;
  }
  if (policy.allowedHosts.length > 0) {
    env["TURBO_NETWORK_ALLOWED_HOSTS"] = policy.allowedHosts.join(",");
  }
  if (policy.deniedHosts.length > 0) {
    env["TURBO_NETWORK_DENIED_HOSTS"] = policy.deniedHosts.join(",");
  }
  return env;
}

/**
 * Sandbox runner executing commands in isolated per-lease local git worktrees
 * with secret scrubbing and serialized git worktree mutations.
 */
export class LocalWorktreeRunner implements RunnerManager {
  private readonly gitBinary: string;
  private readonly defaultMaxAgeMs: number;
  private readonly knownStateRoots = new Set<string>();
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly remoteUrlResolver?: RemoteUrlResolver;
  private readonly remoteUrlMap?: Readonly<Record<string, string>>;

  constructor(options: LocalWorktreeRunnerOptions = {}) {
    this.gitBinary = options.gitBinary ?? "git";
    this.defaultMaxAgeMs = options.defaultMaxAgeMs ?? DEFAULT_STALE_MAX_AGE_MS;
    this.baseEnv = options.baseEnv ?? process.env;
    if (options.remoteUrlResolver !== undefined) {
      this.remoteUrlResolver = options.remoteUrlResolver;
    }
    if (options.remoteUrlMap !== undefined) {
      this.remoteUrlMap = options.remoteUrlMap;
    }
    if (options.stateRoots !== undefined) {
      for (const root of options.stateRoots) {
        this.knownStateRoots.add(root);
      }
    }
  }

  async acquire(params: {
    readonly factory: CompiledFactory;
    readonly runner: CompiledRunner;
    readonly workItemId: string;
    readonly requiredRepos: readonly RepoAttachment[];
    readonly secrets?: Readonly<Record<string, string>>;
    readonly branchName?: string;
    readonly baseRefs?: Readonly<Record<string, string>>;
    readonly networkPolicy?: NetworkPolicy;
  }): Promise<RunnerLease> {
    if (params.runner.kind !== "local-worktree") {
      throw new Error(
        `LocalWorktreeRunner cannot acquire runner "${params.runner.name}" of kind "${params.runner.kind}".`,
      );
    }

    this.knownStateRoots.add(params.factory.rootDir);

    const workspace = await prepareRunnerWorkspace({
      factory: params.factory,
      workItemId: params.workItemId,
      requiredRepos: params.requiredRepos,
      branchName: params.branchName,
      baseRefs: params.baseRefs,
      gitBinary: this.gitBinary,
      remoteOptions: {
        remoteUrlResolver: this.remoteUrlResolver,
        remoteUrlMap: this.remoteUrlMap,
        secrets: params.secrets,
        baseEnv: this.baseEnv,
      },
    });

    const computeScopedEnv = (
      factory: CompiledFactory,
      secrets: Readonly<Record<string, string>> | undefined,
      networkPolicy: NetworkPolicy | undefined,
    ): Record<string, string> => {
      const effectivePolicy = networkPolicy ?? factory.networkPolicy;
      const governanceEnv = buildGovernanceEnv({
        factory,
        runner: params.runner,
        networkEnv: buildLocalNetworkEnv(effectivePolicy),
      });
      return mergeCommandEnv(
        buildScopedSecretEnv(secrets, this.baseEnv),
        governanceEnv,
      );
    };

    let scopedEnv = computeScopedEnv(
      params.factory,
      params.secrets,
      params.networkPolicy,
    );
    const mutableRepos: ResolvedRepoCheckout[] = [...workspace.repos];
    let primaryCwd = mutableRepos[0]?.checkoutPath ?? workspace.workDir;
    let disposed = false;

    const lease: RunnerLease = {
      leaseId: workspace.leaseId,
      runner: params.runner,
      workDir: workspace.workDir,
      repos: mutableRepos,
      async exec(command: string, options?: ExecOptions): Promise<ExecResult> {
        if (disposed) {
          throw new Error(
            `Cannot execute command on disposed runner lease "${workspace.leaseId}".`,
          );
        }
        const execCwd = options?.cwd ?? primaryCwd;
        const execEnv = mergeCommandEnv(scopedEnv, options?.env);
        return execShellCommand(command, {
          cwd: execCwd,
          env: execEnv,
          timeoutMs: options?.timeoutMs,
        });
      },
      async spawnStream(req: SpawnStreamRequest): Promise<SpawnStreamHandle> {
        if (disposed) {
          throw new Error(
            `Cannot spawn stream on disposed runner lease "${workspace.leaseId}".`,
          );
        }
        const spawnCwd = req.cwd ?? primaryCwd;
        const spawnEnv = mergeCommandEnv(scopedEnv, req.env);
        return spawnStreamProcess(req, {
          cwd: spawnCwd,
          env: spawnEnv,
        });
      },
      async dispose(): Promise<void> {
        if (disposed) {
          return;
        }
        disposed = true;
        await workspace.disposeWorktrees();
      },
    };

    registerWarmLeaseRebinder(lease, (rebindInput) => {
      mutableRepos.splice(0, mutableRepos.length, ...rebindInput.repos);
      primaryCwd = mutableRepos[0]?.checkoutPath ?? workspace.workDir;
      scopedEnv = computeScopedEnv(
        rebindInput.factory,
        rebindInput.secrets,
        rebindInput.networkPolicy,
      );
    });

    try {
      for (const setupCommand of params.runner.setupCommands) {
        const result = await lease.exec(setupCommand, { cwd: primaryCwd });
        if (result.timedOut) {
          throw new Error(
            `Setup command timed out in runner "${params.runner.name}": ${setupCommand}`,
          );
        }
        if (result.exitCode !== 0) {
          const detail = result.stderr.trim() || result.stdout.trim();
          throw new Error(
            `Setup command failed with exit code ${result.exitCode} in runner "${params.runner.name}": ${setupCommand}${detail.length > 0 ? ` (${detail})` : ""}`,
          );
        }
      }
    } catch (err) {
      await lease.dispose();
      throw err;
    }

    return lease;
  }

  async cleanupStale(maxAgeMs?: number): Promise<number> {
    return cleanupStaleRunnerStates({
      stateRoots: this.knownStateRoots,
      maxAgeMs: maxAgeMs ?? this.defaultMaxAgeMs,
      gitBinary: this.gitBinary,
    });
  }
}
