import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  DefaultAutomationRouter,
  DefaultBenchmarkRunner,
  DefaultBlueprintEngine,
  DefaultFactoryApiServer,
  DefaultForgeRegistry,
  DefaultHarnessRegistry,
  DefaultHookEngine,
  DefaultRunnerManager,
  DefaultScorerEngine,
  DefaultSelfImprovementLoop,
  DefaultWebhookIngress,
  FactoryCompiler,
  FileRunStore,
  GitHubForgeAdapter,
  formatBenchmarkReportMarkdown,
  type CompiledFactory,
  type FactoryMetricsSummary,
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

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload, "utf8"),
  });
  res.end(payload);
}

async function initS7RepoWithBareRemote(prefix: string): Promise<{
  readonly repoDir: string;
  readonly bareRemoteDir: string;
  readonly pinnedSha: string;
  readonly headSha: string;
}> {
  const bareRemoteDir = await makeTempDir(`${prefix}remote-`);
  await runGit(bareRemoteDir, ["init", "--bare", "-b", "main"]);

  const repoDir = await makeTempDir(`${prefix}work-`);
  await runGit(repoDir, ["init", "-b", "main"]);
  await runGit(repoDir, ["config", "user.name", "Factory S7"]);
  await runGit(repoDir, ["config", "user.email", "factory-s7@example.com"]);
  await runGit(repoDir, ["remote", "add", "origin", bareRemoteDir]);

  await mkdir(join(repoDir, "skills", "repo-conventions"), { recursive: true });
  await writeFile(
    join(repoDir, "skills", "repo-conventions", "SKILL.md"),
    [
      "# Repo Conventions",
      "",
      "- Use strict TypeScript ESM imports.",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(join(repoDir, "target.txt"), "v1-pinned\n", "utf8");
  await runGit(repoDir, ["add", "."]);
  await runGit(repoDir, ["commit", "-m", "feat: initial pinned commit"]);
  const pinnedSha = await runGit(repoDir, ["rev-parse", "HEAD"]);

  await writeFile(join(repoDir, "target.txt"), "v2-later\n", "utf8");
  await runGit(repoDir, ["add", "target.txt"]);
  await runGit(repoDir, ["commit", "-m", "chore: advance main past benchmark pin"]);
  const headSha = await runGit(repoDir, ["rev-parse", "HEAD"]);
  await runGit(repoDir, ["push", "-u", "origin", "main"]);

  return { repoDir, bareRemoteDir, pinnedSha, headSha };
}

async function seedS7Factory(params: {
  readonly factoryDir: string;
  readonly pinnedSha: string;
}): Promise<void> {
  const { factoryDir, pinnedSha } = params;
  await mkdir(join(factoryDir, "runners"), { recursive: true });
  await mkdir(join(factoryDir, "workers", "foreman"), { recursive: true });
  await mkdir(join(factoryDir, "workers", "task-worker"), { recursive: true });
  await mkdir(join(factoryDir, "stages"), { recursive: true });
  await mkdir(join(factoryDir, "scorers", "repo-conventions"), { recursive: true });
  await mkdir(join(factoryDir, "benchmarks", "model-swap", "tasks"), {
    recursive: true,
  });

  await writeFile(
    join(factoryDir, "runners", "local-worktree.yaml"),
    [
      'description: "Local worktree runner for S7"',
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

  await writeFile(
    join(factoryDir, "workers", "foreman", "worker.md"),
    [
      "---",
      'description: "Foreman orchestrator"',
      'workerRole: "foreman"',
      "harness:",
      '  type: "claude-code"',
      '  model: "heavy-model-opus"',
      'runner: "local-worktree"',
      "secrets: []",
      "---",
      "Coordinate engineering tasks.",
      "",
    ].join("\n"),
    "utf8",
  );

  await writeFile(
    join(factoryDir, "workers", "task-worker", "worker.md"),
    [
      "---",
      'description: "Engineering task worker"',
      'workerRole: "implement"',
      "harness:",
      '  type: "claude-code"',
      '  model: "heavy-model-opus"',
      'runner: "local-worktree"',
      "secrets: []",
      "---",
      "Execute engineering tasks and emit <factory-transition> directives.",
      "",
    ].join("\n"),
    "utf8",
  );

  await writeFile(
    join(factoryDir, "stages", "work.md"),
    "Implement the requested change and transition to end.\n",
    "utf8",
  );

  await writeFile(
    join(factoryDir, "scorers", "repo-conventions", "scorer.md"),
    [
      "---",
      'name: "Repo Conventions"',
      'description: "Checks error-code prefix and strict repository conventions."',
      'scopeMode: "task"',
      'output: "classification"',
      "labels:",
      '  - value: "pass"',
      "    score: 1",
      '    description: "Follows all repository conventions."',
      '  - value: "fail"',
      "    score: 0.2",
      '    description: "Violates repository conventions."',
      "passingScore: 0.8",
      "samplingRate: 100",
      'runner: "local-worktree"',
      "---",
      "Verify that every thrown error includes an error-code prefix.",
      "",
    ].join("\n"),
    "utf8",
  );

  await writeFile(
    join(factoryDir, "benchmarks", "model-swap", "suite.yaml"),
    [
      'name: "Model-Swap Cost Optimization"',
      'description: "Compares heavy-model-config ($100) vs optimized-hydrogen-config ($20) at identical 40-char SHA."',
      'worker: "task-worker"',
      "correctnessScorer:",
      '  runner: "local-worktree"',
      "configurations:",
      '  - name: "heavy-model-config"',
      "    workers:",
      '      - worker: "task-worker"',
      "        harness:",
      '          type: "claude-code"',
      '          model: "heavy-model-opus"',
      '  - name: "optimized-hydrogen-config"',
      "    workers:",
      '      - worker: "task-worker"',
      "        harness:",
      '          type: "agy"',
      '          model: "gemini-hydrogen-high"',
      "tasks:",
      '  - "error-prefix-fix"',
      "",
    ].join("\n"),
    "utf8",
  );

  await writeFile(
    join(factoryDir, "benchmarks", "model-swap", "tasks", "error-prefix-fix.yaml"),
    [
      'title: "Enforce error-code prefix on validation errors"',
      'prompt: "Inspect target.txt and ensure validation errors carry the OF_ERR_ prefix."',
      'successCriteria: "Pinned ref target.txt is read and error-code prefix rule satisfied."',
      "tags:",
      '  - "conventions"',
      '  - "model-swap"',
      "startingRepoRefs:",
      `  - "github:open-factory/s7-app@${pinnedSha}"`,
      "",
    ].join("\n"),
    "utf8",
  );

  await writeFile(
    join(factoryDir, "factory.yaml"),
    [
      'schemaVersion: "0.2.0"',
      'name: "s7-compounding-loop"',
      "codeForges:",
      "  - github",
      "repositories:",
      '  - owner: "open-factory"',
      '    name: "s7-app"',
      '    codeForge: "github"',
      "workerDefaults:",
      "  harness:",
      '    type: "claude-code"',
      '    model: "heavy-model-opus"',
      "    auth:",
      '      source: "environment"',
      '  runner: "local-worktree"',
      "blueprint:",
      '  worker: "foreman"',
      "  start:",
      '    to: "work"',
      "  stages:",
      "    work:",
      '      worker: "task-worker"',
      "      prompt:",
      '        file: "stages/work.md"',
      "      gates:",
      "        handoff:",
      '          prompt: "Confirm PR merge status"',
      '          outputs: "merged or skipped"',
      '      to: "end"',
      "",
    ].join("\n"),
    "utf8",
  );
}

async function writeS7StandinScript(params: {
  readonly dir: string;
  readonly driver: "claude-code" | "agy";
  readonly traceFile: string;
}): Promise<string> {
  const scriptPath = join(params.dir, `standin-s7-${params.driver}.mjs`);
  const source = `
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const DRIVER = ${JSON.stringify(params.driver)};
const TRACE_FILE = ${JSON.stringify(params.traceFile)};

let rawStdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  rawStdin += chunk;
});
process.stdin.on("end", () => {
  const args = process.argv.slice(2);
  const modelIdx = args.indexOf("--model");
  const model = modelIdx >= 0 ? args[modelIdx + 1] : "unknown";
  const resumeIdx = args.indexOf("--resume");
  const sessionId = resumeIdx >= 0 ? args[resumeIdx + 1] : (DRIVER + "-s7-" + process.pid + "-" + Math.floor(Math.random() * 10000));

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

  const targetFile = join(process.cwd(), "target.txt");
  const targetContent = existsSync(targetFile) ? readFileSync(targetFile, "utf8").trim() : "";

  let outputText = "Done.";
  let totalCostUsd = 0.01;
  let inputTokens = 1000;
  let outputTokens = 200;

  if (prompt.includes("Respond with strictly one JSON object:")) {
    if (prompt.includes("Repo Conventions")) {
      outputText = JSON.stringify({
        label: "fail",
        rationale: "missing error-code prefix",
      });
    } else {
      outputText = JSON.stringify({
        label: "pass",
        rationale: "Correctness verified on pinned commit ref.",
      });
    }
    totalCostUsd = 0;
  } else if (prompt.includes("MODEL_SWAP_BENCHMARK") || prompt.includes("Inspect target.txt")) {
    const isHeavy = model === "heavy-model-opus";
    totalCostUsd = isHeavy ? 100 : 20;
    inputTokens = isHeavy ? 50000 : 12000;
    outputTokens = isHeavy ? 5000 : 2500;
    outputText = "Read target.txt=" + targetContent + " and enforced OF_ERR_ prefix.";
  } else if (prompt.includes('Gate "handoff" on stage "work" answered.')) {
    totalCostUsd = 0;
    outputText = '<factory-transition>{"toStage":"end","summary":"Gate resolved"}</factory-transition>';
  } else if (prompt.includes("COST_TEN")) {
    totalCostUsd = 10;
    outputText = '<factory-transition>{"toStage":"end","summary":"Completed $10 PR task"}</factory-transition>';
  } else if (prompt.includes("COST_THIRTY")) {
    totalCostUsd = 30;
    outputText = '<factory-transition>{"toStage":"end","summary":"Completed $30 PR task"}</factory-transition>';
  } else if (prompt.includes("COST_TWENTY_NO_PR")) {
    totalCostUsd = 20;
    outputText = '<factory-transition>{"toStage":"end","summary":"Completed $20 non-PR investigation"}</factory-transition>';
  } else if (prompt.includes("self-improvement") || prompt.includes("failed scorer evaluation")) {
    totalCostUsd = 0;
    outputText = "Rule added: Prefix all thrown validation errors with OF_ERR_.";
  }

  appendFileSync(
    TRACE_FILE,
    JSON.stringify({
      driver: DRIVER,
      model,
      sessionId,
      targetContent,
      totalCostUsd,
      promptSnippet: prompt.slice(0, 120),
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

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe("S7: Compounding Improvement Loop (ROI Metrics, Self-Improvement SKILL.md, 40-Char SHA Benchmarks)", () => {
  it("computes exact mergedPullRequests and costPerMergedPrUsd via GET /api/v1/metrics", async () => {
    const { repoDir, pinnedSha } = await initS7RepoWithBareRemote("of-s7-roi-");
    const scratchDir = await makeTempDir("of-s7-roi-rt-");
    const factoryDir = join(scratchDir, "factory");
    const stateDir = join(scratchDir, "state");
    const traceFile = join(scratchDir, "trace.jsonl");

    await seedS7Factory({ factoryDir, pinnedSha });
    const claudeBin = await writeS7StandinScript({
      dir: scratchDir,
      driver: "claude-code",
      traceFile,
    });
    const agyBin = await writeS7StandinScript({
      dir: scratchDir,
      driver: "agy",
      traceFile,
    });

    const compiler = new FactoryCompiler();
    const compiledRaw = await compiler.compile(factoryDir);
    const factory: CompiledFactory = {
      ...compiledRaw,
      repositories: compiledRaw.repositories.map((repo) => ({
        ...repo,
        localPath: repoDir,
      })),
    };

    const store = new FileRunStore(stateDir);
    const engine = new DefaultBlueprintEngine({
      store,
      runners: new DefaultRunnerManager({ stateRoots: [stateDir] }),
      harnesses: new DefaultHarnessRegistry({
        claude: { binaryPath: claudeBin },
        agy: { binaryPath: agyBin },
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
      const wi1 = await engine.startWorkItem({
        factory,
        title: "Merged PR #1",
        prompt: "COST_TEN implement fix 1",
      });
      expect(wi1.status).toBe("waiting_human");
      const wi1Done = await engine.resumeGate({
        factory,
        workItemId: wi1.id,
        gateId: wi1.openGateId!,
        answer: "merged",
        answeredBy: "reviewer",
      });
      expect(wi1Done.status).toBe("completed");

      const wi2 = await engine.startWorkItem({
        factory,
        title: "Merged PR #2",
        prompt: "COST_THIRTY implement fix 2",
      });
      expect(wi2.status).toBe("waiting_human");
      const wi2Done = await engine.resumeGate({
        factory,
        workItemId: wi2.id,
        gateId: wi2.openGateId!,
        answer: "merged",
        answeredBy: "reviewer",
      });
      expect(wi2Done.status).toBe("completed");

      const wi3 = await engine.startWorkItem({
        factory,
        title: "Investigation (no PR merged)",
        prompt: "COST_TWENTY_NO_PR investigate alert",
      });
      expect(wi3.status).toBe("waiting_human");
      const wi3Done = await engine.resumeGate({
        factory,
        workItemId: wi3.id,
        gateId: wi3.openGateId!,
        answer: "skipped",
        answeredBy: "operator",
      });
      expect(wi3Done.status).toBe("completed");

      const metricsRes = await fetch(`${addr.url}/api/v1/metrics`);
      expect(metricsRes.status).toBe(200);
      const metrics = (await metricsRes.json()) as FactoryMetricsSummary;

      expect(metrics.totalWorkItems).toBe(3);
      expect(metrics.byStatus.completed).toBe(3);
      expect(metrics.totalCostUsd).toBeCloseTo(60, 5);
      expect(metrics.mergedPullRequests).toBe(2);
      expect(metrics.costPerMergedPrUsd).toBeCloseTo(30, 5);
    } finally {
      await apiServer.stop();
    }
  }, 45_000);

  it("collects 3 failed repo-conventions scores, updates SKILL.md on an isolated branch, and opens a non-merged PR citing all 3 failed score IDs", async () => {
    const { repoDir, bareRemoteDir, pinnedSha } = await initS7RepoWithBareRemote("of-s7-si-");
    const scratchDir = await makeTempDir("of-s7-si-rt-");
    const factoryDir = join(scratchDir, "factory");
    const stateDir = join(scratchDir, "state");
    const traceFile = join(scratchDir, "trace.jsonl");

    await seedS7Factory({ factoryDir, pinnedSha });
    const claudeBin = await writeS7StandinScript({
      dir: scratchDir,
      driver: "claude-code",
      traceFile,
    });

    const compiler = new FactoryCompiler();
    const compiledRaw = await compiler.compile(factoryDir);
    const factory: CompiledFactory = {
      ...compiledRaw,
      repositories: compiledRaw.repositories.map((repo) => ({
        ...repo,
        localPath: repoDir,
      })),
    };

    const store = new FileRunStore(stateDir);
    const runners = new DefaultRunnerManager({ stateRoots: [stateDir] });
    const harnesses = new DefaultHarnessRegistry({
      claude: { binaryPath: claudeBin },
    });
    const engine = new DefaultBlueprintEngine({
      store,
      runners,
      harnesses,
      hooks: new DefaultHookEngine(),
    });
    const scorerEngine = new DefaultScorerEngine({
      store,
      harnesses,
      runners,
    });

    const createdWorkItemIds: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const paused = await engine.startWorkItem({
        factory,
        title: `Task ${String(i + 1)}`,
        prompt: "COST_TEN implement validation helper",
      });
      const done = await engine.resumeGate({
        factory,
        workItemId: paused.id,
        gateId: paused.openGateId!,
        answer: "merged",
        answeredBy: "reviewer",
      });
      createdWorkItemIds.push(done.id);

      const scores = await scorerEngine.evaluateEligible({
        factory,
        workItem: done,
      });
      expect(scores).toHaveLength(1);
      expect(scores[0]?.scorerSlug).toBe("repo-conventions");
      expect(scores[0]?.passed).toBe(false);
      expect(scores[0]?.score).toBe(0.2);
      expect(scores[0]?.rationale).toBe("missing error-code prefix");
    }

    const openedPrs: Record<string, unknown>[] = [];
    let mergeAttempted = false;
    const mockGitHubServer = createServer(async (req, res) => {
      const url = req.url ?? "/";
      const method = req.method ?? "GET";
      if (method === "GET" && url.includes("/pulls?")) {
        writeJson(res, 200, []);
        return;
      }
      if (method === "POST" && url.endsWith("/pulls")) {
        const body = await readJsonBody(req);
        openedPrs.push(body);
        writeJson(res, 201, {
          id: 808,
          number: 88,
          html_url: "https://github.com/open-factory/s7-app/pull/88",
          title: body["title"],
          state: "open",
          head: { ref: body["head"], sha: pinnedSha },
          base: { ref: body["base"] },
        });
        return;
      }
      if (method === "PUT" && url.endsWith("/merge")) {
        mergeAttempted = true;
        writeJson(res, 200, { merged: true, sha: pinnedSha });
        return;
      }
      writeJson(res, 404, { message: "Not found" });
    });

    await new Promise<void>((resolve) => {
      mockGitHubServer.listen(0, "127.0.0.1", () => resolve());
    });
    const ghPort = (mockGitHubServer.address() as { readonly port: number }).port;

    try {
      const forges = new DefaultForgeRegistry([
        new GitHubForgeAdapter({
          apiBaseUrl: "http://127.0.0.1:" + String(ghPort),
          tokenProvider: () => "ghp_s7_mock_token",
        }),
      ]);

      const loop = new DefaultSelfImprovementLoop({
        store,
        runners,
        forges,
        workerExecutor: async (input) => {
          const checkoutDir = input.lease.repos[0]!.checkoutPath;
          const skillPath = join(checkoutDir, "skills", "repo-conventions", "SKILL.md");
          const existing = await readFile(skillPath, "utf8");
          const updated =
            `${existing.trimEnd()}\n` +
            "- Always prefix thrown validation errors with `OF_ERR_`.\n";
          await writeFile(skillPath, updated, "utf8");
          await runGit(checkoutDir, ["add", "skills/repo-conventions/SKILL.md"]);
          await runGit(checkoutDir, [
            "commit",
            "-m",
            "docs(skills): require OF_ERR_ prefix on validation errors",
          ]);
          return {
            summary:
              "Updated skills/repo-conventions/SKILL.md to require OF_ERR_ prefixes on all thrown validation errors.",
            targetFiles: ["skills/repo-conventions/SKILL.md"],
          };
        },
      });

      const belowThreshold = await loop.collectFailedScores({
        scorerSlug: "repo-conventions",
        minFailures: 4,
      });
      expect(belowThreshold).toHaveLength(0);

      const failedScores = await loop.collectFailedScores({
        scorerSlug: "repo-conventions",
        minFailures: 3,
      });
      expect(failedScores).toHaveLength(3);

      const proposal = await loop.proposeImprovements({
        factory,
        failedScores,
        openPullRequest: true,
      });

      expect(proposal.status).toBe("pr_opened");
      expect(proposal.targetFiles).toEqual(["skills/repo-conventions/SKILL.md"]);
      expect(proposal.patchBranch).toBeDefined();
      expect(proposal.pullRequestUrl).toBe(
        "https://github.com/open-factory/s7-app/pull/88",
      );
      expect(mergeAttempted).toBe(false);
      expect(openedPrs).toHaveLength(1);

      const prBody = String(openedPrs[0]?.["body"] ?? "");
      for (const score of failedScores) {
        expect(proposal.failedScoreIds).toContain(score.id);
        expect(prBody).toContain(score.id);
      }

      const pushedSkillContent = await runGit(bareRemoteDir, [
        "show",
        `${proposal.patchBranch!}:skills/repo-conventions/SKILL.md`,
      ]);
      expect(pushedSkillContent).toContain("OF_ERR_");

      const mainSkillContent = await runGit(bareRemoteDir, [
        "show",
        "main:skills/repo-conventions/SKILL.md",
      ]);
      expect(mainSkillContent).not.toContain("OF_ERR_");
    } finally {
      await new Promise<void>((resolve) => {
        mockGitHubServer.close(() => resolve());
      });
    }
  }, 45_000);

  it("pins benchmark tasks to exact 40-char SHA and proves optimized-hydrogen-config cuts cost 80% ($100 -> $20) at 100% pass rate", async () => {
    const { repoDir, pinnedSha, headSha } = await initS7RepoWithBareRemote("of-s7-bench-");
    expect(pinnedSha).toMatch(/^[0-9a-f]{40}$/);
    expect(headSha).not.toBe(pinnedSha);

    const scratchDir = await makeTempDir("of-s7-bench-rt-");
    const factoryDir = join(scratchDir, "factory");
    const stateDir = join(scratchDir, "state");
    const traceFile = join(scratchDir, "trace.jsonl");

    await seedS7Factory({ factoryDir, pinnedSha });
    const claudeBin = await writeS7StandinScript({
      dir: scratchDir,
      driver: "claude-code",
      traceFile,
    });
    const agyBin = await writeS7StandinScript({
      dir: scratchDir,
      driver: "agy",
      traceFile,
    });

    const compiler = new FactoryCompiler();
    const compiledRaw = await compiler.compile(factoryDir);
    const factory: CompiledFactory = {
      ...compiledRaw,
      repositories: compiledRaw.repositories.map((repo) => ({
        ...repo,
        localPath: repoDir,
      })),
    };

    const store = new FileRunStore(stateDir);
    const runners = new DefaultRunnerManager({ stateRoots: [stateDir] });
    const harnesses = new DefaultHarnessRegistry({
      claude: { binaryPath: claudeBin },
      agy: { binaryPath: agyBin },
    });
    const engine = new DefaultBlueprintEngine({
      store,
      runners,
      harnesses,
      hooks: new DefaultHookEngine(),
    });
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

    const suite = factory.benchmarks["model-swap"];
    expect(suite).toBeDefined();

    const report = await benchmarkRunner.runSuite({
      factory,
      suite: suite!,
    });

    expect(report.variants).toHaveLength(2);
    const heavy = report.variants.find(
      (v) => v.configName === "heavy-model-config",
    );
    const optimized = report.variants.find(
      (v) => v.configName === "optimized-hydrogen-config",
    );

    expect(heavy).toBeDefined();
    expect(optimized).toBeDefined();
    expect(heavy?.passRate).toBe(1);
    expect(optimized?.passRate).toBe(1);
    expect(heavy?.totalCostUsd).toBeCloseTo(100, 5);
    expect(optimized?.totalCostUsd).toBeCloseTo(20, 5);

    const savingsPct =
      ((heavy!.totalCostUsd - optimized!.totalCostUsd) / heavy!.totalCostUsd) * 100;
    expect(savingsPct).toBeCloseTo(80, 5);

    const traces = (await readFile(traceFile, "utf8"))
      .trim()
      .split(/\r?\n/)
      .map(
        (line) =>
          JSON.parse(line) as {
            readonly model: string;
            readonly targetContent: string;
          },
      );
    const benchmarkTraces = traces.filter(
      (t) =>
        t.model === "heavy-model-opus" || t.model === "gemini-hydrogen-high",
    );
    expect(benchmarkTraces).toHaveLength(2);
    expect(benchmarkTraces.every((t) => t.targetContent === "v1-pinned")).toBe(
      true,
    );

    const markdown = formatBenchmarkReportMarkdown(report);
    expect(markdown).toContain("heavy-model-config");
    expect(markdown).toContain("optimized-hydrogen-config");
    expect(markdown).toContain("100.0%");
    expect(markdown).toContain("$100.0000");
    expect(markdown).toContain("$20.0000");
  }, 45_000);
});
