import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  DefaultBlueprintEngine,
  DefaultFactoryApiServer,
  DefaultHarnessRegistry,
  DefaultHookEngine,
  DefaultRunnerManager,
  DefaultWebhookIngress,
  DefaultAutomationRouter,
  DockerRunner,
  FactoryCompiler,
  FileRunStore,
  buildScopedSecretEnv,
  type CompiledFactory,
  type ExecResult,
  type SpawnCommandRequest,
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

async function initTempGitRepo(prefix: string): Promise<{
  readonly repoDir: string;
  readonly commitSha: string;
}> {
  const repoDir = await makeTempDir(prefix);
  await runGit(repoDir, ["init", "-b", "main"]);
  await runGit(repoDir, ["config", "user.name", "Factory S5"]);
  await runGit(repoDir, ["config", "user.email", "factory-s5@example.com"]);
  await writeFile(join(repoDir, "README.md"), "# S5 Test Repo\n", "utf8");
  await writeFile(join(repoDir, "app.ts"), "export const version = 1;\n", "utf8");
  await runGit(repoDir, ["add", "."]);
  await runGit(repoDir, ["commit", "-m", "chore: seed s5 repo"]);
  const commitSha = await runGit(repoDir, ["rev-parse", "HEAD"]);
  return { repoDir, commitSha };
}

function attachLocalRepo(
  factory: CompiledFactory,
  repoDir: string,
): CompiledFactory {
  return {
    ...factory,
    repositories: factory.repositories.map((repo) => ({
      ...repo,
      localPath: repoDir,
    })),
  };
}

async function writeEconomicsStandinScript(params: {
  readonly dir: string;
  readonly traceFile: string;
  readonly pauseFlagFile?: string;
  readonly enteredFlagFile?: string;
}): Promise<string> {
  const scriptPath = join(params.dir, "standin-economics.mjs");
  const source = `
import { appendFileSync, existsSync, writeFileSync } from "node:fs";

const TRACE_FILE = ${JSON.stringify(params.traceFile)};
const PAUSE_FLAG = ${JSON.stringify(params.pauseFlagFile ?? "")};
const ENTERED_FLAG = ${JSON.stringify(params.enteredFlagFile ?? "")};

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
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
  const isResume = resumedId !== undefined;
  const sessionId = resumedId ?? ("sess-" + process.pid + "-" + Math.floor(Math.random() * 100000));
  const modelIdx = args.indexOf("--model");
  const model = modelIdx >= 0 ? args[modelIdx + 1] : "unknown";

  const COLD_INPUT_TOKENS = 20000;
  const WARM_DELTA_INPUT_TOKENS = 1500;
  const CACHE_READ_TOKENS = 18500;
  const outputTokens = 400;

  const inputTokens = isResume ? WARM_DELTA_INPUT_TOKENS : COLD_INPUT_TOKENS;
  const cacheReadTokens = isResume ? CACHE_READ_TOKENS : 0;
  const totalCostUsd = isResume ? 0.0095 : 0.066;

  const stageMatch = /Stage "([^"]+)" Instructions:/.exec(rawStdin);
  const stageName = stageMatch ? stageMatch[1] : undefined;

  if (stageName === "implement" && ENTERED_FLAG.length > 0) {
    writeFileSync(ENTERED_FLAG, JSON.stringify({ sessionId, stageName, at: Date.now() }), "utf8");
    const deadline = Date.now() + 10000;
    while (!existsSync(PAUSE_FLAG) && Date.now() < deadline) {
      sleepSync(20);
    }
  }

  let outputText = "Done.";
  if (rawStdin.includes("Select next stage for blueprint start")) {
    outputText = '<factory-transition>{"toStage":"research","summary":"Delegate static exploration to researcher"}</factory-transition>';
  } else if (stageName === "research") {
    outputText = '<factory-transition>{"toStage":"work","summary":"Researcher found target module; hand off to work scope"}</factory-transition>';
  } else if (rawStdin.includes('Select next stage for scope "work" start')) {
    outputText = '<factory-transition>{"toStage":"triage","summary":"Start work scope at triage"}</factory-transition>';
  } else if (stageName === "triage") {
    outputText = '<factory-transition>{"toStage":"spec","summary":"Issue triaged; write spec"}</factory-transition>';
  } else if (stageName === "spec") {
    outputText = '<factory-transition>{"toStage":"implement","summary":"Spec written; implement change"}</factory-transition>';
  } else if (stageName === "implement") {
    outputText = '<factory-transition>{"toStage":"security-check","summary":"Implementation ready; check security"}</factory-transition>';
  } else if (stageName === "security-check") {
    outputText = '<factory-transition>{"toStage":"review","summary":"Security checks clean; proceed to review"}</factory-transition>';
  } else if (stageName === "review") {
    outputText = '<factory-transition>{"toStage":"end","summary":"Review passed; complete work scope"}</factory-transition>';
  } else if (rawStdin.includes("status query")) {
    outputText = "Foreman status query responded without interrupting active task-worker.";
  }

  appendFileSync(
    TRACE_FILE,
    JSON.stringify({
      sessionId,
      isResume,
      model,
      stageName: stageName ?? null,
      inputTokens,
      cacheReadTokens,
      outputTokens,
      totalCostUsd,
      promptSnippet: rawStdin.slice(0, 120),
    }) + "\\n",
    "utf8",
  );

  process.stdout.write(
    JSON.stringify({ type: "system", subtype: "init", session_id: sessionId }) + "\\n",
  );
  process.stdout.write(
    JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "text", text: outputText }] },
    }) + "\\n",
  );
  process.stdout.write(
    JSON.stringify({
      type: "result",
      subtype: "success",
      result: outputText,
      usage: {
        input_tokens: inputTokens,
        cache_read_input_tokens: cacheReadTokens,
        output_tokens: outputTokens,
        total_cost_usd: totalCostUsd,
      },
    }) + "\\n",
  );
});
`;
  await writeFile(scriptPath, source, "utf8");
  return scriptPath;
}

