import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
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
  formatDockerEnvFile,
  mergeCommandEnv,
} from "./env.js";
import { runProcess, spawnStreamProcess } from "./process.js";
import { registerWarmLeaseRebinder } from "./warm-state.js";
import {
  cleanupStaleRunnerStates,
  prepareRunnerWorkspace,
  type RemoteUrlResolver,
} from "./worktrees.js";

export interface SpawnCommandRequest {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly stdinPayload?: string;
  readonly timeoutMs?: number;
}

export type DockerCommandSpawner = (
  request: SpawnCommandRequest,
) => Promise<ExecResult>;

export interface DockerStreamSpawnRequest {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly stdinPayload?: string;
  readonly onExitCleanup?: () => Promise<void> | void;
}

export type DockerStreamSpawner = (
  request: DockerStreamSpawnRequest,
) => Promise<SpawnStreamHandle>;

export interface DockerRunnerOptions {
  readonly dockerBinary?: string;
  readonly gitBinary?: string;
  readonly spawner?: DockerCommandSpawner;
  readonly streamSpawner?: DockerStreamSpawner;
  readonly defaultMaxAgeMs?: number;
  readonly stateRoots?: readonly string[];
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly remoteUrlResolver?: RemoteUrlResolver;
  readonly remoteUrlMap?: Readonly<Record<string, string>>;
  readonly customNetworkName?: string;
  readonly enforceHostNetworkPolicy?: boolean;
}

const DEFAULT_STALE_MAX_AGE_MS = 3_600_000;

function defaultDockerSpawner(request: SpawnCommandRequest): Promise<ExecResult> {
  return runProcess(request.command, request.args, {
    cwd: request.cwd,
    env: request.env,
    stdinPayload: request.stdinPayload,
    timeoutMs: request.timeoutMs,
    shell: false,
  });
}

function defaultDockerStreamSpawner(
  request: DockerStreamSpawnRequest,
): Promise<SpawnStreamHandle> {
  return spawnStreamProcess(
    {
      command: request.command,
      args: request.args,
      cwd: request.cwd,
      stdinPayload: request.stdinPayload,
    },
    {
      onExitCleanup: request.onExitCleanup,
    },
  );
}

function mapHostCwdToContainer(
  requestedCwd: string | undefined,
  workDir: string,
  defaultContainerCwd: string,
): string {
  if (requestedCwd === undefined || requestedCwd.trim().length === 0) {
    return defaultContainerCwd;
  }
  const normalizedWorkDir = workDir.replace(/\\/g, "/").replace(/\/+$/, "");
  const normalizedCwd = requestedCwd.replace(/\\/g, "/").replace(/\/+$/, "");
  const compareWorkDir =
    process.platform === "win32" ? normalizedWorkDir.toLowerCase() : normalizedWorkDir;
  const compareCwd =
    process.platform === "win32" ? normalizedCwd.toLowerCase() : normalizedCwd;
  if (compareCwd === compareWorkDir) {
    return "/workspace";
  }
  if (compareCwd.startsWith(`${compareWorkDir}/`)) {
    const rel = normalizedCwd.slice(normalizedWorkDir.length + 1);
    return `/workspace/${rel}`;
  }
  if (requestedCwd.startsWith("/")) {
    return requestedCwd;
  }
  return defaultContainerCwd;
}

function extractRegistryServer(dockerImage: string): string | undefined {
  const firstSlash = dockerImage.indexOf("/");
  if (firstSlash <= 0) {
    return undefined;
  }
  const candidate = dockerImage.slice(0, firstSlash);
  if (candidate.includes(".") || candidate.includes(":") || candidate === "localhost") {
    return candidate;
  }
  return undefined;
}

