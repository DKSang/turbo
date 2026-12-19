import type {
  CompiledFactory,
  CompiledRunner,
  RepoAttachment,
  RunnerLease,
  RunnerManager,
} from "../contracts/index.js";
import { buildScopedSecretEnv } from "./env.js";
import {
  DockerRunner,
  type DockerCommandSpawner,
  type DockerRunnerOptions,
  type SpawnCommandRequest,
} from "./docker.js";
import {
  LocalWorktreeRunner,
  type LocalWorktreeRunnerOptions,
} from "./local-worktree.js";

export interface RunnerManagerOptions {
  readonly local?: LocalWorktreeRunnerOptions;
  readonly docker?: DockerRunnerOptions;
  readonly dockerSpawner?: DockerCommandSpawner;
  readonly dockerBinary?: string;
  readonly gitBinary?: string;
  readonly defaultMaxAgeMs?: number;
  readonly stateRoots?: readonly string[];
}

/**
 * Default RunnerManager routing `local-worktree` and `docker` runners.
 */
export class DefaultRunnerManager implements RunnerManager {
  private readonly localRunner: LocalWorktreeRunner;
  private readonly dockerRunner: DockerRunner;

  constructor(options: RunnerManagerOptions = {}) {
    this.localRunner = new LocalWorktreeRunner({
      gitBinary: options.gitBinary,
      defaultMaxAgeMs: options.defaultMaxAgeMs,
      stateRoots: options.stateRoots,
      ...options.local,
    });
    this.dockerRunner = new DockerRunner({
      dockerBinary: options.dockerBinary,
      gitBinary: options.gitBinary,
      spawner: options.dockerSpawner,
      defaultMaxAgeMs: options.defaultMaxAgeMs,
      stateRoots: options.stateRoots,
      ...options.docker,
    });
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
    if (params.runner.kind === "local-worktree") {
      return this.localRunner.acquire(params);
    }
    if (params.runner.kind === "docker") {
      return this.dockerRunner.acquire(params);
    }
    throw new Error(`Unsupported runner kind: ${String(params.runner.kind)}`);
  }

  async cleanupStale(maxAgeMs?: number): Promise<number> {
    const localCleaned = await this.localRunner.cleanupStale(maxAgeMs);
    const dockerCleaned = await this.dockerRunner.cleanupStale(maxAgeMs);
    return localCleaned + dockerCleaned;
  }
}

/**
 * Creates a DefaultRunnerManager configured with optional local/docker runner options.
 */
export function createRunnerManager(
  options: RunnerManagerOptions = {},
): RunnerManager {
  return new DefaultRunnerManager(options);
}

export {
  buildScopedSecretEnv,
  DockerRunner,
  LocalWorktreeRunner,
  type DockerCommandSpawner,
  type DockerRunnerOptions,
  type LocalWorktreeRunnerOptions,
  type SpawnCommandRequest,
};
