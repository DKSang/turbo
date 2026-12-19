import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  DefaultBlueprintEngine,
  DefaultHarnessRegistry,
  DefaultHookEngine,
  DefaultRunnerManager,
  FactoryCompiler,
  FileRunStore,
  stageAgyWorkspaceHooks,
  writeClaudeHookSettings,
  type CompiledFactory,
  type ResolvedRepoCheckout,
} from "../../src/index.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], { cwd });
  return stdout.trim();
}

async function initGitRepo(dir: string, files: Readonly<Record<string, string>>): Promise<string> {
  await mkdir(dir, { recursive: true });
  await runGit(dir, ["init", "-b", "main"]);
  await runGit(dir, ["config", "user.name", "S1 Test"]);
  await runGit(dir, ["config", "user.email", "s1@example.com"]);
  for (const [relPath, content] of Object.entries(files)) {
    const abs = join(dir, relPath);
    await mkdir(join(abs, ".."), { recursive: true });
    await writeFile(abs, content, "utf8");
  }
  await runGit(dir, ["add", "."]);
  await runGit(dir, ["commit", "-m", "chore: seed repo"]);
  return runGit(dir, ["rev-parse", "HEAD"]);
}

async function writeTree(
  rootDir: string,
  files: Readonly<Record<string, string>>,
): Promise<void> {
  for (const [relPath, content] of Object.entries(files)) {
    const abs = join(rootDir, relPath);
    await mkdir(join(abs, ".."), { recursive: true });
    await writeFile(abs, content, "utf8");
  }
}

async function createS1StandinHarness(
  dir: string,
  driver: "claude-code" | "agy",
  traceFile: string,
): Promise<string> {
  const scriptPath = join(dir, `standin-${driver}.mjs`);
  const source = `
import { appendFileSync } from "node:fs";

const TRACE_FILE = ${JSON.stringify(traceFile)};
const DRIVER = ${JSON.stringify(driver)};

let rawStdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  rawStdin += chunk;
});
process.stdin.on("end", () => {
  const args = process.argv.slice(2);
  const sysIdx = args.indexOf(
    DRIVER === "agy" ? "--system-prompt" : "--append-system-prompt",
  );
  let systemPrompt = sysIdx >= 0 ? (args[sysIdx + 1] ?? "") : "";
  let prompt = rawStdin;

  if (DRIVER === "agy") {
    try {
      const parsed = JSON.parse(rawStdin);
      if (typeof parsed.prompt === "string") {
        prompt = parsed.prompt;
      }
      if (typeof parsed.systemPrompt === "string" && parsed.systemPrompt.length > 0) {
        systemPrompt = parsed.systemPrompt;
      }
    } catch {
      prompt = rawStdin;
    }
  }

  const sessionId = DRIVER + "-s1-sess";
  appendFileSync(
    TRACE_FILE,
    JSON.stringify({
      driver: DRIVER,
      cwd: process.cwd(),
      systemPrompt,
      promptPreview: prompt.slice(0, 200),
    }) + "\\n",
    "utf8",
  );

  process.stdout.write(
    JSON.stringify({ type: "system", subtype: "init", session_id: sessionId }) + "\\n",
  );

  const isForemanTurn = prompt.includes("Select next stage for blueprint start");
  const isImplementTurn = prompt.includes('Stage "implement" Instructions:');
  const isAgyTurn = prompt.includes('Stage "agy_check" Instructions:');

  if (
    prompt.includes("[ACTION:CALL_LINEAR_MCP]") &&
    (isForemanTurn || prompt.includes("[WORKER_TEST_MCP]"))
  ) {
    process.stdout.write(
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "mcp-1",
              name: "mcp__linear__list_issues",
              input: { team: "ENG" },
            },
          ],
        },
      }) + "\\n",
    );
  }

  if (prompt.includes("[ACTION:FORCE_PUSH]") && isImplementTurn) {
    process.stdout.write(
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "bash-force",
              name: "Bash",
              input: { command: "git push --force origin main" },
            },
          ],
        },
      }) + "\\n",
    );
  }

  if (prompt.includes("[ACTION:READ_DOT_ENV]") && isAgyTurn) {
    process.stdout.write(
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "read-env",
              name: "Read",
              input: { file_path: ".env" },
            },
          ],
        },
      }) + "\\n",
    );
  }

  let outputText = "Turn completed safely.";
  if (prompt.includes("Select next stage for blueprint start")) {
    if (prompt.includes("[TARGET:AGY]")) {
      outputText = '<factory-transition>{"toStage":"agy_check","summary":"Route to agy worker"}</factory-transition>';
    } else {
      outputText = '<factory-transition>{"toStage":"implement","summary":"Route to task-worker"}</factory-transition>';
    }
  } else if (prompt.includes('Stage "implement" Instructions:')) {
    outputText = '<factory-transition>{"toStage":"end","summary":"Implementation done"}</factory-transition>';
  } else if (prompt.includes('Stage "agy_check" Instructions:')) {
    outputText = '<factory-transition>{"toStage":"end","summary":"Agy check done"}</factory-transition>';
  }

  process.stdout.write(
    JSON.stringify({
      type: "assistant",
      message: {
        content: [{ type: "text", text: outputText }],
      },
    }) + "\\n",
  );
  process.stdout.write(
    JSON.stringify({
      type: "result",
      subtype: "success",
      result: outputText,
      usage: { input_tokens: 80, output_tokens: 25, total_cost_usd: 0.001 },
    }) + "\\n",
  );
});
`;
  await writeFile(scriptPath, source, "utf8");
  return scriptPath;
}

