import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  CompiledFactory,
  CompiledRunner,
  RepoAttachment,
} from "../../src/contracts/index.js";
import {
  buildScopedSecretEnv,
  createRunnerManager,
  DefaultRunnerManager,
  DockerRunner,
  LocalWorktreeRunner,
  type SpawnCommandRequest,
} from "../../src/runners/index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGitSync(cwd: string, args: readonly string[]): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

async function createTempGitRepo(rootDir: string, name: string): Promise<{
  readonly repoDir: string;
  readonly headSha: string;
}> {
  const repoDir = join(rootDir, name);
  await mkdir(repoDir, { recursive: true });
  runGitSync(repoDir, ["init", "-b", "main"]);
  runGitSync(repoDir, ["config", "user.email", "factory@example.com"]);
  runGitSync(repoDir, ["config", "user.name", "Open Factory"]);
  await writeFile(join(repoDir, "README.md"), `# ${name}\n`, "utf8");
  runGitSync(repoDir, ["add", "README.md"]);
  runGitSync(repoDir, ["commit", "-m", "initial commit"]);
  const headSha = runGitSync(repoDir, ["rev-parse", "HEAD"]);
  return { repoDir, headSha };
}

function makeFactory(rootDir: string, overrides: Partial<CompiledFactory> = {}): CompiledFactory {
  return {
    rootDir,
    schemaVersion: "0.2.0",
    name: "test-factory",
    codeForges: ["local"],
    repositories: [],
    secrets: [],
    mcpServers: {},
    hooks: [],
    foremanWorker: "foreman",
    workers: {},
    runners: {},
    automations: {},
    webhooks: {},
    scorers: {},
    benchmarks: {},
    sharedSkillPaths: [],
    diagnostics: [],
    ...overrides,
  };
}

function makeLocalRunner(overrides: Partial<CompiledRunner> = {}): CompiledRunner {
  return {
    name: "local-dev",
    kind: "local-worktree",
    os: process.platform === "win32" ? "windows" : "linux",
    capabilities: { computerUse: false },
    setupCommands: [],
    ...overrides,
  };
}

