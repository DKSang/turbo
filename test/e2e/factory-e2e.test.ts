import { execFile } from "node:child_process";
import { createHmac } from "node:crypto";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  AzureDevOpsForgeAdapter,
  DefaultAutomationRouter,
  DefaultBenchmarkRunner,
  DefaultBlueprintEngine,
  DefaultCronScheduler,
  DefaultFactoryApiServer,
  DefaultForgeRegistry,
  DefaultHarnessRegistry,
  DefaultHookEngine,
  DefaultRunnerManager,
  DefaultScorerEngine,
  DefaultWebhookIngress,
  FactoryCompiler,
  FileRunStore,
  GitHubForgeAdapter,
  formatBenchmarkReportMarkdown,
  runCli,
  type CompiledFactory,
  type ResolvedRepoCheckout,
} from "../../src/index.js";

const execFileAsync = promisify(execFile);
const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "..", "..");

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

async function createSelfHostedTempRepo(prefix: string): Promise<{
  readonly repoDir: string;
  readonly commitSha: string;
}> {
  const repoDir = await makeTempDir(prefix);

  await runGit(repoDir, ["init", "-b", "main"]);
  await runGit(repoDir, ["config", "user.name", "Factory E2E"]);
  await runGit(repoDir, ["config", "user.email", "factory-e2e@example.com"]);

  const dirsToCopy = [
    ".cursor",
    "components",
    "workers",
    "skills",
    "automations",
    "webhooks",
    "scorers",
    "benchmarks",
  ];
  for (const dirName of dirsToCopy) {
    await cp(join(REPO_ROOT, dirName), join(repoDir, dirName), {
      recursive: true,
    });
  }
  await cp(join(REPO_ROOT, "factory.yaml"), join(repoDir, "factory.yaml"));
  await mkdir(join(repoDir, "runners"), { recursive: true });
  await writeFile(
    join(repoDir, "runners", "local-worktree.yaml"),
    [
      'description: "Temp E2E local worktree runner"',
      "platform:",
      '  os: "windows"',
      '  arch: "x86_64"',
      "setupCommands: []",
      "capabilities:",
      "  computerUse: false",
      "",
    ].join("\n"),
    "utf8",
  );
  await cp(
    join(REPO_ROOT, "runners", "linux-docker.yaml"),
    join(repoDir, "runners", "linux-docker.yaml"),
  );

  await writeFile(
    join(repoDir, "README.md"),
    "# Temp E2E Factory Repo\n",
    "utf8",
  );

  await runGit(repoDir, ["add", "."]);
  await runGit(repoDir, ["commit", "-m", "chore: seed self-hosting factory"]);
  const commitSha = await runGit(repoDir, ["rev-parse", "HEAD"]);

  await writeFile(
    join(repoDir, "benchmarks", "core-eval", "tasks", "hook-safety-fix.yaml"),
    [
      'title: "Enforce fail-closed .env access in Cursor pre-tool hook"',
      'prompt: "Verify that .cursor/hooks/guard.mjs denies reading .env secrets and force-push commands while permitting normal test commands."',
      'successCriteria: "Hook denies git push --force and .env reads, allows npm test, and passes unit + typecheck verification."',
      "tags:",
      '  - "hooks"',
      '  - "security"',
      "startingRepoRefs:",
      `  - "github:open-factory/turbo@${commitSha}"`,
      "",
    ].join("\n"),
    "utf8",
  );
  await runGit(repoDir, ["add", "benchmarks/core-eval/tasks/hook-safety-fix.yaml"]);
  await runGit(repoDir, ["commit", "-m", "chore: pin benchmark task sha"]);
  const pinnedSha = await runGit(repoDir, ["rev-parse", "HEAD"]);

  await writeFile(
    join(repoDir, "benchmarks", "core-eval", "tasks", "hook-safety-fix.yaml"),
    [
      'title: "Enforce fail-closed .env access in Cursor pre-tool hook"',
      'prompt: "Verify that .cursor/hooks/guard.mjs denies reading .env secrets and force-push commands while permitting normal test commands."',
      'successCriteria: "Hook denies git push --force and .env reads, allows npm test, and passes unit + typecheck verification."',
      "tags:",
      '  - "hooks"',
      '  - "security"',
      "startingRepoRefs:",
      `  - "github:open-factory/turbo@${pinnedSha}"`,
      "",
    ].join("\n"),
    "utf8",
  );
  await runGit(repoDir, ["add", "benchmarks/core-eval/tasks/hook-safety-fix.yaml"]);
  await runGit(repoDir, ["commit", "-m", "chore: finalize benchmark sha"]);
  const finalSha = await runGit(repoDir, ["rev-parse", "HEAD"]);

  return { repoDir, commitSha: finalSha };
}

