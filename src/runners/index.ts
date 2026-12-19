import { randomUUID } from "node:crypto";
import type {
  CompiledFactory,
  CompiledRunner,
  NetworkPolicy,
  RepoAttachment,
  RunnerLease,
  RunnerManager,
} from "../contracts/index.js";
import {
  DockerRunner,
  type DockerCommandSpawner,
  type DockerRunnerOptions,
  type DockerStreamSpawnRequest,
  type DockerStreamSpawner,
  type SpawnCommandRequest,
} from "./docker.js";
import {
  buildGovernanceEnv,
  buildScopedSecretEnv,
  formatDockerEnvFile,
  mergeCommandEnv,
} from "./env.js";
import {
  LocalWorktreeRunner,
  type LocalWorktreeRunnerOptions,
} from "./local-worktree.js";
import { rebindWarmLease } from "./warm-state.js";
import {
  rebindWorkspaceBranches,
  resolveRemoteGitUrl,
  sanitizePathSegment,
  type RemoteUrlResolver,
} from "./worktrees.js";

export interface RunnerManagerOptions {
  readonly local?: LocalWorktreeRunnerOptions;
  readonly docker?: DockerRunnerOptions;
  readonly dockerSpawner?: DockerCommandSpawner;
  readonly dockerStreamSpawner?: DockerStreamSpawner;
  readonly dockerBinary?: string;
  readonly gitBinary?: string;
  readonly defaultMaxAgeMs?: number;
  readonly stateRoots?: readonly string[];
  readonly remoteUrlResolver?: RemoteUrlResolver;
  readonly remoteUrlMap?: Readonly<Record<string, string>>;
  readonly baseEnv?: NodeJS.ProcessEnv;
}

interface WarmPoolEntry {
  readonly lease: RunnerLease;
  readonly createdAtMs: number;
  readonly repoSignature: string;
  readonly denyAllEgress: boolean;
}

function computeRepoSignature(repos: readonly RepoAttachment[]): string {
  return repos
    .filter((repo) => repo.deferred !== true)
    .map(
      (repo) =>
        `${repo.codeForge}:${repo.owner}/${repo.project ?? ""}/${repo.name}:${repo.localPath ?? ""}`,
    )
    .sort()
    .join("|");
}

function makePoolKey(factoryName: string, runnerName: string): string {
  return `${factoryName}\0${runnerName}`;
}

/**
 * Default RunnerManager routing `local-worktree` and `docker` runners with pre-warmed lease pooling.
 */
export class DefaultRunnerManager implements RunnerManager {
  private readonly localRunner: LocalWorktreeRunner;
  private readonly dockerRunner: DockerRunner;
  private readonly gitBinary: string;
  private readonly dockerCustomNetworkConfigured: boolean;
  private readonly warmPool = new Map<string, WarmPoolEntry[]>();

  constructor(options: RunnerManagerOptions = {}) {
    this.gitBinary = options.gitBinary ?? "git";
    this.localRunner = new LocalWorktreeRunner({
      gitBinary: options.gitBinary,
      defaultMaxAgeMs: options.defaultMaxAgeMs,
      stateRoots: options.stateRoots,
      remoteUrlResolver: options.remoteUrlResolver,
      remoteUrlMap: options.remoteUrlMap,
      baseEnv: options.baseEnv,
      ...options.local,
    });
    this.dockerRunner = new DockerRunner({
      dockerBinary: options.dockerBinary,
      gitBinary: options.gitBinary,
      spawner: options.dockerSpawner,
      streamSpawner: options.dockerStreamSpawner,
      defaultMaxAgeMs: options.defaultMaxAgeMs,
      stateRoots: options.stateRoots,
      remoteUrlResolver: options.remoteUrlResolver,
      remoteUrlMap: options.remoteUrlMap,
      baseEnv: options.baseEnv,
      ...options.docker,
    });
    this.dockerCustomNetworkConfigured =
      options.docker?.customNetworkName !== undefined ||
      options.docker?.enforceHostNetworkPolicy === true;
  }

  private async acquireDirect(params: {
    readonly factory: CompiledFactory;
    readonly runner: CompiledRunner;
    readonly workItemId: string;
    readonly requiredRepos: readonly RepoAttachment[];
    readonly secrets?: Readonly<Record<string, string>>;
    readonly branchName?: string;
    readonly baseRefs?: Readonly<Record<string, string>>;
    readonly networkPolicy?: NetworkPolicy;
  }): Promise<RunnerLease> {
    if (params.runner.kind === "local-worktree") {
      return this.localRunner.acquire(params);
    }
    if (params.runner.kind === "docker") {
      return this.dockerRunner.acquire(params);
    }
    throw new Error(`Unsupported runner kind: ${String(params.runner.kind)}`);
  }