async function seedFactoryBlueprint(params: {
  readonly factoryDir: string;
  readonly repoDir: string;
  readonly mode: "warm-3-worker" | "cold-5-worker";
}): Promise<void> {
  const { factoryDir, mode } = params;
  await mkdir(join(factoryDir, "runners"), { recursive: true });
  await mkdir(join(factoryDir, "workers"), { recursive: true });
  await mkdir(join(factoryDir, "stages"), { recursive: true });

  await writeFile(
    join(factoryDir, "runners", "local-worktree.yaml"),
    [
      'description: "Local worktree runner for S5"',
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

  const workerNames =
    mode === "warm-3-worker"
      ? ["foreman", "researcher", "task-worker"]
      : ["foreman", "researcher", "triage-w", "spec-w", "impl-w", "sec-w", "rev-w"];

  for (const name of workerNames) {
    const workerDir = join(factoryDir, "workers", name);
    await mkdir(workerDir, { recursive: true });
    const role =
      name === "foreman"
        ? "foreman"
        : name === "researcher"
          ? "custom"
          : name === "triage-w"
            ? "triage"
            : name === "spec-w"
              ? "spec"
              : name === "sec-w"
                ? "verify"
                : name === "rev-w"
                  ? "review"
                  : "implement";
    await writeFile(
      join(workerDir, "worker.md"),
      [
        "---",
        `description: "Worker ${name}"`,
        `workerRole: "${role}"`,
        "harness:",
        '  type: "claude-code"',
        '  model: "claude-sonnet-4-5"',
        'runner: "local-worktree"',
        "secrets: []",
        "---",
        `You are ${name}. Emit <factory-transition> directives to advance stages.`,
        "",
      ].join("\n"),
      "utf8",
    );
  }

  const stageSpecs: readonly { readonly name: string; readonly worker: string; readonly to: string }[] =
    mode === "warm-3-worker"
      ? [
          { name: "research", worker: "researcher", to: "work" },
          { name: "triage", worker: "task-worker", to: "spec" },
          { name: "spec", worker: "task-worker", to: "implement" },
          { name: "implement", worker: "task-worker", to: "security-check" },
          { name: "security-check", worker: "task-worker", to: "review" },
          { name: "review", worker: "task-worker", to: "end" },
        ]
      : [
          { name: "research", worker: "researcher", to: "work" },
          { name: "triage", worker: "triage-w", to: "spec" },
          { name: "spec", worker: "spec-w", to: "implement" },
          { name: "implement", worker: "impl-w", to: "security-check" },
          { name: "security-check", worker: "sec-w", to: "review" },
          { name: "review", worker: "rev-w", to: "end" },
        ];

  for (const stage of stageSpecs) {
    await writeFile(
      join(factoryDir, "stages", `${stage.name}.md`),
      `Execute the ${stage.name} stage and transition to ${stage.to}.\n`,
      "utf8",
    );
  }

  const stageYaml = (name: string, worker: string, to: string, indent: string): string =>
    [
      `${indent}${name}:`,
      `${indent}  worker: "${worker}"`,
      `${indent}  prompt:`,
      `${indent}    file: "stages/${name}.md"`,
      `${indent}  to: "${to}"`,
    ].join("\n");

  const codingStages = stageSpecs.filter((s) => s.name !== "research");

  await writeFile(
    join(factoryDir, "factory.yaml"),
    [
      'schemaVersion: "0.2.0"',
      `name: "s5-${mode}"`,
      "codeForges:",
      "  - github",
      "repositories:",
      '  - owner: "open-factory"',
      '    name: "s5-app"',
      '    codeForge: "github"',
      "workerDefaults:",
      "  harness:",
      '    type: "claude-code"',
      '    model: "claude-sonnet-4-5"',
      "    auth:",
      '      source: "environment"',
      '  runner: "local-worktree"',
      "blueprint:",
      '  worker: "foreman"',
      "  start:",
      "    to:",
      '      - stage: "research"',
      '        when: "Gather static repository context before coding"',
      '      - stage: "work"',
      '        when: "Context is already known"',
      "  stages:",
      stageYaml("research", "researcher", "work", "    "),
      "    work:",
      mode === "warm-3-worker"
        ? '      worker: "task-worker"'
        : '      worker: "triage-w"',
      "      start:",
      '        to: "triage"',
      "      stages:",
      ...codingStages.map((s) => stageYaml(s.name, s.worker, s.to, "        ")),
      '      to: "end"',
      "",
    ].join("\n"),
    "utf8",
  );
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe("S5: 3-Worker Context Economics & Docker/Worktree Sandbox Isolation", () => {
  it("reuses one warm task-worker session across 5 coding stages at measurably lower token/cost than 5 cold workers", async () => {
    const { repoDir } = await initTempGitRepo("of-s5-econ-repo-");
    const scratchDir = await makeTempDir("of-s5-econ-rt-");

    const warmFactoryDir = join(scratchDir, "factory-warm");
    const coldFactoryDir = join(scratchDir, "factory-cold");
    const warmStateDir = join(scratchDir, "state-warm");
    const coldStateDir = join(scratchDir, "state-cold");
    const warmTraceFile = join(scratchDir, "trace-warm.jsonl");
    const coldTraceFile = join(scratchDir, "trace-cold.jsonl");

    await seedFactoryBlueprint({
      factoryDir: warmFactoryDir,
      repoDir,
      mode: "warm-3-worker",
    });
    await seedFactoryBlueprint({
      factoryDir: coldFactoryDir,
      repoDir,
      mode: "cold-5-worker",
    });

    const warmBinary = await writeEconomicsStandinScript({
      dir: join(scratchDir, "bin-warm"),
      traceFile: warmTraceFile,
    }).catch(async () => {
      await mkdir(join(scratchDir, "bin-warm"), { recursive: true });
      return writeEconomicsStandinScript({
        dir: join(scratchDir, "bin-warm"),
        traceFile: warmTraceFile,
      });
    });
    await mkdir(join(scratchDir, "bin-cold"), { recursive: true });
    const coldBinary = await writeEconomicsStandinScript({
      dir: join(scratchDir, "bin-cold"),
      traceFile: coldTraceFile,
    });

    const compiler = new FactoryCompiler();
    const warmFactory = attachLocalRepo(
      await compiler.compile(warmFactoryDir),
      repoDir,
    );
    const coldFactory = attachLocalRepo(
      await compiler.compile(coldFactoryDir),
      repoDir,
    );

    const warmStore = new FileRunStore(warmStateDir);
    const warmEngine = new DefaultBlueprintEngine({
      store: warmStore,
      runners: new DefaultRunnerManager({ stateRoots: [warmStateDir] }),
      harnesses: new DefaultHarnessRegistry({
        claude: { binaryPath: warmBinary },
      }),
      hooks: new DefaultHookEngine(),
    });

    const coldStore = new FileRunStore(coldStateDir);
    const coldEngine = new DefaultBlueprintEngine({
      store: coldStore,
      runners: new DefaultRunnerManager({ stateRoots: [coldStateDir] }),
      harnesses: new DefaultHarnessRegistry({
        claude: { binaryPath: coldBinary },
      }),
      hooks: new DefaultHookEngine(),
    });

    const warmItem = await warmEngine.startWorkItem({
      factory: warmFactory,
      title: "Config A: 3-worker warm architecture",
      prompt: "Implement feature across triage, spec, implement, security-check, and review.",
    });
    const coldItem = await coldEngine.startWorkItem({
      factory: coldFactory,
      title: "Config B: 5 cold stage workers",
      prompt: "Implement feature across triage, spec, implement, security-check, and review.",
    });

    expect(warmItem.error).toBeUndefined();
    expect(warmItem.status).toBe("completed");
    expect(coldItem.error).toBeUndefined();
    expect(coldItem.status).toBe("completed");

    const warmRuns = await warmStore.listWorkerRuns(warmItem.id);
    const coldRuns = await coldStore.listWorkerRuns(coldItem.id);

    const warmForeman = warmRuns.find((r) => r.workerName === "foreman");
    const warmResearcher = warmRuns.find((r) => r.workerName === "researcher");
    const warmTaskWorkers = warmRuns.filter((r) => r.workerName === "task-worker");

    expect(warmForeman).toBeDefined();
    expect(warmResearcher).toBeDefined();
    expect(warmTaskWorkers).toHaveLength(1);
    expect(warmResearcher?.parentRunId).toBe(warmForeman?.runId);
    expect(warmTaskWorkers[0]?.parentRunId).toBe(warmForeman?.runId);
    expect(warmResearcher?.sessionId).not.toBe(warmTaskWorkers[0]?.sessionId);
    expect(warmForeman?.sessionId).not.toBe(warmTaskWorkers[0]?.sessionId);

    const warmTaskWorkerSessionId = warmTaskWorkers[0]!.sessionId;
    const warmEvents = await warmStore.listEvents(warmItem.id);
    const warmTaskTurns = warmEvents.filter(
      (e) =>
        e.type === "worker_turn_completed" &&
        e.workerName === "task-worker",
    );
    expect(warmTaskTurns).toHaveLength(5);
    expect(warmTaskTurns[0]?.payload["resumeSession"]).toBe(false);
    expect(warmTaskTurns[0]?.payload["sessionId"]).toBe(warmTaskWorkerSessionId);
    for (const turn of warmTaskTurns.slice(1)) {
      expect(turn.payload["resumeSession"]).toBe(true);
      expect(turn.payload["sessionId"]).toBe(warmTaskWorkerSessionId);
    }

    const codingWorkerNames = ["triage-w", "spec-w", "impl-w", "sec-w", "rev-w"];
    const coldCodingRuns = coldRuns.filter((r) =>
      codingWorkerNames.includes(r.workerName),
    );
    expect(coldCodingRuns).toHaveLength(5);
    expect(new Set(coldCodingRuns.map((r) => r.sessionId)).size).toBe(5);

    const coldEvents = await coldStore.listEvents(coldItem.id);
    const coldCodingTurns = coldEvents.filter(
      (e) =>
        e.type === "worker_turn_completed" &&
        e.workerName !== undefined &&
        codingWorkerNames.includes(e.workerName),
    );
    expect(coldCodingTurns).toHaveLength(5);
    expect(
      coldCodingTurns.every((e) => e.payload["resumeSession"] === false),
    ).toBe(true);

    const warmMetrics = await warmStore.getMetricsSummary();
    const coldMetrics = await coldStore.getMetricsSummary();

    expect(warmMetrics.totalRuns).toBe(3);
    expect(coldMetrics.totalRuns).toBe(7);
    expect(warmMetrics.totalInputTokens).toBeLessThan(coldMetrics.totalInputTokens);
    expect(warmMetrics.totalCostUsd).toBeLessThan(coldMetrics.totalCostUsd);

    const warmCodingCost = warmTaskWorkers[0]?.usage?.totalCostUsd ?? 0;
    const coldCodingCost = coldCodingRuns.reduce(
      (sum, r) => sum + (r.usage?.totalCostUsd ?? 0),
      0,
    );
    expect(warmCodingCost).toBeCloseTo(0.066 + 4 * 0.0095, 5);
    expect(coldCodingCost).toBeCloseTo(5 * 0.066, 5);
    expect(warmCodingCost / coldCodingCost).toBeLessThan(0.35);

    const warmTraces = (await readFile(warmTraceFile, "utf8"))
      .trim()
      .split(/\r?\n/)
      .map(
        (line) =>
          JSON.parse(line) as {
            readonly sessionId: string;
            readonly isResume: boolean;
            readonly stageName: string | null;
            readonly cacheReadTokens: number;
          },
      );
    const warmCodingTraces = warmTraces.filter((t) =>
      ["triage", "spec", "implement", "security-check", "review"].includes(
        t.stageName ?? "",
      ),
    );
    expect(warmCodingTraces).toHaveLength(5);
    expect(warmCodingTraces[0]?.isResume).toBe(false);
    const warmResumedTraces = warmCodingTraces.slice(1);
    expect(warmResumedTraces).toHaveLength(4);
    expect(warmResumedTraces.every((t) => t.isResume)).toBe(true);
    expect(
      warmResumedTraces.every((t) => t.sessionId === warmTaskWorkerSessionId),
    ).toBe(true);
    expect(
      warmResumedTraces.every((t) => t.cacheReadTokens === 18500),
    ).toBe(true);
  }, 45_000);

  it("serves live GET /api/v1/work-items/:id in <100ms and a separate foreman status query while task-worker is mid-stage", async () => {
    const { repoDir } = await initTempGitRepo("of-s5-live-repo-");
    const scratchDir = await makeTempDir("of-s5-live-rt-");
    const factoryDir = join(scratchDir, "factory");
    const stateDir = join(scratchDir, "state");
    const traceFile = join(scratchDir, "trace.jsonl");
    const enteredFlagFile = join(scratchDir, "entered-implement.json");
    const pauseFlagFile = join(scratchDir, "release-implement.flag");

    await seedFactoryBlueprint({
      factoryDir,
      repoDir,
      mode: "warm-3-worker",
    });

    const standinBinary = await writeEconomicsStandinScript({
      dir: scratchDir,
      traceFile,
      enteredFlagFile,
      pauseFlagFile,
    });

    const compiler = new FactoryCompiler();
    const factory = attachLocalRepo(await compiler.compile(factoryDir), repoDir);
    const store = new FileRunStore(stateDir);
    const engine = new DefaultBlueprintEngine({
      store,
      runners: new DefaultRunnerManager({ stateRoots: [stateDir] }),
      harnesses: new DefaultHarnessRegistry({
        claude: { binaryPath: standinBinary },
      }),
      hooks: new DefaultHookEngine(),
    });
    const apiServer = new DefaultFactoryApiServer({
      factory,
      store,
      engine,
      webhookIngress: new DefaultWebhookIngress({ resolveSecret: () => undefined }),
      automationRouter: new DefaultAutomationRouter({ engine, store }),
      port: 0,
    });

    const addr = await apiServer.start();
    try {
      const workItemPromise = engine.startWorkItem({
        factory,
        title: "Long-running implement task",
        prompt: "Implement change while live status queries run.",
      });

      const waitDeadline = Date.now() + 10_000;
      let entered = false;
      while (Date.now() < waitDeadline) {
        try {
          await readFile(enteredFlagFile, "utf8");
          entered = true;
          break;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      }
      expect(entered).toBe(true);

      const runningItems = await store.listWorkItems({ status: "running" });
      expect(runningItems).toHaveLength(1);
      const activeId = runningItems[0]!.id;

      const startMs = performance.now();
      const statusRes = await fetch(
        `${addr.url}/api/v1/work-items/${encodeURIComponent(activeId)}`,
      );
      const elapsedMs = performance.now() - startMs;

      expect(statusRes.status).toBe(200);
      expect(elapsedMs).toBeLessThan(100);
      const snapshot = (await statusRes.json()) as {
        readonly id: string;
        readonly status: string;
        readonly currentStage?: string;
        readonly activeWorker?: string;
      };
      expect(snapshot.id).toBe(activeId);
      expect(snapshot.status).toBe("running");
      expect(snapshot.currentStage).toBe("implement");
      expect(snapshot.activeWorker).toBe("task-worker");

      const foremanQuery = await engine.startWorkItem({
        factory,
        entryWorker: "foreman",
        title: "Foreman status check",
        prompt: `Foreman status query for active work item ${activeId}`,
      });
      expect(foremanQuery.status).toBe("completed");
      expect(foremanQuery.id).not.toBe(activeId);
      expect(foremanQuery.activeWorker).toBe("foreman");

      const stillRunning = await store.getWorkItem(activeId);
      expect(stillRunning?.status).toBe("running");
      expect(stillRunning?.currentStage).toBe("implement");

      await writeFile(pauseFlagFile, "release", "utf8");

      const completed = await workItemPromise;
      expect(completed.status).toBe("completed");
      expect(completed.id).toBe(activeId);
    } finally {
      await apiServer.stop();
    }
  }, 45_000);

  it("enforces --network none, --cpus, --memory, scoped --env-file secrets, and container cleanup in DockerRunner", async () => {
    const { repoDir } = await initTempGitRepo("of-s5-docker-repo-");
    const scratchDir = await makeTempDir("of-s5-docker-rt-");
    const factoryDir = join(scratchDir, "factory");
    await mkdir(join(factoryDir, "runners"), { recursive: true });
    await mkdir(join(factoryDir, "workers", "task-worker"), { recursive: true });
    await mkdir(join(factoryDir, "stages"), { recursive: true });

    await writeFile(
      join(factoryDir, "runners", "linux-docker.yaml"),
      [
        'description: "Isolated Linux Docker runner"',
        "setupCommands:",
        '  - "node --version"',
        "instanceShape:",
        "  vcpus: 2",
        "  memoryGb: 4",
        "capabilities:",
        "  computerUse: false",
        "platform:",
        '  os: "linux"',
        '  arch: "x86_64"',
        "  linux:",
        '    dockerImage: "node:22-bookworm-slim"',
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      join(factoryDir, "workers", "task-worker", "worker.md"),
      [
        "---",
        'description: "Dockerized task worker"',
        'workerRole: "implement"',
        "harness:",
        '  type: "claude-code"',
        '  model: "claude-sonnet-4-5"',
        'runner: "linux-docker"',
        "secrets:",
        '  - "GITHUB_TOKEN"',
        "---",
        "Work strictly inside container sandbox.",
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      join(factoryDir, "stages", "implement.md"),
      "Implement change.\n",
      "utf8",
    );
    await mkdir(join(factoryDir, "workers", "foreman"), { recursive: true });
    await writeFile(
      join(factoryDir, "workers", "foreman", "worker.md"),
      [
        "---",
        'description: "Foreman orchestrator"',
        'workerRole: "foreman"',
        "harness:",
        '  type: "claude-code"',
        '  model: "claude-sonnet-4-5"',
        'runner: "linux-docker"',
        "secrets: []",
        "---",
        "Coordinate tasks.",
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      join(factoryDir, "factory.yaml"),
      [
        'schemaVersion: "0.2.0"',
        'name: "s5-docker-isolation"',
        "codeForges:",
        "  - github",
        "repositories:",
        '  - owner: "open-factory"',
        '    name: "s5-app"',
        '    codeForge: "github"',
        "secrets:",
        '  - "GITHUB_TOKEN"',
        "networkPolicy: {}",
        "workerDefaults:",
        "  harness:",
        '    type: "claude-code"',
        '    model: "claude-sonnet-4-5"',
        "    auth:",
        '      source: "environment"',
        '  runner: "linux-docker"',
        "",
      ].join("\n"),
      "utf8",
    );

    const compiler = new FactoryCompiler();
    const factory = attachLocalRepo(await compiler.compile(factoryDir), repoDir);
    const runner = factory.runners["linux-docker"];
    const worker = factory.workers["task-worker"];
    expect(runner?.kind).toBe("docker");
    expect(worker).toBeDefined();

    const hostEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      GITHUB_TOKEN: "ghp_scoped_ok",
      AWS_SECRET_ACCESS_KEY: "aws_must_not_leak",
      UNDECLARED_PAT: "pat_must_not_leak",
    };
    const declaredSecrets: Record<string, string> = {};
    for (const secretName of worker!.secrets) {
      const value = hostEnv[secretName];
      if (value !== undefined) {
        declaredSecrets[secretName] = value;
      }
    }
    const scopedEnv = buildScopedSecretEnv(declaredSecrets, hostEnv);
    expect(scopedEnv["GITHUB_TOKEN"]).toBe("ghp_scoped_ok");
    expect(scopedEnv["AWS_SECRET_ACCESS_KEY"]).toBeUndefined();
    expect(scopedEnv["UNDECLARED_PAT"]).toBeUndefined();
    expect(declaredSecrets).toEqual({ GITHUB_TOKEN: "ghp_scoped_ok" });

    const dockerCalls: SpawnCommandRequest[] = [];
    const containerId = "ctr-s5-isolated-9001";
    let capturedStartupEnvFile: string | undefined;
    let capturedStartupEnvContent = "";
    const dockerRunner = new DockerRunner({
      dockerBinary: "docker",
      stateRoots: [scratchDir],
      spawner: async (request): Promise<ExecResult> => {
        dockerCalls.push(request);
        if (request.args[0] === "run") {
          const envIdx = request.args.indexOf("--env-file");
          if (envIdx >= 0) {
            capturedStartupEnvFile = request.args[envIdx + 1];
            if (capturedStartupEnvFile !== undefined) {
              capturedStartupEnvContent = await readFile(
                capturedStartupEnvFile,
                "utf8",
              );
            }
          }
          return {
            exitCode: 0,
            stdout: `${containerId}\n`,
            stderr: "",
            durationMs: 5,
            timedOut: false,
          };
        }
        return {
          exitCode: 0,
          stdout: "v22.0.0\n",
          stderr: "",
          durationMs: 3,
          timedOut: false,
        };
      },
    });

    const lease = await dockerRunner.acquire({
      factory,
      runner: runner!,
      workItemId: "wi-s5-docker-1",
      requiredRepos: factory.repositories,
      secrets: declaredSecrets,
      branchName: "factory/s5-docker-1",
    });

    try {
      const runCall = dockerCalls.find((c) => c.args[0] === "run");
      expect(runCall).toBeDefined();
      const args = runCall!.args;
      expect(args).toContain("--rm");
      expect(args).toContain("--network");
      expect(args[args.indexOf("--network") + 1]).toBe("none");
      expect(args[args.indexOf("--cpus") + 1]).toBe("2");
      expect(args[args.indexOf("--memory") + 1]).toBe("4g");
      expect(args).toContain("--env-file");
      expect(args).not.toContain("-e");
      expect(args.join(" ")).not.toContain("GITHUB_TOKEN=ghp_scoped_ok");
      expect(capturedStartupEnvFile).toBeDefined();
      expect(existsSync(capturedStartupEnvFile!)).toBe(false);
      expect(capturedStartupEnvContent).toContain("GITHUB_TOKEN=ghp_scoped_ok");
      expect(capturedStartupEnvContent).not.toContain("AWS_SECRET_ACCESS_KEY");
      expect(capturedStartupEnvContent).not.toContain("UNDECLARED_PAT");
      expect(args.join(" ")).not.toContain("AWS_SECRET_ACCESS_KEY");
      expect(args.join(" ")).not.toContain("UNDECLARED_PAT");
      expect(args).toContain("node:22-bookworm-slim");

      const execCall = dockerCalls.find((c) => c.args[0] === "exec");
      expect(execCall).toBeDefined();
      expect(execCall!.args).toContain(containerId);
      expect(execCall!.args).toContain("node --version");
    } finally {
      await lease.dispose();
    }

    const rmCall = dockerCalls.find(
      (c) => c.args[0] === "rm" && c.args[1] === "-f" && c.args[2] === containerId,
    );
    expect(rmCall).toBeDefined();
  }, 30_000);
});
