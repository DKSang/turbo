import { basename } from "node:path";
import type {
  CompiledFactory,
  CompiledRunner,
  ExecOptions,
  ExecResult,
  RepoAttachment,
  RunnerLease,
  RunnerManager,
} from "../contracts/index.js";
import { runProcess } from "./process.js";
import {
  cleanupStaleRunnerStates,
  prepareRunnerWorkspace,
} from "./worktrees.js";

export interface SpawnCommandRequest {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

export type DockerCommandSpawner = (
  request: SpawnCommandRequest,
) => Promise<ExecResult>;

export interface DockerRunnerOptions {
  readonly dockerBinary?: string;
  readonly gitBinary?: string;
  readonly spawner?: DockerCommandSpawner;
  readonly defaultMaxAgeMs?: number;
  readonly stateRoots?: readonly string[];
}

const DEFAULT_STALE_MAX_AGE_MS = 3_600_000;

function defaultDockerSpawner(request: SpawnCommandRequest): Promise<ExecResult> {
  return runProcess(request.command, request.args, {
    cwd: request.cwd,
    env: request.env,
    timeoutMs: request.timeoutMs,
    shell: false,
  });
}

function mapHostCwdToContainer(
  requestedCwd: string | undefined,
  workDir: string,
  defaultContainerCwd: string,
): string {
  if (requestedCwd === undefined || requestedCwd.trim().length === 0) {
    return defaultContainerCwd;
  }
  if (requestedCwd.startsWith("/")) {
    return requestedCwd;
  }
  const normalizedWorkDir = workDir.replace(/\\/g, "/").replace(/\/+$/, "");
  const normalizedCwd = requestedCwd.replace(/\\/g, "/").replace(/\/+$/, "");
  if (normalizedCwd === normalizedWorkDir) {
    return "/workspace";
  }
  if (normalizedCwd.startsWith(`${normalizedWorkDir}/`)) {
    const rel = normalizedCwd.slice(normalizedWorkDir.length + 1);
    return `/workspace/${rel}`;
  }
  return defaultContainerCwd;
}

/**
 * Containerized sandbox runner executing commands inside a detached Docker container
 * with explicit resource limits, optional network isolation, and scoped `-e` secrets.
 */
export class DockerRunner implements RunnerManager {
  private readonly dockerBinary: string;
  private readonly gitBinary: string;
  private readonly spawner: DockerCommandSpawner;
  private readonly defaultMaxAgeMs: number;
  private readonly knownStateRoots = new Set<string>();

  constructor(options: DockerRunnerOptions = {}) {
    this.dockerBinary = options.dockerBinary ?? "docker";
    this.gitBinary = options.gitBinary ?? "git";
    this.spawner = options.spawner ?? defaultDockerSpawner;
    this.defaultMaxAgeMs = options.defaultMaxAgeMs ?? DEFAULT_STALE_MAX_AGE_MS;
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
    if (params.runner.kind !== "docker") {
      throw new Error(
        `DockerRunner cannot acquire runner "${params.runner.name}" of kind "${params.runner.kind}".`,
      );
    }

    const dockerImage = params.runner.dockerImage?.trim();
    if (dockerImage === undefined || dockerImage.length === 0) {
      throw new Error(
        `Docker runner "${params.runner.name}" requires a non-empty dockerImage.`,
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

    const primaryRepo = workspace.repos[0];
    const defaultContainerCwd =
      primaryRepo !== undefined
        ? `/workspace/${basename(primaryRepo.checkoutPath)}`
        : "/workspace";

    const runArgs: string[] = ["run", "-d", "--rm"];

    if (params.runner.instanceShape !== undefined) {
      runArgs.push(
        "--cpus",
        String(params.runner.instanceShape.vcpus),
        "--memory",
        `${params.runner.instanceShape.memoryGb}g`,
      );
    }

    if (params.factory.networkPolicy?.denyAllEgress === true) {
      runArgs.push("--network", "none");
    }

    if (params.secrets !== undefined) {
      for (const [key, value] of Object.entries(params.secrets)) {
        runArgs.push("-e", `${key}=${value}`);
      }
    }

    runArgs.push("-v", `${workspace.workDir}:/workspace`);
    runArgs.push("-w", defaultContainerCwd);
    runArgs.push(dockerImage, "sleep", "infinity");

    let containerId = "";
    try {
      const startResult = await this.spawner({
        command: this.dockerBinary,
        args: runArgs,
        cwd: workspace.workDir,
      });

      if (startResult.exitCode !== 0) {
        const detail = startResult.stderr.trim() || startResult.stdout.trim();
        throw new Error(
          `Failed to start Docker container for runner "${params.runner.name}" (exit ${startResult.exitCode}): ${detail}`,
        );
      }

      containerId = startResult.stdout.trim();
      if (containerId.length === 0) {
        throw new Error(
          `Docker run for runner "${params.runner.name}" did not return a container ID.`,
        );
      }
    } catch (err) {
      await workspace.disposeWorktrees();
      throw err;
    }

    let disposed = false;
    const spawner = this.spawner;
    const dockerBinary = this.dockerBinary;

    const lease: RunnerLease = {
      leaseId: workspace.leaseId,
      runner: params.runner,
      workDir: workspace.workDir,
      repos: workspace.repos,
      async exec(command: string, options?: ExecOptions): Promise<ExecResult> {
        const containerCwd = mapHostCwdToContainer(
          options?.cwd,
          workspace.workDir,
          defaultContainerCwd,
        );
        const execArgs: string[] = ["exec", "-w", containerCwd];
        if (options?.env !== undefined) {
          for (const [key, value] of Object.entries(options.env)) {
            execArgs.push("-e", `${key}=${value}`);
          }
        }
        execArgs.push(containerId, "sh", "-c", command);
        return spawner({
          command: dockerBinary,
          args: execArgs,
          cwd: workspace.workDir,
          timeoutMs: options?.timeoutMs,
        });
      },
      async dispose(): Promise<void> {
        if (disposed) {
          return;
        }
        disposed = true;
        try {
          await spawner({
            command: dockerBinary,
            args: ["rm", "-f", containerId],
            cwd: workspace.workDir,
          });
        } finally {
          await workspace.disposeWorktrees();
        }
      },
    };

    try {
      for (const setupCommand of params.runner.setupCommands) {
        const result = await lease.exec(setupCommand, {
          cwd: defaultContainerCwd,
        });
        if (result.timedOut) {
          throw new Error(
            `Docker setup command timed out in runner "${params.runner.name}": ${setupCommand}`,
          );
        }
        if (result.exitCode !== 0) {
          const detail = result.stderr.trim() || result.stdout.trim();
          throw new Error(
            `Docker setup command failed with exit code ${result.exitCode} in runner "${params.runner.name}": ${setupCommand}${detail.length > 0 ? ` (${detail})` : ""}`,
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