function parseRegistryCredentials(
  rawSecret: string,
  dockerImage: string,
): {
  readonly username: string;
  readonly password: string;
  readonly server?: string;
} {
  const trimmed = rawSecret.trim();
  const imageServer = extractRegistryServer(dockerImage);

  if (trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      throw new Error("Registry credential secret JSON is malformed.");
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("Registry credential secret JSON must be an object.");
    }
    const record = parsed as Record<string, unknown>;
    const rawPassword =
      typeof record["password"] === "string"
        ? record["password"]
        : typeof record["token"] === "string"
          ? record["token"]
          : "";
    if (rawPassword.length === 0) {
      throw new Error("Registry credential secret JSON must contain password or token.");
    }
    const rawUsername =
      typeof record["username"] === "string" && record["username"].trim().length > 0
        ? record["username"].trim()
        : "token";
    const explicitServer =
      typeof record["server"] === "string" && record["server"].trim().length > 0
        ? record["server"].trim()
        : imageServer;
    return {
      username: rawUsername,
      password: rawPassword,
      ...(explicitServer !== undefined ? { server: explicitServer } : {}),
    };
  }

  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0) {
    const username = trimmed.slice(0, colonIdx).trim();
    const password = trimmed.slice(colonIdx + 1);
    if (username.length > 0 && password.length > 0) {
      return {
        username,
        password,
        ...(imageServer !== undefined ? { server: imageServer } : {}),
      };
    }
  }

  return {
    username: "token",
    password: trimmed,
    ...(imageServer !== undefined ? { server: imageServer } : {}),
  };
}

async function writeTempEnvFile(
  prefix: string,
  env: Readonly<Record<string, string>>,
): Promise<string> {
  const content = formatDockerEnvFile(env);
  const envFilePath = join(tmpdir(), `${prefix}-${randomUUID()}.env`);
  await writeFile(envFilePath, content, { encoding: "utf8", mode: 0o600 });
  return envFilePath;
}

/**
 * Containerized sandbox runner executing commands inside a detached Docker container
 * with explicit resource limits, network isolation, and mode-0600 --env-file secrets.
 */
export class DockerRunner implements RunnerManager {
  private readonly dockerBinary: string;
  private readonly gitBinary: string;
  private readonly spawner: DockerCommandSpawner;
  private readonly streamSpawner: DockerStreamSpawner;
  private readonly defaultMaxAgeMs: number;
  private readonly knownStateRoots = new Set<string>();
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly remoteUrlResolver?: RemoteUrlResolver;
  private readonly remoteUrlMap?: Readonly<Record<string, string>>;
  private readonly customNetworkName?: string;
  private readonly enforceHostNetworkPolicy: boolean;

  constructor(options: DockerRunnerOptions = {}) {
    this.dockerBinary = options.dockerBinary ?? "docker";
    this.gitBinary = options.gitBinary ?? "git";
    this.spawner = options.spawner ?? defaultDockerSpawner;
    this.streamSpawner = options.streamSpawner ?? defaultDockerStreamSpawner;
    this.defaultMaxAgeMs = options.defaultMaxAgeMs ?? DEFAULT_STALE_MAX_AGE_MS;
    this.baseEnv = options.baseEnv ?? process.env;
    if (options.remoteUrlResolver !== undefined) {
      this.remoteUrlResolver = options.remoteUrlResolver;
    }
    if (options.remoteUrlMap !== undefined) {
      this.remoteUrlMap = options.remoteUrlMap;
    }
    if (options.customNetworkName !== undefined) {
      this.customNetworkName = options.customNetworkName;
    }
    this.enforceHostNetworkPolicy = options.enforceHostNetworkPolicy === true;
    if (options.stateRoots !== undefined) {
      for (const root of options.stateRoots) {
        this.knownStateRoots.add(root);
      }
    }
  }