function makeDockerRunner(overrides: Partial<CompiledRunner> = {}): CompiledRunner {
  return {
    name: "docker-linux",
    kind: "docker",
    os: "linux",
    dockerImage: "node:22-bookworm",
    instanceShape: { vcpus: 4, memoryGb: 16 },
    capabilities: { computerUse: false },
    setupCommands: [],
    ...overrides,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe("buildScopedSecretEnv", () => {
  it("scrubs undeclared secret-like vars while preserving safe OS vars and declared secrets", () => {
    const fakeHostEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      SystemRoot: "C:\\Windows",
      TEMP: "/tmp",
      TMP: "/tmp",
      HOME: "/home/dev",
      USERPROFILE: "C:\\Users\\dev",
      APPDATA: "C:\\Users\\dev\\AppData\\Roaming",
      LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
      COMSPEC: "C:\\Windows\\System32\\cmd.exe",
      GITHUB_TOKEN: "leaked-gh-token",
      OPENAI_API_KEY: "leaked-openai-key",
      DB_PASSWORD: "leaked-password",
      SESSION_SECRET: "leaked-secret",
      ADO_PAT: "leaked-pat",
      SAFE_CUSTOM_FLAG: "keep-me",
    };

    const scoped = buildScopedSecretEnv(
      {
        GITHUB_TOKEN: "scoped-gh-token",
        DEPLOY_KEY: "scoped-deploy-key",
      },
      fakeHostEnv,
    );

    expect(scoped.PATH).toBe("/usr/bin");
    expect(scoped.SystemRoot).toBe("C:\\Windows");
    expect(scoped.TEMP).toBe("/tmp");
    expect(scoped.TMP).toBe("/tmp");
    expect(scoped.HOME).toBe("/home/dev");
    expect(scoped.USERPROFILE).toBe("C:\\Users\\dev");
    expect(scoped.APPDATA).toBe("C:\\Users\\dev\\AppData\\Roaming");
    expect(scoped.LOCALAPPDATA).toBe("C:\\Users\\dev\\AppData\\Local");
    expect(scoped.COMSPEC).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(scoped.SAFE_CUSTOM_FLAG).toBe("keep-me");
    expect(scoped.GITHUB_TOKEN).toBe("scoped-gh-token");
    expect(scoped.DEPLOY_KEY).toBe("scoped-deploy-key");
    expect(scoped.OPENAI_API_KEY).toBeUndefined();
    expect(scoped.DB_PASSWORD).toBeUndefined();
    expect(scoped.SESSION_SECRET).toBeUndefined();
    expect(scoped.ADO_PAT).toBeUndefined();
  });
});

describe("LocalWorktreeRunner", () => {
  it("handles parallel acquire worktree locking, deferred skip, baseRefs, and clean dispose", async () => {
    const rootDir = await makeTempDir("of-runner-parallel-");
    const factoryDir = join(rootDir, "factory");
    await mkdir(factoryDir, { recursive: true });

    const { repoDir: mainRepo, headSha } = await createTempGitRepo(rootDir, "app-repo");
    const { repoDir: deferredRepo } = await createTempGitRepo(rootDir, "deferred-repo");

    runGitSync(mainRepo, ["checkout", "-b", "feature-base"]);
    await writeFile(join(mainRepo, "base.txt"), "from-feature-base\n", "utf8");
    runGitSync(mainRepo, ["add", "base.txt"]);
    runGitSync(mainRepo, ["commit", "-m", "feature base"]);
    const featureSha = runGitSync(mainRepo, ["rev-parse", "HEAD"]);
    runGitSync(mainRepo, ["checkout", "main"]);

    const requiredRepos: RepoAttachment[] = [
      {
        codeForge: "local",
        owner: "acme",
        name: "app-repo",
        defaultBranch: "main",
        localPath: mainRepo,
        deferred: false,
      },
      {
        codeForge: "local",
        owner: "acme",
        name: "deferred-repo",
        defaultBranch: "main",
        localPath: deferredRepo,
        deferred: true,
      },
    ];

    const factory = makeFactory(factoryDir, { repositories: requiredRepos });
    const runner = makeLocalRunner();
    const manager = new LocalWorktreeRunner({
      baseEnv: {
        ...process.env,
        UNDECLARED_TOKEN: "must-be-scrubbed",
      },
    });

    const leases = await Promise.all(
      ["wi-1", "wi-2", "wi-3", "wi-4"].map((workItemId) =>
        manager.acquire({
          factory,
          runner,
          workItemId,
          requiredRepos,
          secrets: { SCOPED_API_TOKEN: `token-${workItemId}` },
          baseRefs: { "acme/app-repo": "feature-base" },
        }),
      ),
    );

    try {
      expect(leases).toHaveLength(4);
      for (let i = 0; i < leases.length; i += 1) {
        const lease = leases[i]!;
        const workItemId = `wi-${i + 1}`;
        expect(lease.repos).toHaveLength(1);
        expect(lease.repos[0]?.attachment.name).toBe("app-repo");
        expect(lease.repos[0]?.branch).toBe(`factory/${workItemId}`);
        expect(lease.repos[0]?.commitSha).toBe(featureSha);
        expect(lease.repos[0]?.commitSha).not.toBe(headSha);
        expect(existsSync(join(lease.workDir, "deferred-repo"))).toBe(false);
        expect(existsSync(join(lease.repos[0]!.checkoutPath, "base.txt"))).toBe(true);

        const envCheck = await lease.exec(
          `node -e "console.log(JSON.stringify({undeclared: process.env.UNDECLARED_TOKEN ?? null, scoped: process.env.SCOPED_API_TOKEN ?? null}))"`,
        );
        expect(envCheck.exitCode).toBe(0);
        const parsed = JSON.parse(envCheck.stdout.trim()) as {
          undeclared: string | null;
          scoped: string | null;
        };
        expect(parsed.undeclared).toBeNull();
        expect(parsed.scoped).toBe(`token-${workItemId}`);
      }
    } finally {
      await Promise.all(leases.map((lease) => lease.dispose()));
    }

    for (const lease of leases) {
      expect(existsSync(lease.workDir)).toBe(false);
    }
    const worktreeList = runGitSync(mainRepo, ["worktree", "list", "--porcelain"]);
    expect(worktreeList).not.toContain("wi-1");
    expect(worktreeList).not.toContain("wi-4");
  });

  it("rolls back and disposes lease when setupCommands fail", async () => {
    const rootDir = await makeTempDir("of-runner-setup-fail-");
    const factoryDir = join(rootDir, "factory");
    await mkdir(factoryDir, { recursive: true });
    const { repoDir } = await createTempGitRepo(rootDir, "setup-repo");

    const requiredRepos: RepoAttachment[] = [
      {
        codeForge: "local",
        owner: "acme",
        name: "setup-repo",
        localPath: repoDir,
        deferred: false,
      },
    ];

    const factory = makeFactory(factoryDir, { repositories: requiredRepos });
    const runner = makeLocalRunner({
      setupCommands: [
        `node -e "require('node:fs').writeFileSync('setup-ran.txt', 'yes')"`,
        `node -e "process.stderr.write('boom setup'); process.exit(2)"`,
      ],
    });
    const manager = new LocalWorktreeRunner();

    await expect(
      manager.acquire({
        factory,
        runner,
        workItemId: "wi-setup-fail",
        requiredRepos,
      }),
    ).rejects.toThrow(/Setup command failed with exit code 2.*boom setup/);

    const worktreeList = runGitSync(repoDir, ["worktree", "list", "--porcelain"]);
    expect(worktreeList).not.toContain("wi-setup-fail");
    const stateRunnersDir = join(factoryDir, ".factory-state", "runners");
    expect(existsSync(stateRunnersDir)).toBe(true);
  });

  it("terminates timed out commands cleanly and prunes stale worktrees", async () => {
    const rootDir = await makeTempDir("of-runner-timeout-stale-");
    const factoryDir = join(rootDir, "factory");
    await mkdir(factoryDir, { recursive: true });
    const { repoDir } = await createTempGitRepo(rootDir, "stale-repo");

    const requiredRepos: RepoAttachment[] = [
      {
        codeForge: "local",
        owner: "acme",
        name: "stale-repo",
        localPath: repoDir,
        deferred: false,
      },
    ];

    const factory = makeFactory(factoryDir, { repositories: requiredRepos });
    const runner = makeLocalRunner();
    const manager = new LocalWorktreeRunner();

    const lease = await manager.acquire({
      factory,
      runner,
      workItemId: "wi-timeout",
      requiredRepos,
    });

    const timeoutRes = await lease.exec(
      `node -e "setTimeout(() => console.log('never'), 15000)"`,
      { timeoutMs: 120 },
    );
    expect(timeoutRes.timedOut).toBe(true);
    expect(timeoutRes.exitCode).not.toBe(0);

    const staleTime = new Date(Date.now() - 120_000);
    await utimes(lease.workDir, staleTime, staleTime);
    const metaPath = join(factoryDir, ".factory-state", "runners", `.meta-${lease.leaseId}.json`);
    const metaRaw = JSON.parse(await readFile(metaPath, "utf8")) as {
      leaseId: string;
      createdAtMs: number;
      workDir: string;
      repos: unknown[];
    };
    metaRaw.createdAtMs = Date.now() - 120_000;
    await writeFile(metaPath, JSON.stringify(metaRaw), "utf8");

    const cleaned = await manager.cleanupStale(60_000);
    expect(cleaned).toBe(1);
    expect(existsSync(lease.workDir)).toBe(false);
    const worktreeList = runGitSync(repoDir, ["worktree", "list", "--porcelain"]);
    expect(worktreeList).not.toContain("wi-timeout");
  });
});

describe("DockerRunner and DefaultRunnerManager", () => {
  it("fails closed when dockerImage is missing", async () => {
    const rootDir = await makeTempDir("of-docker-missing-img-");
    const manager = createRunnerManager();
    const factory = makeFactory(rootDir);
    const badDockerRunner = makeDockerRunner({ dockerImage: undefined });

    await expect(
      manager.acquire({
        factory,
        runner: badDockerRunner,
        workItemId: "wi-no-img",
        requiredRepos: [],
      }),
    ).rejects.toThrow(/requires a non-empty dockerImage/i);
  });

  it("constructs isolated docker CLI invocations, executes setup/commands, and disposes container", async () => {
    const rootDir = await makeTempDir("of-docker-mock-");
    const factoryDir = join(rootDir, "factory");
    await mkdir(factoryDir, { recursive: true });
    const { repoDir } = await createTempGitRepo(rootDir, "svc-repo");

    const recordedCalls: SpawnCommandRequest[] = [];
    const manager = new DefaultRunnerManager({
      dockerSpawner: async (req) => {
        recordedCalls.push(req);
        if (req.args[0] === "run") {
          return {
            exitCode: 0,
            stdout: "container-xyz-123\n",
            stderr: "",
            durationMs: 5,
            timedOut: false,
          };
        }
        return {
          exitCode: 0,
          stdout: "ok\n",
          stderr: "",
          durationMs: 3,
          timedOut: false,
        };
      },
    });

    const requiredRepos: RepoAttachment[] = [
      {
        codeForge: "local",
        owner: "acme",
        name: "svc-repo",
        localPath: repoDir,
        deferred: false,
      },
    ];

    const factory = makeFactory(factoryDir, {
      repositories: requiredRepos,
      networkPolicy: {
        denyAllEgress: true,
        allowedHosts: [],
        deniedHosts: [],
      },
    });

    const runner = makeDockerRunner({
      setupCommands: ["npm ci"],
    });

    const lease = await manager.acquire({
      factory,
      runner,
      workItemId: "wi-docker-1",
      requiredRepos,
      secrets: {
        NPM_TOKEN: "scoped-npm-secret",
      },
    });

    const runCall = recordedCalls[0]!;
    expect(runCall.command).toBe("docker");
    expect(runCall.args).toContain("run");
    expect(runCall.args).toContain("-d");
    expect(runCall.args).toContain("--rm");
    expect(runCall.args).toContain("--cpus");
    expect(runCall.args).toContain("4");
    expect(runCall.args).toContain("--memory");
    expect(runCall.args).toContain("16g");
    expect(runCall.args).toContain("--network");
    expect(runCall.args).toContain("none");
    expect(runCall.args).toContain(`${lease.workDir}:/workspace`);
    expect(runCall.args).toContain("NPM_TOKEN=scoped-npm-secret");
    expect(runCall.args.join(" ")).not.toContain("USERPROFILE");

    const setupCall = recordedCalls[1]!;
    expect(setupCall.args).toEqual([
      "exec",
      "-w",
      "/workspace/svc-repo",
      "container-xyz-123",
      "sh",
      "-c",
      "npm ci",
    ]);

    await lease.exec("npm test", { env: { CI: "true" } });
    const execCall = recordedCalls[2]!;
    expect(execCall.args).toEqual([
      "exec",
      "-w",
      "/workspace/svc-repo",
      "-e",
      "CI=true",
      "container-xyz-123",
      "sh",
      "-c",
      "npm test",
    ]);

    await lease.dispose();
    const rmCall = recordedCalls[3]!;
    expect(rmCall.args).toEqual(["rm", "-f", "container-xyz-123"]);
    expect(existsSync(lease.workDir)).toBe(false);
  });

  it("removes container and cleans host workspace when docker setupCommands fail", async () => {
    const rootDir = await makeTempDir("of-docker-setup-fail-");
    const recordedCalls: SpawnCommandRequest[] = [];
    const runnerImpl = new DockerRunner({
      spawner: async (req) => {
        recordedCalls.push(req);
        if (req.args[0] === "run") {
          return {
            exitCode: 0,
            stdout: "container-fail-999\n",
            stderr: "",
            durationMs: 2,
            timedOut: false,
          };
        }
        if (req.args[0] === "exec") {
          return {
            exitCode: 1,
            stdout: "",
            stderr: "npm ci failed",
            durationMs: 2,
            timedOut: false,
          };
        }
        return {
          exitCode: 0,
          stdout: "",
          stderr: "",
          durationMs: 1,
          timedOut: false,
        };
      },
    });

    await expect(
      runnerImpl.acquire({
        factory: makeFactory(rootDir),
        runner: makeDockerRunner({ setupCommands: ["npm ci"] }),
        workItemId: "wi-docker-fail",
        requiredRepos: [],
      }),
    ).rejects.toThrow(/Docker setup command failed.*npm ci failed/);

    expect(recordedCalls.map((c) => c.args[0])).toEqual(["run", "exec", "rm"]);
    expect(recordedCalls[2]?.args).toEqual(["rm", "-f", "container-fail-999"]);
  });

  it("runs setupCommands inside workDir when 0 repos and fails closed on unsupported runner kind", async () => {
    const rootDir = await makeTempDir("of-runner-zero-repos-");
    const manager = createRunnerManager();
    const factory = makeFactory(rootDir);
    const localRunner = makeLocalRunner({
      setupCommands: [`node -e "require('node:fs').writeFileSync('zero-repo.txt', 'ok')"`],
    });

    const lease = await manager.acquire({
      factory,
      runner: localRunner,
      workItemId: "wi-zero",
      requiredRepos: [],
    });
    try {
      expect(lease.repos).toHaveLength(0);
      expect(existsSync(join(lease.workDir, "zero-repo.txt"))).toBe(true);
    } finally {
      await lease.dispose();
    }

    const unsupportedRunner = {
      ...localRunner,
      kind: "kubernetes" as "local-worktree",
    };
    await expect(
      manager.acquire({
        factory,
        runner: unsupportedRunner,
        workItemId: "wi-bad-kind",
        requiredRepos: [],
      }),
    ).rejects.toThrow(/Unsupported runner kind/i);
  });
});
