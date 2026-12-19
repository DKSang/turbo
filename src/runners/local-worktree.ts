import type {
  CompiledFactory,
  CompiledRunner,
  ExecOptions,
  ExecResult,
  RepoAttachment,
  RunnerLease,
  RunnerManager,
} from "../contracts/index.js";
import { buildScopedSecretEnv, mergeCommandEnv } from "./env.js";
import { execShellCommand } from "./process.js";
import {
  cleanupStaleRunnerStates,
  prepareRunnerWorkspace,
} from "./worktrees.js";

export interface LocalWorktreeRunnerOptions {
  readonly gitBinary?: string;
  readonly defaultMaxAgeMs?: number;
  readonly stateRoots?: readonly string[];
  readonly baseEnv?: NodeJS.ProcessEnv;
}

const DEFAULT_STALE_MAX_AGE_MS = 3_600_000;

/**
 * Sandbox runner executing commands in isolated per-lease local git worktrees
 * with secret scrubbing and serialized git worktree mutations.
 */
export class LocalWorktreeRunner implements RunnerManager {
  private readonly gitBinary: string;
  private readonly defaultMaxAgeMs: number;
  private readonly knownStateRoots = new Set<string>();
  private readonly baseEnv: NodeJS.ProcessEnv;

  constructor(options: LocalWorktreeRunnerOptions = {}) {
    this.gitBinary = options.gitBinary ?? "git";
    this.defaultMaxAgeMs = options.defaultMaxAgeMs ?? DEFAULT_STALE_MAX_AGE_MS;
    this.baseEnv = options.baseEnv ?? process.env;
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
    });

    const scopedEnv = buildScopedSecretEnv(params.secrets, this.baseEnv);
    const primaryCwd = workspace.repos[0]?.checkoutPath ?? workspace.workDir;

    const lease: RunnerLease = {
      leaseId: workspace.leaseId,
      runner: params.runner,
      workDir: workspace.workDir,
      repos: workspace.repos,
      async exec(command: string, options?: ExecOptions): Promise<ExecResult> {
        const execCwd = options?.cwd ?? primaryCwd;
        const execEnv = mergeCommandEnv(scopedEnv, options?.env);
        return execShellCommand(command, {
          cwd: execCwd,
          env: execEnv,
          timeoutMs: options?.timeoutMs,
        });
      },
      async dispose(): Promise<void> {
        await workspace.disposeWorktrees();
      },
    };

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