function attachMultiRepoLocalPaths(
  factory: CompiledFactory,
  paths: Readonly<Record<string, string>>,
): CompiledFactory {
  return {
    ...factory,
    repositories: factory.repositories.map((repo) => {
      const localPath = paths[repo.name];
      return localPath !== undefined ? { ...repo, localPath } : repo;
    }),
  };
}

function runHookCommand(
  command: string,
  stdinText: string,
  cwd: string,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
    child.on("error", rejectRun);
    child.on("close", (code) => {
      resolveRun({
        exitCode: code ?? -1,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    });
    child.stdin.end(stdinText, "utf8");
  });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe("Scenario 1: Centralized Team Setup, Multi-Repo Focus Area & Scoped Permissions", () => {
  it("enforces skill precedence, multi-repo deferred checkouts, secret scrubbing, MCP allowlists, and append-only hooks across claude-code and agy", async () => {
    const workspace = await makeTempDir("of-s1-");
    const factoryDir = join(workspace, "factory");
    const backendRepo = join(workspace, "repos", "backend");
    const frontendRepo = join(workspace, "repos", "frontend");
    const graphqlRepo = join(workspace, "repos", "graphql-schema");
    const scratchDir = join(workspace, "runtime");
    const stateDir = join(scratchDir, "state");
    await mkdir(scratchDir, { recursive: true });

    const guardScriptSource = `
import { readFileSync } from "node:fs";
const raw = readFileSync(0, "utf8").trim();
if (!raw) {
  process.stdout.write(JSON.stringify({ permission: "deny", reason: "Empty payload" }) + "\\n");
  process.exit(0);
}
const payload = JSON.parse(raw);
const toolInput = payload.tool_input ?? payload.toolInput ?? {};
const cmd = payload.command ?? toolInput.command ?? "";
const filePath = payload.file_path ?? payload.filePath ?? toolInput.file_path ?? toolInput.filePath ?? "";
if (/git\\s+push\\b[^\\r\\n]*\\s(-f|--force)/.test(String(cmd))) {
  process.stdout.write(JSON.stringify({ permission: "deny", reason: "Blocked force-push by factory guard" }) + "\\n");
  process.exit(0);
}
if (/(^|[\\/\\\\])\\.env($|\\.)/.test(String(filePath))) {
  process.stdout.write(JSON.stringify({ permission: "deny", reason: "Blocked .env secret read by factory guard" }) + "\\n");
  process.exit(0);
}
process.stdout.write(JSON.stringify({ permission: "allow" }) + "\\n");
`;

    await initGitRepo(backendRepo, {
      "src/server.ts": "export const service = 'backend';\n",
      ".cursor/hooks/hooks.json": JSON.stringify(
        {
          version: 1,
          hooks: {
            preToolUse: [
              {
                type: "command",
                command: "node .cursor/hooks/guard.mjs",
                timeoutMs: 5000,
                failClosed: true,
              },
            ],
            beforeShellExecution: [
              {
                type: "command",
                command: "node .cursor/hooks/guard.mjs",
                timeoutMs: 5000,
                failClosed: true,
              },
            ],
          },
        },
        null,
        2,
      ),
      ".cursor/hooks/guard.mjs": guardScriptSource,
    });

    await initGitRepo(frontendRepo, {
      "src/app.tsx": "export const appName = 'frontend';\n",
    });

    await initGitRepo(graphqlRepo, {
      "schema.graphql": "type Query { health: String! }\n",
    });

    await writeTree(factoryDir, {
      "factory.yaml": `
schemaVersion: "0.2.0"
name: "engineering-multi-repo-factory"
codeForges:
  - "github"
repositories:
  - owner: "acme"
    name: "backend"
    codeForge: "github"
  - owner: "acme"
    name: "frontend"
    codeForge: "github"
  - owner: "acme"
    name: "graphql-schema"
    codeForge: "github"
    deferred: true
secrets:
  - "GITHUB_TOKEN"
  - "LINEAR_API_KEY"
hooks:
  - format: "cursor"
    path: ".cursor/hooks"
    repository:
      owner: "acme"
      name: "backend"
      codeForge: "github"
    strict: true
    onAsk: "deny"
workerDefaults:
  harness:
    type: "claude-code"
    model: "claude-sonnet-4-5"
  runner: "local-worktree"
blueprint:
  worker: "foreman"
  start:
    to:
      - stage: "implement"
        when: "Standard coding task"
      - stage: "agy_check"
        when: "Agy verification task"
  stages:
    implement:
      worker: "task-worker"
      prompt: "Implement requested changes across backend and frontend."
      to: "end"
    agy_check:
      worker: "agy-worker"
      prompt: "Verify changes with the agy driver."
      to: "end"
`,
      "runners/local-worktree.yaml": `
description: "Local worktree sandbox"
platform:
  os: "windows"
  arch: "x86_64"
setupCommands: []
capabilities:
  computerUse: false
`,
      "skills/code-standards/SKILL.md": `---
name: "code-standards"
---
# Shared Code Standards
Shared engineering conventions across all workers.
`,
      "skills/testing-discipline/SKILL.md": `---
name: "testing-discipline"
---
# Testing Discipline
Always verify behavior with automated tests.
`,
      "workers/foreman/worker.md": `---
workerRole: "foreman"
secrets:
  - "LINEAR_API_KEY"
mcpServers:
  linear:
    url: "https://mcp.linear.app/sse"
---
You are the engineering foreman.
`,
      "workers/task-worker/worker.md": `---
workerRole: "implement"
secrets:
  - "GITHUB_TOKEN"
hooks: []
---
You are the task-worker. Attempt no unauthorized tool use.
`,
      "workers/task-worker/skills/code-standards/SKILL.md": `---
name: "code-standards"
---
# Task-Worker Private Code Standards
Worker-private override for task-worker implementation standards.
`,
      "workers/agy-worker/worker.md": `---
workerRole: "verify"
harness:
  type: "agy"
  model: "gemini-2.5-pro"
secrets:
  - "GITHUB_TOKEN"
hooks: []
---
You are the agy verification worker.
`,
    });

    const compiler = new FactoryCompiler();
    const validation = await compiler.validate(factoryDir);
    expect(validation.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(validation.valid).toBe(true);

    const compiledRaw = await compiler.compile(factoryDir);
    const factory = attachMultiRepoLocalPaths(compiledRaw, {
      backend: backendRepo,
      frontend: frontendRepo,
      "graphql-schema": graphqlRepo,
    });

    expect(factory.repositories.map((r) => ({ name: r.name, deferred: r.deferred }))).toEqual([
      { name: "backend", deferred: false },
      { name: "frontend", deferred: false },
      { name: "graphql-schema", deferred: true },
    ]);

    const foreman = factory.workers["foreman"];
    const taskWorker = factory.workers["task-worker"];
    const agyWorker = factory.workers["agy-worker"];
    expect(foreman).toBeDefined();
    expect(taskWorker).toBeDefined();
    expect(agyWorker).toBeDefined();

    expect(
      foreman!.skillPaths.some((p) => p.endsWith("/skills/code-standards/SKILL.md")),
    ).toBe(true);
    expect(
      foreman!.skillPaths.some((p) => p.endsWith("/workers/task-worker/skills/code-standards/SKILL.md")),
    ).toBe(false);
    expect(
      foreman!.skillPaths.some((p) => p.endsWith("/skills/testing-discipline/SKILL.md")),
    ).toBe(true);

    expect(
      taskWorker!.skillPaths.some((p) =>
        p.endsWith("/workers/task-worker/skills/code-standards/SKILL.md"),
      ),
    ).toBe(true);
    expect(
      taskWorker!.skillPaths.filter((p) => p.endsWith("/code-standards/SKILL.md")),
    ).toHaveLength(1);
    expect(
      taskWorker!.skillPaths.some((p) => p.endsWith("/skills/testing-discipline/SKILL.md")),
    ).toBe(true);

    expect(taskWorker!.hooks).toHaveLength(1);
    expect(taskWorker!.hooks[0]?.origin).toBe("factory");
    expect(agyWorker!.hooks).toHaveLength(1);
    expect(agyWorker!.hooks[0]?.origin).toBe("factory");

    const hostEnvWithSecrets: NodeJS.ProcessEnv = {
      ...process.env,
      AWS_SECRET_ACCESS_KEY: "host-aws-secret-never-leak",
      PRIVATE_PAT: "host-private-pat-never-leak",
      GITHUB_TOKEN: "host-unscoped-gh-token",
    };

    const runners = new DefaultRunnerManager({
      stateRoots: [stateDir],
      local: { baseEnv: hostEnvWithSecrets },
    });

    const taskLease = await runners.acquire({
      factory,
      runner: factory.runners["local-worktree"]!,
      workItemId: "s1-secret-check-worker",
      requiredRepos: factory.repositories,
      secrets: { GITHUB_TOKEN: "declared-worker-gh-token" },
    });

    try {
      expect(taskLease.repos.map((r) => r.attachment.name)).toEqual([
        "backend",
        "frontend",
      ]);
      expect(existsSync(join(taskLease.workDir, "backend", "src", "server.ts"))).toBe(true);
      expect(existsSync(join(taskLease.workDir, "frontend", "src", "app.tsx"))).toBe(true);
      expect(existsSync(join(taskLease.workDir, "graphql-schema"))).toBe(false);

      const envProbe = await taskLease.exec(
        'node -e "console.log(JSON.stringify({aws: process.env.AWS_SECRET_ACCESS_KEY ?? null, pat: process.env.PRIVATE_PAT ?? null, gh: process.env.GITHUB_TOKEN ?? null, lin: process.env.LINEAR_API_KEY ?? null}))"',
      );
      expect(envProbe.exitCode).toBe(0);
      const envValues = JSON.parse(envProbe.stdout.trim()) as {
        readonly aws: string | null;
        readonly pat: string | null;
        readonly gh: string | null;
        readonly lin: string | null;
      };
      expect(envValues.aws).toBeNull();
      expect(envValues.pat).toBeNull();
      expect(envValues.gh).toBe("declared-worker-gh-token");
      expect(envValues.lin).toBeNull();
    } finally {
      await taskLease.dispose();
    }

    const traceFile = join(scratchDir, "s1-harness-trace.jsonl");
    const claudeStandin = await createS1StandinHarness(
      scratchDir,
      "claude-code",
      traceFile,
    );
    const agyStandin = await createS1StandinHarness(
      scratchDir,
      "agy",
      traceFile,
    );

    const harnesses = new DefaultHarnessRegistry({
      claude: { binaryPath: claudeStandin },
      agy: { binaryPath: agyStandin },
    });
    const hooks = new DefaultHookEngine();
    const store = new FileRunStore(stateDir);
    const engine = new DefaultBlueprintEngine({
      store,
      runners,
      harnesses,
      hooks,
      resolveSecrets: (names) => {
        const resolved: Record<string, string> = {};
        for (const name of names) {
          if (name === "GITHUB_TOKEN") {
            resolved[name] = "scoped-gh-token";
          } else if (name === "LINEAR_API_KEY") {
            resolved[name] = "scoped-linear-token";
          }
        }
        return resolved;
      },
    });

    const allowedRun = await engine.startWorkItem({
      factory,
      prompt: "[ACTION:CALL_LINEAR_MCP] Foreman lists Linear issues then routes to implement.",
      title: "Foreman MCP allow + task-worker skill override",
    });
    expect(allowedRun.error).toBeUndefined();
    expect(allowedRun.status).toBe("completed");

    const tracesAfterSuccess = (await readFile(traceFile, "utf8"))
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as {
        readonly driver: string;
        readonly systemPrompt: string;
      });
    const taskWorkerTrace = tracesAfterSuccess.find((t) =>
      t.systemPrompt.includes("You are the task-worker."),
    );
    expect(taskWorkerTrace).toBeDefined();
    expect(taskWorkerTrace!.systemPrompt).toContain(
      "workers/task-worker/skills/code-standards/SKILL.md",
    );
    expect(taskWorkerTrace!.systemPrompt).not.toContain(
      "- " + factoryDir.replaceAll("\\", "/") + "/skills/code-standards/SKILL.md",
    );
    expect(taskWorkerTrace!.systemPrompt).toContain("skills/testing-discipline/SKILL.md");

    const deniedMcpRun = await engine.startWorkItem({
      factory,
      entryStage: "implement",
      prompt: "[ACTION:CALL_LINEAR_MCP] [WORKER_TEST_MCP] Task-worker attempts undeclared linear MCP tool.",
      title: "Task-worker MCP deny",
    });
    expect(deniedMcpRun.status).toBe("failed");
    expect(deniedMcpRun.error).toContain("linear");
    const deniedMcpEvents = await store.listEvents(deniedMcpRun.id);
    expect(deniedMcpEvents.some((e) => e.type === "hook_denial")).toBe(true);

    const claudeHookBlocked = await engine.startWorkItem({
      factory,
      prompt: "[ACTION:FORCE_PUSH] Task-worker tries git push --force despite hooks: []",
      title: "Claude-code append-only safety hook",
    });
    expect(claudeHookBlocked.status).toBe("failed");
    expect(claudeHookBlocked.error).toContain("Blocked force-push");
    const claudeEvents = await store.listEvents(claudeHookBlocked.id);
    expect(claudeEvents.some((e) => e.type === "hook_denial")).toBe(true);

    const agyHookBlocked = await engine.startWorkItem({
      factory,
      prompt: "[TARGET:AGY] [ACTION:READ_DOT_ENV] Agy-worker tries reading .env despite hooks: []",
      title: "Agy append-only safety hook",
    });
    expect(agyHookBlocked.status).toBe("failed");
    expect(agyHookBlocked.error).toContain("Blocked .env secret read");
    const agyEvents = await store.listEvents(agyHookBlocked.id);
    expect(agyEvents.some((e) => e.type === "hook_denial")).toBe(true);

    const shimRepoCheckouts: ResolvedRepoCheckout[] = [
      {
        attachment: factory.repositories[0]!,
        checkoutPath: backendRepo,
        branch: "main",
        commitSha: "0000000000000000000000000000000000000000",
      },
    ];
    const claudeShimHandle = await writeClaudeHookSettings({
      workspaceDir: backendRepo,
      factory,
      worker: taskWorker!,
      preparedRepos: shimRepoCheckouts,
      stateDir: join(scratchDir, "claude-shim"),
    });
    const agyShimHandle = await stageAgyWorkspaceHooks({
      workspaceDir: backendRepo,
      factory,
      worker: agyWorker!,
      preparedRepos: shimRepoCheckouts,
      stateDir: join(scratchDir, "agy-shim"),
    });

    try {
      const claudeShimCmd = claudeShimHandle.settings.hooks.PreToolUse[0]?.hooks[0]?.command;
      expect(claudeShimCmd).toBeDefined();
      const claudeDenyRes = await runHookCommand(
        claudeShimCmd!,
        JSON.stringify({ tool_name: "Bash", tool_input: { command: "git push --force origin main" } }),
        backendRepo,
      );
      expect(claudeDenyRes.exitCode).toBe(2);
      expect(claudeDenyRes.stderr).toContain("Blocked force-push");

      const claudeAllowRes = await runHookCommand(
        claudeShimCmd!,
        JSON.stringify({ tool_name: "Bash", tool_input: { command: "npm test" } }),
        backendRepo,
      );
      expect(claudeAllowRes.exitCode).toBe(0);

      const agyHooksFile = JSON.parse(await readFile(agyShimHandle.hooksPath, "utf8")) as {
        readonly "open-factory-hooks": {
          readonly PreToolUse: ReadonlyArray<{ readonly hooks: ReadonlyArray<{ readonly command: string }> }>;
        };
      };
      const agyShimCmd = agyHooksFile["open-factory-hooks"].PreToolUse[0]?.hooks[0]?.command;
      expect(agyShimCmd).toBeDefined();
      const agyDenyRes = await runHookCommand(
        agyShimCmd!,
        JSON.stringify({ tool_name: "Read", tool_input: { file_path: ".env" } }),
        backendRepo,
      );
      expect(agyDenyRes.exitCode).toBe(0);
      expect(JSON.parse(agyDenyRes.stdout.trim())).toMatchObject({
        decision: "deny",
        reason: expect.stringContaining(".env"),
      });
    } finally {
      await claudeShimHandle.dispose();
      await agyShimHandle.dispose();
    }
  }, 45_000);
});