  private resolveNetworkSettings(
    runnerName: string,
    policy: NetworkPolicy | undefined,
  ): {
    readonly dockerArgs: readonly string[];
    readonly env: Readonly<Record<string, string>>;
  } {
    if (policy === undefined) {
      return { dockerArgs: [], env: {} };
    }
    if (policy.denyAllEgress === true) {
      return { dockerArgs: ["--network", "none"], env: {} };
    }

    const dockerArgs: string[] = [];
    const env: Record<string, string> = {};

    if (policy.deniedHosts.length > 0) {
      if (this.customNetworkName === undefined && !this.enforceHostNetworkPolicy) {
        throw new Error(
          `Docker runner "${runnerName}" cannot enforce networkPolicy.deniedHosts (${policy.deniedHosts.join(", ")}) when denyAllEgress is false without custom network enforcement.`,
        );
      }
      if (this.customNetworkName !== undefined) {
        dockerArgs.push("--network", this.customNetworkName);
      }
      env["TURBO_NETWORK_DENIED_HOSTS"] = policy.deniedHosts.join(",");
    }

    if (policy.allowedHosts.length > 0) {
      if (this.customNetworkName !== undefined && dockerArgs.length === 0) {
        dockerArgs.push("--network", this.customNetworkName);
      }
      env["TURBO_NETWORK_ALLOWED_HOSTS"] = policy.allowedHosts.join(",");
    }

    return { dockerArgs, env };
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

    const effectiveNetworkPolicy =
      params.networkPolicy ?? params.factory.networkPolicy;
    const networkSettings = this.resolveNetworkSettings(
      params.runner.name,
      effectiveNetworkPolicy,
    );

    const registrySecretName = params.runner.registryCredentialSecretName?.trim();
    let registryCreds:
      | {
          readonly username: string;
          readonly password: string;
          readonly server?: string;
        }
      | undefined;
    if (registrySecretName !== undefined && registrySecretName.length > 0) {
      const rawSecret = params.secrets?.[registrySecretName];
      if (rawSecret === undefined || rawSecret.trim().length === 0) {
        throw new Error(
          `Docker runner "${params.runner.name}" requires registry credential secret "${registrySecretName}", which was not provided.`,
        );
      }
      registryCreds = parseRegistryCredentials(rawSecret, dockerImage);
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

    const mutableRepos: ResolvedRepoCheckout[] = [...workspace.repos];
    let defaultContainerCwd =
      mutableRepos[0] !== undefined
        ? `/workspace/${basename(mutableRepos[0].checkoutPath)}`
        : "/workspace";

    const computeScopedContainerEnv = (
      factory: CompiledFactory,
      secrets: Readonly<Record<string, string>> | undefined,
      networkEnv: Readonly<Record<string, string>>,
    ): Record<string, string> => {
      const governanceEnv = buildGovernanceEnv({
        factory,
        runner: params.runner,
        networkEnv,
      });
      return mergeCommandEnv(secrets ?? {}, governanceEnv);
    };

    let scopedContainerEnv = computeScopedContainerEnv(
      params.factory,
      params.secrets,
      networkSettings.env,
    );
    let reboundExtraEnv: Record<string, string> = {};

    const runArgs: string[] = ["run", "-d", "--rm"];

    if (params.runner.instanceShape !== undefined) {
      runArgs.push(
        "--cpus",
        String(params.runner.instanceShape.vcpus),
        "--memory",
        `${params.runner.instanceShape.memoryGb}g`,
      );
    }

    runArgs.push(...networkSettings.dockerArgs);

    let tmpStartupEnvFile: string | undefined;
    let containerId = "";
    try {
      if (registryCreds !== undefined) {
        const loginArgs = [
          "login",
          "--username",
          registryCreds.username,
          "--password-stdin",
          ...(registryCreds.server !== undefined ? [registryCreds.server] : []),
        ];
        const loginResult = await this.spawner({
          command: this.dockerBinary,
          args: loginArgs,
          cwd: workspace.workDir,
          stdinPayload: registryCreds.password,
        });
        if (loginResult.exitCode !== 0) {
          const rawDetail = loginResult.stderr.trim() || loginResult.stdout.trim();
          const redactedDetail = rawDetail
            .split(registryCreds.password)
            .join("[REDACTED]");
          throw new Error(
            `Docker registry login failed for runner "${params.runner.name}" (exit ${loginResult.exitCode}): ${redactedDetail}`,
          );
        }
      }

      if (Object.keys(scopedContainerEnv).length > 0) {
        tmpStartupEnvFile = await writeTempEnvFile(
          "of-docker-startup",
          scopedContainerEnv,
        );
        runArgs.push("--env-file", tmpStartupEnvFile);
      }

      runArgs.push("-v", `${workspace.workDir}:/workspace`);
      runArgs.push("-w", defaultContainerCwd);
      runArgs.push(dockerImage, "sleep", "infinity");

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
    } finally {
      if (tmpStartupEnvFile !== undefined) {
        await rm(tmpStartupEnvFile, { force: true }).catch(() => undefined);
      }
    }

    let disposed = false;
    const spawner = this.spawner;
    const streamSpawner = this.streamSpawner;
    const dockerBinary = this.dockerBinary;

    const lease: RunnerLease = {
      leaseId: workspace.leaseId,
      runner: params.runner,
      workDir: workspace.workDir,
      repos: mutableRepos,
      async exec(command: string, options?: ExecOptions): Promise<ExecResult> {
        if (disposed) {
          throw new Error(
            `Cannot execute command on disposed Docker lease "${workspace.leaseId}".`,
          );
        }
        const containerCwd = mapHostCwdToContainer(
          options?.cwd,
          workspace.workDir,
          defaultContainerCwd,
        );
        const execArgs: string[] = ["exec", "-w", containerCwd];
        let tmpExecEnvFile: string | undefined;
        if (Object.keys(reboundExtraEnv).length > 0) {
          tmpExecEnvFile = await writeTempEnvFile(
            "of-docker-exec",
            reboundExtraEnv,
          );
          execArgs.push("--env-file", tmpExecEnvFile);
        }
        if (options?.env !== undefined) {
          for (const [key, value] of Object.entries(options.env)) {
            execArgs.push("-e", `${key}=${value}`);
          }
        }
        execArgs.push(containerId, "sh", "-c", command);
        try {
          return await spawner({
            command: dockerBinary,
            args: execArgs,
            cwd: workspace.workDir,
            timeoutMs: options?.timeoutMs,
          });
        } finally {
          if (tmpExecEnvFile !== undefined) {
            await rm(tmpExecEnvFile, { force: true }).catch(() => undefined);
          }
        }
      },
      async spawnStream(req: SpawnStreamRequest): Promise<SpawnStreamHandle> {
        if (disposed) {
          throw new Error(
            `Cannot spawn stream on disposed Docker lease "${workspace.leaseId}".`,
          );
        }
        const containerCwd = mapHostCwdToContainer(
          req.cwd,
          workspace.workDir,
          defaultContainerCwd,
        );
        const streamEnv = mergeCommandEnv(scopedContainerEnv, req.env);
        const tmpStreamEnvFile = await writeTempEnvFile(
          "of-docker-stream",
          streamEnv,
        );
        let cleanedUp = false;
        const cleanupEnvFile = async (): Promise<void> => {
          if (cleanedUp) {
            return;
          }
          cleanedUp = true;
          await rm(tmpStreamEnvFile, { force: true }).catch(() => undefined);
        };

        const execArgs: string[] = [
          "exec",
          "-i",
          "--env-file",
          tmpStreamEnvFile,
          "-w",
          containerCwd,
          containerId,
          req.command,
          ...req.args,
        ];

        let handle: SpawnStreamHandle;
        try {
          handle = await streamSpawner({
            command: dockerBinary,
            args: execArgs,
            cwd: workspace.workDir,
            stdinPayload: req.stdinPayload,
            onExitCleanup: cleanupEnvFile,
          });
        } catch (err) {
          await cleanupEnvFile();
          throw err;
        }

        return {
          pid: handle.pid,
          stdin: handle.stdin,
          stdout: handle.stdout,
          stderr: handle.stderr,
          kill(): void {
            handle.kill();
          },
          async wait() {
            try {
              return await handle.wait();
            } finally {
              await cleanupEnvFile();
            }
          },
        };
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

    registerWarmLeaseRebinder(lease, (rebindInput) => {
      mutableRepos.splice(0, mutableRepos.length, ...rebindInput.repos);
      defaultContainerCwd =
        mutableRepos[0] !== undefined
          ? `/workspace/${basename(mutableRepos[0].checkoutPath)}`
          : "/workspace";
      const nextPolicy = rebindInput.networkPolicy ?? rebindInput.factory.networkPolicy;
      const nextNet = this.resolveNetworkSettings(params.runner.name, nextPolicy);
      scopedContainerEnv = computeScopedContainerEnv(
        rebindInput.factory,
        rebindInput.secrets,
        nextNet.env,
      );
      reboundExtraEnv = rebindInput.secrets ? { ...rebindInput.secrets } : {};
    });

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