function attachLocalPath(
  factory: CompiledFactory,
  localRepoDir: string,
  adoRepoDir?: string,
): CompiledFactory {
  return {
    ...factory,
    repositories: factory.repositories.map((repo) => {
      if (repo.owner === "open-factory" && repo.name === "turbo") {
        return { ...repo, localPath: localRepoDir };
      }
      if (
        adoRepoDir !== undefined &&
        repo.owner === "open-factory" &&
        repo.name === "turbo-enterprise"
      ) {
        return { ...repo, localPath: adoRepoDir };
      }
      return repo;
    }),
  };
}

async function createStandinHarnessScript(
  dir: string,
  driverName: "claude-code" | "agy",
  traceFile: string,
  stateFile: string,
): Promise<string> {
  const scriptPath = join(dir, `standin-${driverName}.mjs`);
  const source = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const TRACE_FILE = ${JSON.stringify(traceFile)};
const STATE_FILE = ${JSON.stringify(stateFile)};
const DRIVER = ${JSON.stringify(driverName)};

function readCounters() {
  if (!existsSync(STATE_FILE)) {
    return {};
  }
  return JSON.parse(readFileSync(STATE_FILE, "utf8"));
}

function writeCounters(next) {
  writeFileSync(STATE_FILE, JSON.stringify(next), "utf8");
}

function nextCount(key) {
  const counters = readCounters();
  const value = (counters[key] ?? 0) + 1;
  counters[key] = value;
  writeCounters(counters);
  return value;
}

let rawStdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  rawStdin += chunk;
});
process.stdin.on("end", () => {
  const args = process.argv.slice(2);
  const resumeIdx = args.indexOf("--resume");
  const resumedId = resumeIdx >= 0 ? args[resumeIdx + 1] : undefined;
  const modelIdx = args.indexOf("--model");
  const model = modelIdx >= 0 ? args[modelIdx + 1] : "unknown";

  let prompt = rawStdin;
  if (DRIVER === "agy") {
    try {
      const parsed = JSON.parse(rawStdin);
      if (typeof parsed.prompt === "string") {
        prompt = parsed.prompt;
      }
    } catch {
      prompt = rawStdin;
    }
  }

  const sessionId = resumedId ?? (DRIVER + "-sess-" + nextCount("session"));

  appendFileSync(
    TRACE_FILE,
    JSON.stringify({
      driver: DRIVER,
      model,
      sessionId,
      resumeSession: resumedId !== undefined,
      promptPreview: prompt.slice(0, 140),
    }) + "\\n",
    "utf8",
  );

  let outputText = "Completed turn.";
  let includeSafeToolUse = false;

  if (prompt.includes("Respond with strictly one JSON object:")) {
    if (prompt.includes("Handoff Quality")) {
      outputText = JSON.stringify({
        label: "excellent",
        rationale: "Handoff gate answered and verification recorded.",
      });
    } else if (prompt.includes("Stage Discipline")) {
      outputText = JSON.stringify({
        label: "pass",
        rationale: "All stages stayed within bounds.",
      });
    } else {
      outputText = JSON.stringify({
        label: "pass",
        rationale: "Benchmark success criteria satisfied.",
      });
    }
  } else if (prompt.includes('Select next stage for blueprint start')) {
    outputText = '<factory-transition>{"toStage":"research","summary":"Verify static behavior before changing code"}</factory-transition>';
  } else if (prompt.includes('Stage "research" Instructions:')) {
    outputText = '<factory-transition>{"toStage":"work","summary":"Research confirmed change is needed","outputs":{"outcome":"needs_worker"}}</factory-transition>';
  } else if (prompt.includes('Select next stage for scope "work" start')) {
    outputText = '<factory-transition>{"toStage":"triage","summary":"Start in triage"}</factory-transition>';
  } else if (prompt.includes('Stage "triage" Instructions:')) {
    outputText = '<factory-transition>{"toStage":"implement","summary":"Triaged issue; proceed to implement","outputs":{"goal":"change","next":"implement"}}</factory-transition>';
  } else if (prompt.includes('Stage "implement" Instructions:')) {
    includeSafeToolUse = true;
    const n = nextCount("implement:" + process.cwd());
    outputText =
      n === 1
        ? '<factory-transition>{"toStage":"review","summary":"First implementation pass","outputs":{"review_decision":"review","security_surface":"none"}}</factory-transition>'
        : '<factory-transition>{"toStage":"review","summary":"Revision addressed review feedback","outputs":{"review_decision":"review","security_surface":"none"}}</factory-transition>';
  } else if (prompt.includes('Stage "review" Instructions:')) {
    const n = nextCount("review:" + process.cwd());
    outputText =
      n === 1
        ? '<factory-transition>{"toStage":"implement","summary":"Request test assertion fix","outputs":{"verdict":"revision_needed"}}</factory-transition>'
        : '<factory-transition>{"toStage":"end","summary":"Review accepted; PR delivered","outputs":{"verdict":"accepted"}}</factory-transition>';
  } else if (prompt.includes('Gate "handoff" on stage "work" answered.')) {
    outputText = '<factory-transition>{"toStage":"end","summary":"PR merged by operator"}</factory-transition>';
  } else if (prompt.includes('Stage "nightly_qa" Instructions:')) {
    outputText = "Nightly QA smoke suite green.";
  }

  process.stdout.write(
    JSON.stringify({ type: "system", subtype: "init", session_id: sessionId }) + "\\n",
  );
  if (includeSafeToolUse) {
    process.stdout.write(
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: "tool-1", name: "Bash", input: { command: "npm test" } },
          ],
        },
      }) + "\\n",
    );
    process.stdout.write(
      JSON.stringify({
        type: "user",
        message: {
          content: [
            { type: "tool_result", tool_use_id: "tool-1", content: "Tests passed" },
          ],
        },
      }) + "\\n",
    );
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
      usage: {
        input_tokens: 120,
        output_tokens: 45,
        total_cost_usd: 0.0025,
      },
    }) + "\\n",
  );
});
`;
  await writeFile(scriptPath, source, "utf8");
  return scriptPath;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

function writeJsonResponse(
  res: ServerResponse,
  status: number,
  body: unknown,
): void {
  const serialized = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(serialized, "utf8"),
  });
  res.end(serialized);
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe("Open Factory Runtime v0.2.0 E2E", () => {
  it("validates the repository root self-hosting factory.yaml via FactoryCompiler and real CLI subprocess", async () => {
    const compiler = new FactoryCompiler();
    const validation = await compiler.validate(REPO_ROOT);

    expect(validation.valid).toBe(true);
    expect(validation.diagnostics.filter((d) => d.severity === "error")).toHaveLength(0);
    expect(validation.value?.name).toBe("turbo-open-factory");
    expect(validation.value?.blueprint?.stages["nightly_qa"]).toBeDefined();

    const { stdout } = await execFileAsync(
      "node",
      [join(REPO_ROOT, "dist", "cli", "bin.js"), "validate", ".", "--json"],
      { cwd: REPO_ROOT },
    );
    const parsed = JSON.parse(stdout) as {
      readonly valid: boolean;
      readonly factoryName: string;
      readonly counts: {
        readonly stages: number;
        readonly workers: number;
        readonly runners: number;
        readonly hooks: number;
        readonly automations: number;
        readonly webhooks: number;
        readonly scorers: number;
        readonly benchmarks: number;
      };
      readonly diagnostics: readonly unknown[];
    };

    expect(parsed.valid).toBe(true);
    expect(parsed.factoryName).toBe("turbo-open-factory");
    expect(parsed.counts).toEqual({
      stages: 8,
      workers: 5,
      runners: 2,
      hooks: 6,
      automations: 4,
      webhooks: 4,
      scorers: 2,
      benchmarks: 2,
    });
    expect(parsed.diagnostics).toHaveLength(0);
  });

  it("enforces .cursor/hooks/guard.mjs and scoped MCP allowlists via DefaultHookEngine", async () => {
    const compiler = new FactoryCompiler();
    const compiled = await compiler.compile(REPO_ROOT);
    const taskWorker = compiled.workers["task-worker"];
    expect(taskWorker).toBeDefined();
    const primaryRepo = compiled.repositories.find(
      (repo) => repo.owner === "open-factory" && repo.name === "turbo",
    );
    expect(primaryRepo).toBeDefined();

    const preparedRepos: ResolvedRepoCheckout[] = [
      {
        attachment: primaryRepo!,
        checkoutPath: REPO_ROOT,
        branch: "v2/warp-factory",
        commitSha: "6f1d93ec5fde60a6b066808b516bf4f11ed9b9d8",
      },
    ];

    const hookEngine = new DefaultHookEngine();
    const session = await hookEngine.prepare({
      factory: compiled,
      worker: taskWorker!,
      workItemId: "wi-hook-check",
      sessionId: "sess-hook-check",
      workspaceDir: REPO_ROOT,
      preparedRepos,
    });

    try {
      const forcePushVerdict = await session.evaluate({
        event: "BeforeShellExecution",
        command: "git push --force origin main",
        cwd: REPO_ROOT,
        sessionId: "sess-hook-check",
        workItemId: "wi-hook-check",
      });
      expect(forcePushVerdict.decision).toBe("deny");
      expect(forcePushVerdict.reason).toContain("force-push");

      const envReadVerdict = await session.evaluate({
        event: "PreToolUse",
        toolName: "Read",
        toolInput: { file_path: ".env" },
        filePath: ".env",
        cwd: REPO_ROOT,
        sessionId: "sess-hook-check",
        workItemId: "wi-hook-check",
      });
      expect(envReadVerdict.decision).toBe("deny");
      expect(envReadVerdict.reason).toContain(".env");

      const safeCommandVerdict = await session.evaluate({
        event: "BeforeShellExecution",
        command: "npm test",
        cwd: REPO_ROOT,
        sessionId: "sess-hook-check",
        workItemId: "wi-hook-check",
      });
      expect(safeCommandVerdict.decision).toBe("allow");

      const undeclaredMcpVerdict = await session.evaluate({
        event: "PreToolUse",
        toolName: "mcp__undeclared__query",
        toolInput: { query: "SELECT 1" },
        cwd: REPO_ROOT,
        sessionId: "sess-hook-check",
        workItemId: "wi-hook-check",
      });
      expect(undeclaredMcpVerdict.decision).toBe("deny");

      const report = session.getReport();
      expect(report.denials.length).toBe(3);
      expect(report.failures).toHaveLength(0);
    } finally {
      await session.dispose();
    }
  });

  it("executes a full multi-stage warp/core run with warm session, HTTP gate resume, token usage, and ScorerEngine evaluation", async () => {
    const { repoDir } = await createSelfHostedTempRepo("of-e2e-repo-");
    const scratchDir = await makeTempDir("of-e2e-runtime-");
    const stateDir = join(scratchDir, "state");
    const traceFile = join(scratchDir, "harness-trace.jsonl");
    const counterFile = join(scratchDir, "harness-counters.json");

    const claudeStandin = await createStandinHarnessScript(
      scratchDir,
      "claude-code",
      traceFile,
      counterFile,
    );
    const agyStandin = await createStandinHarnessScript(
      scratchDir,
      "agy",
      traceFile,
      counterFile,
    );

    const compiler = new FactoryCompiler();
    const compiledRaw = await compiler.compile(repoDir);
    const factory = attachLocalPath(compiledRaw, repoDir);

    const hooks = new DefaultHookEngine();
    const runners = new DefaultRunnerManager({ stateRoots: [stateDir] });
    const harnesses = new DefaultHarnessRegistry({
      claude: { binaryPath: claudeStandin },
      agy: { binaryPath: agyStandin },
    });
    const store = new FileRunStore(stateDir);
    const engine = new DefaultBlueprintEngine({
      store,
      runners,
      harnesses,
      hooks,
    });
    const automationRouter = new DefaultAutomationRouter({ engine, store });
    const webhookIngress = new DefaultWebhookIngress({
      resolveSecret: () => undefined,
    });
    const apiServer = new DefaultFactoryApiServer({
      factory,
      store,
      engine,
      webhookIngress,
      automationRouter,
      port: 0,
    });

    const serverAddr = await apiServer.start();
    try {
      const paused = await engine.startWorkItem({
        factory,
        prompt: "Fix pre-tool hook guard and verify with tests.",
        title: "E2E multi-stage run",
      });

      expect(paused.status).toBe("waiting_human");
      expect(paused.currentStage).toBe("work");
      expect(paused.openGateId).toBeDefined();

      const resumeRes = await fetch(
        `${serverAddr.url}/api/v1/work-items/${encodeURIComponent(paused.id)}/gates/${encodeURIComponent(paused.openGateId!)}/resume`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            answer: "merged",
            answeredBy: "operator",
          }),
        },
      );
      expect(resumeRes.status).toBe(200);
      const completed = (await resumeRes.json()) as {
        readonly id: string;
        readonly status: string;
        readonly openGateId?: string;
      };
      expect(completed.status).toBe("completed");
      expect(completed.openGateId).toBeUndefined();

      const events = await store.listEvents(paused.id);
      const enteredStages = events
        .filter((e) => e.type === "stage_entered")
        .map((e) => e.stageName);
      expect(enteredStages).toEqual([
        "research",
        "work",
        "triage",
        "implement",
        "review",
        "implement",
        "review",
      ]);

      const runs = await store.listWorkerRuns(paused.id);
      const foremanRun = runs.find((r) => r.workerName === "foreman");
      const researcherRun = runs.find((r) => r.workerName === "researcher");
      const taskWorkerRuns = runs.filter((r) => r.workerName === "task-worker");
      expect(foremanRun).toBeDefined();
      expect(researcherRun?.parentRunId).toBe(foremanRun?.runId);
      expect(taskWorkerRuns).toHaveLength(1);
      expect(taskWorkerRuns[0]?.parentRunId).toBe(foremanRun?.runId);
      expect(taskWorkerRuns[0]?.usage?.inputTokens).toBeGreaterThan(0);
      expect(taskWorkerRuns[0]?.usage?.outputTokens).toBeGreaterThan(0);

      const taskWorkerTurnEvents = events.filter(
        (e) =>
          e.type === "worker_turn_completed" &&
          e.workerName === "task-worker",
      );
      expect(taskWorkerTurnEvents.length).toBeGreaterThanOrEqual(6);
      expect(taskWorkerTurnEvents[0]?.payload["resumeSession"]).toBe(false);
      expect(
        taskWorkerTurnEvents
          .slice(1)
          .every((e) => e.payload["resumeSession"] === true),
      ).toBe(true);

      const traceLines = (await readFile(traceFile, "utf8"))
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as {
          readonly driver: string;
          readonly sessionId: string;
          readonly resumeSession: boolean;
          readonly promptPreview: string;
        });
      const taskWorkerTraces = traceLines.filter(
        (t) => t.sessionId === taskWorkerRuns[0]?.sessionId,
      );
      expect(taskWorkerTraces.length).toBeGreaterThanOrEqual(6);
      expect(taskWorkerTraces[0]?.resumeSession).toBe(false);
      expect(
        taskWorkerTraces.slice(1).every((t) => t.resumeSession === true),
      ).toBe(true);
      expect(
        traceLines.some(
          (t) =>
            !t.resumeSession &&
            t.promptPreview.includes('Select next stage for scope "work" start'),
        ),
      ).toBe(true);

      const completedRecord = await store.getWorkItem(paused.id);
      expect(completedRecord).toBeDefined();

      const scorerEngine = new DefaultScorerEngine({
        store,
        harnesses,
        runners,
      });
      const scores = await scorerEngine.evaluateEligible({
        factory,
        workItem: completedRecord!,
      });
      expect(scores).toHaveLength(2);
      expect(scores.every((s) => s.passed)).toBe(true);

      const metrics = await store.getMetricsSummary();
      expect(metrics.totalWorkItems).toBe(1);
      expect(metrics.byStatus.completed).toBe(1);
      expect(metrics.openGates).toBe(0);
      expect(metrics.totalInputTokens).toBeGreaterThan(0);
      expect(metrics.mergedPullRequests).toBe(1);
      expect(metrics.costPerMergedPrUsd).toBeCloseTo(metrics.totalCostUsd);
    } finally {
      await apiServer.stop();
    }
  }, 30_000);

  it("handles signed GitHub/ADO webhooks, UTC cron nightly_qa dispatch, forge PRs, and 40-char SHA benchmark comparison", async () => {
    const { repoDir, commitSha } = await createSelfHostedTempRepo("of-e2e-plat-");
    const adoRepoDir = await makeTempDir("of-e2e-ado-repo-");
    await runGit(adoRepoDir, ["init", "-b", "main"]);
    await runGit(adoRepoDir, ["config", "user.name", "Factory E2E"]);
    await runGit(adoRepoDir, ["config", "user.email", "factory-e2e@example.com"]);
    await writeFile(join(adoRepoDir, "README.md"), "# ADO Enterprise Repo\n", "utf8");
    await runGit(adoRepoDir, ["add", "."]);
    await runGit(adoRepoDir, ["commit", "-m", "chore: init ado repo"]);

    const scratchDir = await makeTempDir("of-e2e-plat-rt-");
    const stateDir = join(scratchDir, "state");
    const traceFile = join(scratchDir, "harness-trace.jsonl");
    const counterFile = join(scratchDir, "harness-counters.json");

    const claudeStandin = await createStandinHarnessScript(
      scratchDir,
      "claude-code",
      traceFile,
      counterFile,
    );
    const agyStandin = await createStandinHarnessScript(
      scratchDir,
      "agy",
      traceFile,
      counterFile,
    );

    const compiler = new FactoryCompiler();
    const compiledRaw = await compiler.compile(repoDir);
    const factory = attachLocalPath(compiledRaw, repoDir, adoRepoDir);

    const hooks = new DefaultHookEngine();
    const runners = new DefaultRunnerManager({ stateRoots: [stateDir] });
    const harnesses = new DefaultHarnessRegistry({
      claude: { binaryPath: claudeStandin },
      agy: { binaryPath: agyStandin },
    });
    const store = new FileRunStore(stateDir);
    const engine = new DefaultBlueprintEngine({
      store,
      runners,
      harnesses,
      hooks,
    });
    const automationRouter = new DefaultAutomationRouter({ engine, store });
    const cronScheduler = new DefaultCronScheduler({
      router: automationRouter,
      pollIntervalMs: 0,
    });

    const ghSecret = "e2e-github-webhook-secret";
    const adoSecret = "e2e-ado-webhook-secret";
    const webhookIngress = new DefaultWebhookIngress({
      resolveSecret: (name) => {
        if (name === "GITHUB_WEBHOOK_SECRET") {
          return ghSecret;
        }
        if (name === "ADO_WEBHOOK_SECRET") {
          return adoSecret;
        }
        return undefined;
      },
    });
    const apiServer = new DefaultFactoryApiServer({
      factory,
      store,
      engine,
      webhookIngress,
      automationRouter,
      port: 0,
    });

    const ghRequests: { readonly method: string; readonly url: string }[] = [];
    const adoRequests: { readonly method: string; readonly url: string }[] = [];

    const ghMockServer = createServer(async (req, res) => {
      const url = req.url ?? "/";
      const method = req.method ?? "GET";
      ghRequests.push({ method, url });
      if (method === "GET" && url.includes("/pulls?")) {
        writeJsonResponse(res, 200, []);
        return;
      }
      if (method === "POST" && url.endsWith("/pulls")) {
        const body = await readJsonBody(req);
        writeJsonResponse(res, 201, {
          id: 9001,
          number: 42,
          html_url: "https://github.com/open-factory/turbo/pull/42",
          title: body["title"],
          state: "open",
          head: { ref: body["head"], sha: commitSha },
          base: { ref: body["base"] },
        });
        return;
      }
      if (method === "PUT" && url.endsWith("/pulls/42/merge")) {
        writeJsonResponse(res, 200, {
          sha: commitSha,
          merged: true,
          message: "Pull Request successfully merged",
        });
        return;
      }
      writeJsonResponse(res, 404, { message: "Not found" });
    });

    const adoMockServer = createServer(async (req, res) => {
      const url = req.url ?? "/";
      const method = req.method ?? "GET";
      adoRequests.push({ method, url });
      if (method === "GET" && url.includes("/pullrequests?")) {
        writeJsonResponse(res, 200, { value: [] });
        return;
      }
      if (method === "POST" && url.includes("/pullrequests")) {
        const body = await readJsonBody(req);
        writeJsonResponse(res, 201, {
          pullRequestId: 77,
          url: "https://dev.azure.com/open-factory/core-proj/_git/turbo-enterprise/pullrequest/77",
          title: body["title"],
          status: "active",
          sourceRefName: body["sourceRefName"],
          targetRefName: body["targetRefName"],
          lastMergeSourceCommit: { commitId: commitSha },
        });
        return;
      }
      if (method === "GET" && url.includes("/pullrequests/77?")) {
        writeJsonResponse(res, 200, {
          pullRequestId: 77,
          title: "feat(e2e): ado pr",
          status: "active",
          lastMergeSourceCommit: { commitId: commitSha },
        });
        return;
      }
      if (method === "PATCH" && url.includes("/pullrequests/77?")) {
        writeJsonResponse(res, 200, {
          pullRequestId: 77,
          title: "feat(e2e): ado pr",
          status: "completed",
          lastMergeSourceCommit: { commitId: commitSha },
          lastMergeCommit: { commitId: commitSha },
        });
        return;
      }
      writeJsonResponse(res, 404, { message: "Not found" });
    });

    await new Promise<void>((resolveListen) => {
      ghMockServer.listen(0, "127.0.0.1", () => resolveListen());
    });
    await new Promise<void>((resolveListen) => {
      adoMockServer.listen(0, "127.0.0.1", () => resolveListen());
    });

    const ghAddr = ghMockServer.address() as { readonly port: number };
    const adoAddr = adoMockServer.address() as { readonly port: number };
    const serverAddr = await apiServer.start();

    try {
      const ghPayload = JSON.stringify({
        action: "opened",
        issue: { number: 12, title: "Webhook issue" },
      });
      const ghSig = `sha256=${createHmac("sha256", ghSecret).update(ghPayload).digest("hex")}`;
      const ghRes = await fetch(`${serverAddr.url}/webhooks/github-events`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-delivery": "gh-deliv-1",
          "x-hub-signature-256": ghSig,
        },
        body: ghPayload,
      });
      expect(ghRes.status).toBe(202);
      const ghJson = (await ghRes.json()) as {
        readonly ok: boolean;
        readonly dispatchedWorkItemIds: readonly string[];
      };
      expect(ghJson.ok).toBe(true);
      expect(ghJson.dispatchedWorkItemIds).toHaveLength(1);

      const ghReplayRes = await fetch(`${serverAddr.url}/webhooks/github-events`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-delivery": "gh-deliv-1",
          "x-hub-signature-256": ghSig,
        },
        body: ghPayload,
      });
      expect(ghReplayRes.status).toBe(409);

      const adoPayload = JSON.stringify({
        eventType: "git.pullrequest.updated",
        resource: { pullRequestId: 77 },
      });
      const adoSig = createHmac("sha256", adoSecret).update(adoPayload).digest("hex");
      const adoRes = await fetch(`${serverAddr.url}/webhooks/ado-events`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-azure-devops-delivery": "ado-deliv-1",
          "x-vss-signature": `sha256=${adoSig}`,
        },
        body: adoPayload,
      });
      expect(adoRes.status).toBe(202);
      const adoJson = (await adoRes.json()) as {
        readonly ok: boolean;
        readonly dispatchedWorkItemIds: readonly string[];
      };
      expect(adoJson.ok).toBe(true);
      expect(adoJson.dispatchedWorkItemIds).toHaveLength(1);

      await cronScheduler.start(factory);
      const cronItems = await cronScheduler.tick(
        new Date("2026-12-19T02:00:00.000Z"),
      );
      await cronScheduler.stop();
      expect(cronItems).toHaveLength(1);
      expect(cronItems[0]?.entryType).toBe("automation");
      expect(cronItems[0]?.entryTarget).toBe("nightly-qa");
      expect(cronItems[0]?.currentStage).toBe("nightly_qa");
      expect(cronItems[0]?.status).toBe("completed");

      const forges = new DefaultForgeRegistry([
        new GitHubForgeAdapter({
          apiBaseUrl: "http://127.0.0.1:" + String(ghAddr.port),
          tokenProvider: () => "ghp_e2e_token_secret",
        }),
        new AzureDevOpsForgeAdapter({
          apiBaseUrl: "http://127.0.0.1:" + String(adoAddr.port),
          tokenProvider: () => "ado_e2e_pat_secret",
        }),
      ]);

      const ghPrCli = await runCli(
        [
          "pr",
          "--forge",
          "github",
          "--owner",
          "open-factory",
          "--repo",
          "turbo",
          "--head",
          "feat/e2e",
          "--base",
          "main",
          "--title",
          "feat(e2e): github pr",
          "--json",
        ],
        { forges },
      );
      expect(ghPrCli.exitCode).toBe(0);
      const ghPrOut = JSON.parse(ghPrCli.stdout) as {
        readonly pullRequest: { readonly number: number; readonly url: string };
      };
      expect(ghPrOut.pullRequest.number).toBe(42);
      expect(ghRequests.some((r) => r.method === "POST")).toBe(true);

      const adoPrCli = await runCli(
        [
          "pr",
          "--forge",
          "azure-devops",
          "--owner",
          "open-factory",
          "--project",
          "core-proj",
          "--repo",
          "turbo-enterprise",
          "--head",
          "feat/e2e",
          "--base",
          "main",
          "--title",
          "feat(e2e): ado pr",
          "--json",
        ],
        { forges },
      );
      expect(adoPrCli.exitCode).toBe(0);
      const adoPrOut = JSON.parse(adoPrCli.stdout) as {
        readonly pullRequest: { readonly number: number; readonly url: string };
      };
      expect(adoPrOut.pullRequest.number).toBe(77);
      expect(adoRequests.some((r) => r.method === "POST")).toBe(true);

      const ghMergeCli = await runCli(
        [
          "pr-merge",
          "--forge",
          "github",
          "--owner",
          "open-factory",
          "--repo",
          "turbo",
          "--pr",
          "42",
          "--method",
          "squash",
          "--json",
        ],
        { forges },
      );
      expect(ghMergeCli.exitCode).toBe(0);
      const ghMergeOut = JSON.parse(ghMergeCli.stdout) as {
        readonly prNumber: number;
        readonly merged: boolean;
        readonly sha?: string;
      };
      expect(ghMergeOut).toEqual({
        prNumber: 42,
        merged: true,
        sha: commitSha,
      });

      const adoMergeCli = await runCli(
        [
          "pr-merge",
          "--forge",
          "azure-devops",
          "--owner",
          "open-factory",
          "--project",
          "core-proj",
          "--repo",
          "turbo-enterprise",
          "--pr",
          "77",
          "--method",
          "merge",
          "--json",
        ],
        { forges },
      );
      expect(adoMergeCli.exitCode).toBe(0);
      const adoMergeOut = JSON.parse(adoMergeCli.stdout) as {
        readonly prNumber: number;
        readonly merged: boolean;
        readonly sha?: string;
      };
      expect(adoMergeOut).toEqual({
        prNumber: 77,
        merged: true,
        sha: commitSha,
      });

      const cronItemId = cronItems[0]!.id;
      const followupCli = await runCli(
        [
          "followup",
          "--factory",
          repoDir,
          "--state-dir",
          stateDir,
          "--work-item",
          cronItemId,
          "--prompt",
          "Verify nightly QA summary",
          "--author",
          "operator",
          "--json",
        ],
        {
          cwd: repoDir,
          store,
          engine,
          harnesses,
          runners,
          hooks,
          repoPaths: {
            "github:open-factory/turbo": repoDir,
            "azure-devops:open-factory/core-proj/turbo-enterprise": adoRepoDir,
          },
        },
      );
      expect(followupCli.exitCode).toBe(0);
      const followupOut = JSON.parse(followupCli.stdout) as {
        readonly workItem: { readonly id: string; readonly status: string };
      };
      expect(followupOut.workItem.id).toBe(cronItemId);
      expect(followupOut.workItem.status).toBe("completed");
      const followupEvents = await store.listEvents(cronItemId);
      expect(followupEvents.some((e) => e.type === "followup_received")).toBe(true);

      const scorerEngine = new DefaultScorerEngine({
        store,
        harnesses,
        runners,
      });
      const benchmarkRunner = new DefaultBenchmarkRunner({
        engine,
        store,
        scorerEngine,
      });
      const suite = factory.benchmarks["core-eval"];
      expect(suite).toBeDefined();

      const report = await benchmarkRunner.runSuite({
        factory,
        suite: suite!,
      });
      expect(report.variants).toHaveLength(2);
      expect(report.variants.map((v) => v.configName)).toEqual([
        "claude-baseline",
        "agy-variant",
      ]);
      expect(report.results).toHaveLength(2);
      expect(report.results.map((r) => ({ config: r.configName, passed: r.passed, error: r.error }))).toEqual([
        { config: "claude-baseline", passed: true, error: undefined },
        { config: "agy-variant", passed: true, error: undefined },
      ]);

      const markdown = formatBenchmarkReportMarkdown(report);
      expect(markdown).toContain("claude-baseline");
      expect(markdown).toContain("agy-variant");
    } finally {
      await apiServer.stop();
      await new Promise<void>((resolveClose) =>
        ghMockServer.close(() => resolveClose()),
      );
      await new Promise<void>((resolveClose) =>
        adoMockServer.close(() => resolveClose()),
      );
    }
  }, 45_000);
});