  async prewarm(params: {
    readonly factory: CompiledFactory;
    readonly runner: CompiledRunner;
    readonly count?: number;
  }): Promise<number> {
    const targetCount = params.count ?? 1;
    if (!Number.isInteger(targetCount) || targetCount < 0) {
      throw new Error(
        `Invalid prewarm count "${String(params.count)}" for runner "${params.runner.name}".`,
      );
    }
    if (targetCount === 0) {
      return 0;
    }

    const activeRepos = params.factory.repositories.filter(
      (repo) => repo.deferred !== true,
    );
    const repoSignature = computeRepoSignature(activeRepos);
    const denyAllEgress = params.factory.networkPolicy?.denyAllEgress === true;
    const poolKey = makePoolKey(params.factory.name, params.runner.name);
    const created: WarmPoolEntry[] = [];

    try {
      for (let idx = 0; idx < targetCount; idx += 1) {
        const workItemId = `prewarm-${sanitizePathSegment(params.runner.name)}-${randomUUID().slice(0, 8)}`;
        const lease = await this.acquireDirect({
          factory: params.factory,
          runner: params.runner,
          workItemId,
          requiredRepos: activeRepos,
        });
        created.push({
          lease,
          createdAtMs: Date.now(),
          repoSignature,
          denyAllEgress,
        });
      }
    } catch (err) {
      await Promise.all(
        created.map((entry) => entry.lease.dispose().catch(() => undefined)),
      );
      throw err;
    }

    const bucket = this.warmPool.get(poolKey) ?? [];
    bucket.push(...created);
    this.warmPool.set(poolKey, bucket);
    return created.length;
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
    const poolKey = makePoolKey(params.factory.name, params.runner.name);
    const bucket = this.warmPool.get(poolKey);
    if (bucket !== undefined && bucket.length > 0) {
      const requestedSignature = computeRepoSignature(params.requiredRepos);
      const effectivePolicy =
        params.networkPolicy ?? params.factory.networkPolicy;
      const requestedDenyAll = effectivePolicy?.denyAllEgress === true;
      const canUseDockerPolicy =
        params.runner.kind !== "docker" ||
        requestedDenyAll ||
        (effectivePolicy?.deniedHosts.length ?? 0) === 0 ||
        this.dockerCustomNetworkConfigured;
      const hasRegistryCred =
        params.runner.kind === "docker" &&
        params.runner.registryCredentialSecretName !== undefined &&
        params.runner.registryCredentialSecretName.trim().length > 0;

      if (canUseDockerPolicy && !hasRegistryCred) {
        const matchIdx = bucket.findIndex(
          (entry) =>
            entry.repoSignature === requestedSignature &&
            (params.runner.kind !== "docker" ||
              entry.denyAllEgress === requestedDenyAll),
        );
        if (matchIdx >= 0) {
          const [matched] = bucket.splice(matchIdx, 1);
          if (bucket.length === 0) {
            this.warmPool.delete(poolKey);
          }
          if (matched !== undefined) {
            const targetBranch =
              params.branchName ?? `factory/${params.workItemId}`;
            try {
              const updatedRepos = await rebindWorkspaceBranches({
                factory: params.factory,
                repos: matched.lease.repos,
                branchName: targetBranch,
                baseRefs: params.baseRefs,
                gitBinary: this.gitBinary,
              });
              rebindWarmLease(matched.lease, {
                factory: params.factory,
                repos: updatedRepos,
                secrets: params.secrets,
                networkPolicy: params.networkPolicy,
              });
              return matched.lease;
            } catch (err) {
              await matched.lease.dispose().catch(() => undefined);
              throw err;
            }
          }
        }
      }
    }

    return this.acquireDirect(params);
  }

  async cleanupStale(maxAgeMs?: number): Promise<number> {
    const now = Date.now();
    const warmToDispose: RunnerLease[] = [];

    for (const [poolKey, bucket] of [...this.warmPool.entries()]) {
      const remaining: WarmPoolEntry[] = [];
      for (const entry of bucket) {
        const shouldDispose =
          maxAgeMs === undefined || now - entry.createdAtMs >= maxAgeMs;
        if (shouldDispose) {
          warmToDispose.push(entry.lease);
        } else {
          remaining.push(entry);
        }
      }
      if (remaining.length === 0) {
        this.warmPool.delete(poolKey);
      } else {
        this.warmPool.set(poolKey, remaining);
      }
    }

    let warmCleaned = 0;
    for (const lease of warmToDispose) {
      await lease.dispose().catch(() => undefined);
      warmCleaned += 1;
    }

    const localCleaned = await this.localRunner.cleanupStale(maxAgeMs);
    const dockerCleaned = await this.dockerRunner.cleanupStale(maxAgeMs);
    return warmCleaned + localCleaned + dockerCleaned;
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
  buildGovernanceEnv,
  buildScopedSecretEnv,
  DockerRunner,
  formatDockerEnvFile,
  LocalWorktreeRunner,
  mergeCommandEnv,
  resolveRemoteGitUrl,
  type DockerCommandSpawner,
  type DockerRunnerOptions,
  type DockerStreamSpawnRequest,
  type DockerStreamSpawner,
  type LocalWorktreeRunnerOptions,
  type RemoteUrlResolver,
  type SpawnCommandRequest,
};
