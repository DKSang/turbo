import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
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
  resolveRemoteGitUrl,
  type DockerStreamSpawnRequest,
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

async function createBareRemoteRepo(
  rootDir: string,
  relativePath: string,
): Promise<{
  readonly bareRepoDir: string;
  readonly seedWorkDir: string;
  readonly headSha: string;
}> {
  const bareRepoDir = join(rootDir, relativePath);
  const seedWorkDir = join(rootDir, `seed-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  await mkdir(bareRepoDir, { recursive: true });
  runGitSync(bareRepoDir, ["init", "--bare", "-b", "main"]);

  await mkdir(seedWorkDir, { recursive: true });
  runGitSync(seedWorkDir, ["clone", bareRepoDir, "."]);
  runGitSync(seedWorkDir, ["config", "user.email", "factory@example.com"]);
  runGitSync(seedWorkDir, ["config", "user.name", "Open Factory"]);
  await writeFile(join(seedWorkDir, "README.md"), "# remote\n", "utf8");
  runGitSync(seedWorkDir, ["add", "README.md"]);
  runGitSync(seedWorkDir, ["commit", "-m", "remote commit 1"]);
  runGitSync(seedWorkDir, ["push", "-u", "origin", "main"]);
  const headSha = runGitSync(seedWorkDir, ["rev-parse", "HEAD"]);

  return { bareRepoDir, seedWorkDir, headSha };
}

async function readStreamText(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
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

  it("supports spawnStream with secret scrubbing, stdinPayload, governance env projection, and kill", async () => {
    const rootDir = await makeTempDir("of-runner-stream-");
    const factoryDir = join(rootDir, "factory");
    await mkdir(factoryDir, { recursive: true });
    const { repoDir } = await createTempGitRepo(rootDir, "stream-repo");

    const requiredRepos: RepoAttachment[] = [
      {
        codeForge: "local",
        owner: "acme",
        name: "stream-repo",
        localPath: repoDir,
        deferred: false,
      },
    ];

    const factory = makeFactory(factoryDir, {
      repositories: requiredRepos,
      cloudProviders: {
        aws: { roleArn: "arn:aws:iam::123456789012:role/turbo-worker" },
        gcp: {
          projectNumber: "987654321",
          serviceAccountEmail: "turbo@proj.iam.gserviceaccount.com",
          workloadIdentityFederationPoolId: "turbo-pool",
          workloadIdentityFederationProviderId: "gh-provider",
        },
      },
    });
    const runner = makeLocalRunner({
      capabilities: { computerUse: true },
    });
    const manager = new LocalWorktreeRunner({
      baseEnv: {
        ...process.env,
        HOST_SECRET: "must-never-leak",
        HOST_API_KEY: "must-never-leak",
        HOST_PASSWORD: "must-never-leak",
        HOST_PAT: "must-never-leak",
        HOST_TOKEN: "must-never-leak",
      },
    });

    const lease = await manager.acquire({
      factory,
      runner,
      workItemId: "wi-stream-1",
      requiredRepos,
      secrets: { GRANTED_TOKEN: "granted-123" },
    });

    try {
      expect(lease.spawnStream).toBeDefined();
      const handle = await lease.spawnStream!({
        command: process.execPath,
        args: [
          "-e",
          [
            "let input = '';",
            "process.stdin.setEncoding('utf8');",
            "process.stdin.on('data', (c) => { input += c; });",
            "process.stdin.on('end', () => {",
            "  process.stdout.write(JSON.stringify({",
            "    cwd: process.cwd(),",
            "    stdin: input,",
            "    hostSecret: process.env.HOST_SECRET ?? null,",
            "    hostKey: process.env.HOST_API_KEY ?? null,",
            "    hostPassword: process.env.HOST_PASSWORD ?? null,",
            "    hostPat: process.env.HOST_PAT ?? null,",
            "    hostToken: process.env.HOST_TOKEN ?? null,",
            "    granted: process.env.GRANTED_TOKEN ?? null,",
            "    reqEnv: process.env.TURN_VAR ?? null,",
            "    awsRole: process.env.AWS_ROLE_ARN ?? null,",
            "    gcpWif: process.env.GCP_WORKLOAD_IDENTITY_PROVIDER ?? null,",
            "    gcpSa: process.env.GCP_SERVICE_ACCOUNT_EMAIL ?? null,",
            "    computerUse: process.env.TURBO_COMPUTER_USE ?? null",
            "  }));",
            "  process.stderr.write('stream-err');",
            "});",
          ].join(" "),
        ],
        env: { TURN_VAR: "turn-value" },
        stdinPayload: "hello-stream",
      });

      expect(handle.pid).toBeGreaterThan(0);
      const [stdoutText, stderrText, waitRes] = await Promise.all([
        readStreamText(handle.stdout),
        readStreamText(handle.stderr),
        handle.wait(),
      ]);

      expect(waitRes.exitCode).toBe(0);
      expect(stderrText).toBe("stream-err");
      const payload = JSON.parse(stdoutText) as Record<string, string | null>;
      expect(payload.cwd).toBe(lease.repos[0]!.checkoutPath);
      expect(payload.stdin).toBe("hello-stream");
      expect(payload.hostSecret).toBeNull();
      expect(payload.hostKey).toBeNull();
      expect(payload.hostPassword).toBeNull();
      expect(payload.hostPat).toBeNull();
      expect(payload.hostToken).toBeNull();
      expect(payload.granted).toBe("granted-123");
      expect(payload.reqEnv).toBe("turn-value");
      expect(payload.awsRole).toBe("arn:aws:iam::123456789012:role/turbo-worker");
      expect(payload.gcpWif).toBe(
        "projects/987654321/locations/global/workloadIdentityPools/turbo-pool/providers/gh-provider",
      );
      expect(payload.gcpSa).toBe("turbo@proj.iam.gserviceaccount.com");
      expect(payload.computerUse).toBe("1");

      const killable = await lease.spawnStream!({
        command: process.execPath,
        args: ["-e", "setInterval(() => {}, 1000);"],
      });
      killable.kill();
      const killedWait = await killable.wait();
      expect(killedWait.exitCode !== 0 || killedWait.signal !== null).toBe(true);
    } finally {
      await lease.dispose();
    }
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

describe("Remote repository auto-cloning", () => {
  it("resolves GitHub and Azure DevOps URLs and fails closed for unsupported forges", () => {
    expect(
      resolveRemoteGitUrl({
        codeForge: "github",
        owner: "acme",
        name: "turbo",
        deferred: false,
      }),
    ).toBe("https://github.com/acme/turbo.git");

    expect(
      resolveRemoteGitUrl({
        codeForge: "azure-devops",
        owner: "myorg",
        project: "platform",
        name: "core-svc",
        deferred: false,
      }),
    ).toBe("https://dev.azure.com/myorg/platform/_git/core-svc");

    expect(
      resolveRemoteGitUrl({
        codeForge: "azure-devops",
        owner: "myorg/platform",
        name: "core-svc",
        deferred: false,
      }),
    ).toBe("https://dev.azure.com/myorg/platform/_git/core-svc");

    expect(() =>
      resolveRemoteGitUrl({
        codeForge: "gitlab",
        owner: "acme",
        name: "gl-repo",
        deferred: false,
      }),
    ).toThrow(/cannot be checked out without localPath/i);
  });

  it("bare-clones on first acquire and fetches updates on subsequent runs via TURBO_GIT_BASE_URL without token persistence", async () => {
    const rootDir = await makeTempDir("of-runner-remote-clone-");
    const remoteRoot = join(rootDir, "git-server");
    const factoryDir = join(rootDir, "factory");
    await mkdir(factoryDir, { recursive: true });

    const { bareRepoDir, seedWorkDir, headSha: commit1 } = await createBareRemoteRepo(
      remoteRoot,
      join("acme", "remote-app.git"),
    );
    expect(existsSync(bareRepoDir)).toBe(true);

    const requiredRepos: RepoAttachment[] = [
      {
        codeForge: "github",
        owner: "acme",
        name: "remote-app",
        defaultBranch: "main",
        deferred: false,
      },
    ];
    const factory = makeFactory(factoryDir, {
      codeForges: ["github"],
      repositories: requiredRepos,
    });
    const runner = makeLocalRunner();
    const manager = new LocalWorktreeRunner({
      baseEnv: {
        ...process.env,
        TURBO_GIT_BASE_URL: pathToFileURL(remoteRoot).href,
        GITHUB_TOKEN: "ghp_secret_must_not_persist",
      },
    });

    const lease1 = await manager.acquire({
      factory,
      runner,
      workItemId: "wi-remote-1",
      requiredRepos,
      secrets: { GITHUB_TOKEN: "ghp_secret_must_not_persist" },
    });

    const mirrorPath = join(
      factoryDir,
      ".factory-state",
      "repos",
      "github__acme__remote-app.git",
    );
    expect(existsSync(mirrorPath)).toBe(true);
    expect(lease1.repos[0]?.commitSha).toBe(commit1);
    const mirrorConfig = await readFile(join(mirrorPath, "config"), "utf8");
    expect(mirrorConfig).not.toContain("ghp_secret_must_not_persist");
    expect(mirrorConfig).not.toContain("extraHeader");

    await writeFile(join(seedWorkDir, "next.txt"), "commit-2\n", "utf8");
    runGitSync(seedWorkDir, ["add", "next.txt"]);
    runGitSync(seedWorkDir, ["commit", "-m", "remote commit 2"]);
    runGitSync(seedWorkDir, ["push", "origin", "main"]);
    const commit2 = runGitSync(seedWorkDir, ["rev-parse", "HEAD"]);

    runGitSync(seedWorkDir, ["checkout", "-b", "release-v2"]);
    await writeFile(join(seedWorkDir, "rel.txt"), "release\n", "utf8");
    runGitSync(seedWorkDir, ["add", "rel.txt"]);
    runGitSync(seedWorkDir, ["commit", "-m", "release branch commit"]);
    runGitSync(seedWorkDir, ["push", "-u", "origin", "release-v2"]);
    const releaseSha = runGitSync(seedWorkDir, ["rev-parse", "HEAD"]);

    const lease2 = await manager.acquire({
      factory,
      runner,
      workItemId: "wi-remote-2",
      requiredRepos,
    });
    const lease3 = await manager.acquire({
      factory,
      runner,
      workItemId: "wi-remote-3",
      requiredRepos,
      baseRefs: { "acme/remote-app": "release-v2" },
    });

    try {
      expect(lease2.repos[0]?.commitSha).toBe(commit2);
      expect(existsSync(join(lease2.repos[0]!.checkoutPath, "next.txt"))).toBe(true);
      expect(lease3.repos[0]?.commitSha).toBe(releaseSha);
      expect(existsSync(join(lease3.repos[0]!.checkoutPath, "rel.txt"))).toBe(true);
    } finally {
      await Promise.all([lease1.dispose(), lease2.dispose(), lease3.dispose()]);
    }
  });

  it("supports azure-devops remote auto-cloning via remoteUrlResolver", async () => {
    const rootDir = await makeTempDir("of-runner-ado-clone-");
    const remoteRoot = join(rootDir, "ado-server");
    const factoryDir = join(rootDir, "factory");
    await mkdir(factoryDir, { recursive: true });

    const { bareRepoDir, headSha } = await createBareRemoteRepo(
      remoteRoot,
      join("myorg", "myproj", "_git", "service-api"),
    );

    const requiredRepos: RepoAttachment[] = [
      {
        codeForge: "azure-devops",
        owner: "myorg",
        project: "myproj",
        name: "service-api",
        defaultBranch: "main",
        deferred: false,
      },
    ];
    const factory = makeFactory(factoryDir, {
      codeForges: ["azure-devops"],
      repositories: requiredRepos,
    });
    const manager = new LocalWorktreeRunner({
      remoteUrlResolver: () => pathToFileURL(bareRepoDir).href,
    });

    const lease = await manager.acquire({
      factory,
      runner: makeLocalRunner(),
      workItemId: "wi-ado-1",
      requiredRepos,
    });

    try {
      expect(lease.repos[0]?.commitSha).toBe(headSha);
      expect(
        existsSync(
          join(
            factoryDir,
            ".factory-state",
            "repos",
            "azure-devops__myorg-myproj__service-api.git",
          ),
        ),
      ).toBe(true);
    } finally {
      await lease.dispose();
    }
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

  it("uses --env-file at container startup, runs setup/exec, and disposes container", async () => {
    const rootDir = await makeTempDir("of-docker-mock-");
    const factoryDir = join(rootDir, "factory");
    await mkdir(factoryDir, { recursive: true });
    const { repoDir } = await createTempGitRepo(rootDir, "svc-repo");

    const recordedCalls: SpawnCommandRequest[] = [];
    let observedStartupEnvFilePath: string | undefined;
    let observedStartupEnvContent = "";
    let observedStartupEnvMode = 0;

    const manager = new DefaultRunnerManager({
      dockerSpawner: async (req) => {
        recordedCalls.push(req);
        if (req.args[0] === "run") {
          const envFileIdx = req.args.indexOf("--env-file");
          if (envFileIdx >= 0) {
            observedStartupEnvFilePath = req.args[envFileIdx + 1];
            if (observedStartupEnvFilePath !== undefined) {
              observedStartupEnvContent = await readFile(
                observedStartupEnvFilePath,
                "utf8",
              );
              const fileStat = await stat(observedStartupEnvFilePath);
              observedStartupEnvMode = fileStat.mode & 0o777;
            }
          }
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
      cloudProviders: {
        aws: { roleArn: "arn:aws:iam::111222333444:role/factory-runner" },
        gcp: {
          projectNumber: "12345",
          serviceAccountEmail: "runner@gcp.iam.gserviceaccount.com",
          workloadIdentityFederationPoolId: "pool-1",
          workloadIdentityFederationProviderId: "prov-1",
        },
      },
    });

    const runner = makeDockerRunner({
      setupCommands: ["npm ci"],
      capabilities: { computerUse: true },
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
    expect(runCall.args).toContain("--env-file");
    expect(runCall.args).toContain(`${lease.workDir}:/workspace`);
    expect(runCall.args.join(" ")).not.toContain("scoped-npm-secret");
    expect(runCall.args.join(" ")).not.toContain("USERPROFILE");

    expect(observedStartupEnvFilePath).toBeDefined();
    expect(existsSync(observedStartupEnvFilePath!)).toBe(false);
    if (process.platform !== "win32") {
      expect(observedStartupEnvMode).toBe(0o600);
    }
    expect(observedStartupEnvContent).toContain("NPM_TOKEN=scoped-npm-secret");
    expect(observedStartupEnvContent).toContain(
      "AWS_ROLE_ARN=arn:aws:iam::111222333444:role/factory-runner",
    );
    expect(observedStartupEnvContent).toContain(
      "GCP_WORKLOAD_IDENTITY_PROVIDER=projects/12345/locations/global/workloadIdentityPools/pool-1/providers/prov-1",
    );
    expect(observedStartupEnvContent).toContain(
      "GCP_SERVICE_ACCOUNT_EMAIL=runner@gcp.iam.gserviceaccount.com",
    );
    expect(observedStartupEnvContent).toContain("TURBO_COMPUTER_USE=1");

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

  it("supports DockerRunner.spawnStream with mode-0600 --env-file, /workspace cwd mapping, and cleanup on exit", async () => {
    const rootDir = await makeTempDir("of-docker-stream-");
    const factoryDir = join(rootDir, "factory");
    await mkdir(factoryDir, { recursive: true });
    const { repoDir } = await createTempGitRepo(rootDir, "app");

    const fakeDockerScript = join(rootDir, "fake-docker.mjs");
    const capturedExecJson = join(rootDir, "captured-exec.json");
    await writeFile(
      fakeDockerScript,
      [
        "import { readFileSync, writeFileSync } from 'node:fs';",
        "const args = process.argv.slice(2);",
        "if (args[0] === 'run') {",
        "  process.stdout.write('ctr-stream-42\\n');",
        "  process.exit(0);",
        "}",
        "if (args[0] === 'exec') {",
        "  const envIdx = args.indexOf('--env-file');",
        "  const envContent = envIdx >= 0 ? readFileSync(args[envIdx + 1], 'utf8') : '';",
        "  let stdin = '';",
        "  process.stdin.setEncoding('utf8');",
        "  process.stdin.on('data', (c) => { stdin += c; });",
        "  process.stdin.on('end', () => {",
        `    writeFileSync(${JSON.stringify(capturedExecJson)}, JSON.stringify({ args, envContent, stdin }));`,
        "    process.stdout.write('docker-stream-ok');",
        "    process.exit(0);",
        "  });",
        "} else {",
        "  process.exit(0);",
        "}",
      ].join("\n"),
      "utf8",
    );

    const requiredRepos: RepoAttachment[] = [
      {
        codeForge: "local",
        owner: "acme",
        name: "app",
        localPath: repoDir,
        deferred: false,
      },
    ];
    const factory = makeFactory(factoryDir, { repositories: requiredRepos });

    const observedStreamRequests: DockerStreamSpawnRequest[] = [];
    const runnerImpl = new DockerRunner({
      dockerBinary: fakeDockerScript,
      spawner: async (req) => {
        if (req.args[0] === "run") {
          return {
            exitCode: 0,
            stdout: "ctr-stream-42\n",
            stderr: "",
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

    const lease = await runnerImpl.acquire({
      factory,
      runner: makeDockerRunner(),
      workItemId: "wi-d-stream",
      requiredRepos,
      secrets: { API_TOKEN: "top-secret-docker-token" },
    });

    try {
      const handle = await lease.spawnStream!({
        command: "claude",
        args: ["--print", "hello"],
        cwd: join(lease.repos[0]!.checkoutPath, "subdir"),
        env: { TURN_FLAG: "yes" },
        stdinPayload: "prompt-stdin-data",
      });

      const [stdoutText, waitRes] = await Promise.all([
        readStreamText(handle.stdout),
        handle.wait(),
      ]);

      expect(waitRes.exitCode).toBe(0);
      expect(stdoutText).toBe("docker-stream-ok");

      const captured = JSON.parse(await readFile(capturedExecJson, "utf8")) as {
        readonly args: readonly string[];
        readonly envContent: string;
        readonly stdin: string;
      };
      expect(captured.args[0]).toBe("exec");
      expect(captured.args[1]).toBe("-i");
      expect(captured.args[2]).toBe("--env-file");
      const envFilePath = captured.args[3]!;
      expect(existsSync(envFilePath)).toBe(false);
      expect(captured.args).toContain("-w");
      expect(captured.args[captured.args.indexOf("-w") + 1]).toBe(
        "/workspace/app/subdir",
      );
      expect(captured.args).toContain("ctr-stream-42");
      expect(captured.args).toContain("claude");
      expect(captured.args).not.toContain("-e");
      expect(captured.args.join(" ")).not.toContain("top-secret-docker-token");
      expect(captured.envContent).toContain("API_TOKEN=top-secret-docker-token");
      expect(captured.envContent).toContain("TURN_FLAG=yes");
      expect(captured.stdin).toBe("prompt-stdin-data");
    } finally {
      await lease.dispose();
    }

    const mockStreamRunner = new DockerRunner({
      spawner: async (req) => ({
        exitCode: 0,
        stdout: req.args[0] === "run" ? "ctr-mock-stream\n" : "",
        stderr: "",
        durationMs: 1,
        timedOut: false,
      }),
      streamSpawner: async (req) => {
        observedStreamRequests.push(req);
        const envFilePath = req.args[req.args.indexOf("--env-file") + 1]!;
        expect(existsSync(envFilePath)).toBe(true);
        if (process.platform !== "win32") {
          const st = await stat(envFilePath);
          expect(st.mode & 0o777).toBe(0o600);
        }
        const { PassThrough } = await import("node:stream");
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        stdout.end("ok");
        stderr.end();
        return {
          pid: 999,
          stdout,
          stderr,
          kill: () => undefined,
          wait: async () => ({ exitCode: 0 }),
        };
      },
    });

    const mockLease = await mockStreamRunner.acquire({
      factory,
      runner: makeDockerRunner(),
      workItemId: "wi-d-stream-mock",
      requiredRepos,
      secrets: { SECRET_KEY: "secret-val" },
    });
    try {
      const h = await mockLease.spawnStream!({
        command: "node",
        args: ["-v"],
        cwd: mockLease.workDir,
      });
      await h.wait();
      const envFilePath =
        observedStreamRequests[0]!.args[
          observedStreamRequests[0]!.args.indexOf("--env-file") + 1
        ]!;
      expect(observedStreamRequests[0]!.args).toContain("/workspace");
      expect(existsSync(envFilePath)).toBe(false);
    } finally {
      await mockLease.dispose();
    }
  });

  it("performs docker login --password-stdin for registryCredentialSecretName and enforces networkPolicy", async () => {
    const rootDir = await makeTempDir("of-docker-gov-");
    const factory = makeFactory(rootDir, {
      networkPolicy: {
        denyAllEgress: false,
        allowedHosts: ["api.github.com"],
        deniedHosts: ["169.254.169.254"],
      },
    });

    const runnerWithCreds = makeDockerRunner({
      dockerImage: "ghcr.io/acme/builder:v1",
      registryCredentialSecretName: "GHCR_CRED",
    });

    const failClosedRunner = new DockerRunner({
      spawner: async () => ({
        exitCode: 0,
        stdout: "ctr\n",
        stderr: "",
        durationMs: 1,
        timedOut: false,
      }),
    });

    await expect(
      failClosedRunner.acquire({
        factory,
        runner: runnerWithCreds,
        workItemId: "wi-deny-fail",
        requiredRepos: [],
        secrets: { GHCR_CRED: "alice:super-secret-pat" },
      }),
    ).rejects.toThrow(/cannot enforce networkPolicy\.deniedHosts/i);

    const calls: SpawnCommandRequest[] = [];
    let capturedEnv = "";
    const enforcedRunner = new DockerRunner({
      customNetworkName: "turbo-restricted-net",
      spawner: async (req) => {
        calls.push(req);
        if (req.args[0] === "run") {
          const envIdx = req.args.indexOf("--env-file");
          if (envIdx >= 0) {
            capturedEnv = await readFile(req.args[envIdx + 1]!, "utf8");
          }
          return {
            exitCode: 0,
            stdout: "ctr-gov-1\n",
            stderr: "",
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
      enforcedRunner.acquire({
        factory,
        runner: runnerWithCreds,
        workItemId: "wi-missing-reg-secret",
        requiredRepos: [],
      }),
    ).rejects.toThrow(/requires registry credential secret "GHCR_CRED"/i);

    const lease = await enforcedRunner.acquire({
      factory,
      runner: runnerWithCreds,
      workItemId: "wi-gov-ok",
      requiredRepos: [],
      secrets: { GHCR_CRED: "alice:super-secret-pat" },
    });

    try {
      expect(calls[0]!.args).toEqual([
        "login",
        "--username",
        "alice",
        "--password-stdin",
        "ghcr.io",
      ]);
      expect(calls[0]!.stdinPayload).toBe("super-secret-pat");
      expect(calls[1]!.args).toContain("--network");
      expect(calls[1]!.args).toContain("turbo-restricted-net");
      expect(capturedEnv).toContain("TURBO_NETWORK_ALLOWED_HOSTS=api.github.com");
      expect(capturedEnv).toContain("TURBO_NETWORK_DENIED_HOSTS=169.254.169.254");
    } finally {
      await lease.dispose();
    }

    const overrideLease = await enforcedRunner.acquire({
      factory,
      runner: makeDockerRunner(),
      workItemId: "wi-worker-policy-override",
      requiredRepos: [],
      networkPolicy: {
        denyAllEgress: true,
        allowedHosts: [],
        deniedHosts: [],
      },
    });
    try {
      const overrideRun = calls.find((c) => c.args[0] === "run" && c.args.includes("none"));
      expect(overrideRun).toBeDefined();
    } finally {
      await overrideLease.dispose();
    }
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

  it("prewarms runner leases, serves matching acquire() hits fast, and disposes unused leases on cleanupStale()", async () => {
    const rootDir = await makeTempDir("of-runner-prewarm-");
    const factoryDir = join(rootDir, "factory");
    await mkdir(factoryDir, { recursive: true });
    const { repoDir, headSha } = await createTempGitRepo(rootDir, "warm-repo");

    runGitSync(repoDir, ["checkout", "-b", "release-base"]);
    await writeFile(join(repoDir, "release.txt"), "warm-release\n", "utf8");
    runGitSync(repoDir, ["add", "release.txt"]);
    runGitSync(repoDir, ["commit", "-m", "release base"]);
    const releaseSha = runGitSync(repoDir, ["rev-parse", "HEAD"]);
    runGitSync(repoDir, ["checkout", "main"]);

    const requiredRepos: RepoAttachment[] = [
      {
        codeForge: "local",
        owner: "acme",
        name: "warm-repo",
        defaultBranch: "main",
        localPath: repoDir,
        deferred: false,
      },
    ];
    const factory = makeFactory(factoryDir, { repositories: requiredRepos });
    const localRunner = makeLocalRunner();
    const manager = new DefaultRunnerManager();

    const prewarmedCount = await manager.prewarm({
      factory,
      runner: localRunner,
      count: 2,
    });
    expect(prewarmedCount).toBe(2);

    const runnersDir = join(factoryDir, ".factory-state", "runners");
    const lease = await manager.acquire({
      factory,
      runner: localRunner,
      workItemId: "wi-warm-hit",
      requiredRepos,
      secrets: { WARM_SECRET_TOKEN: "warm-secret-val" },
      branchName: "custom/warm-hit",
      baseRefs: { "acme/warm-repo": "release-base" },
    });

    expect(lease.leaseId).toContain("prewarm-");
    expect(lease.repos[0]?.branch).toBe("custom/warm-hit");
    expect(lease.repos[0]?.commitSha).toBe(releaseSha);
    expect(lease.repos[0]?.commitSha).not.toBe(headSha);
    expect(existsSync(join(lease.repos[0]!.checkoutPath, "release.txt"))).toBe(true);

    const envRes = await lease.exec(
      `node -e "process.stdout.write(process.env.WARM_SECRET_TOKEN ?? '')"`,
    );
    expect(envRes.stdout).toBe("warm-secret-val");

    const cleanedFresh = await manager.cleanupStale(60_000);
    expect(cleanedFresh).toBe(0);

    const cleanedAll = await manager.cleanupStale();
    expect(cleanedAll).toBe(1);
    await lease.dispose();

    const remainingDirs = await readFile(join(runnersDir, `.meta-${lease.leaseId}.json`), "utf8").catch(
      () => undefined,
    );
    expect(remainingDirs).toBeUndefined();

    const dockerRunCalls: SpawnCommandRequest[] = [];
    const dockerStreamCalls: DockerStreamSpawnRequest[] = [];
    const dockerManager = new DefaultRunnerManager({
      dockerSpawner: async (req) => {
        dockerRunCalls.push(req);
        return {
          exitCode: 0,
          stdout: req.args[0] === "run" ? "ctr-prewarm-1\n" : "",
          stderr: "",
          durationMs: 1,
          timedOut: false,
        };
      },
      dockerStreamSpawner: async (req) => {
        dockerStreamCalls.push(req);
        const envPath = req.args[req.args.indexOf("--env-file") + 1]!;
        const envBody = await readFile(envPath, "utf8");
        expect(envBody).toContain("DOCKER_WARM_KEY=warm-key-val");
        const { PassThrough } = await import("node:stream");
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        stdout.end("ok");
        stderr.end();
        return {
          pid: 123,
          stdout,
          stderr,
          kill: () => undefined,
          wait: async () => ({ exitCode: 0 }),
        };
      },
    });
    const dockerRunner = makeDockerRunner();
    expect(
      await dockerManager.prewarm({
        factory,
        runner: dockerRunner,
        count: 1,
      }),
    ).toBe(1);
    const warmDockerLease = await dockerManager.acquire({
      factory,
      runner: dockerRunner,
      workItemId: "wi-docker-warm",
      requiredRepos,
      secrets: { DOCKER_WARM_KEY: "warm-key-val" },
      baseRefs: { "acme/warm-repo": "release-base" },
    });
    expect(warmDockerLease.repos[0]?.commitSha).toBe(releaseSha);
    expect(dockerRunCalls.filter((c) => c.args[0] === "run")).toHaveLength(1);
    const warmStream = await warmDockerLease.spawnStream!({
      command: "node",
      args: ["-v"],
    });
    await warmStream.wait();
    expect(dockerStreamCalls).toHaveLength(1);
    await warmDockerLease.dispose();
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
