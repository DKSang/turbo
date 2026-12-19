import { execFileSync, spawn } from "node:child_process";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  ClaudeCodeAdapter,
  CustomHarnessAdapter,
  DefaultAutomationRouter,
  DefaultBlueprintEngine,
  DefaultFactoryApiServer,
  DefaultHookEngine,
  DefaultNotificationDispatcher,
  DefaultScorerEngine,
  DefaultWebhookIngress,
  FactoryCompiler,
  FileRunStore,
  LocalWorktreeRunner,
  closeSentryTelemetry,
  createHarnessRegistry,
  initSentryTelemetry,
} from "../dist/index.js";

const DEFAULT_REPORT_PATH =
  "C:\\Users\\sanbo\\.gemini\\antigravity\\brain\\86b9564b-3da0-4012-8e3a-c9524e82f145\\scratch\\live-connections-report.json";

function computeRunDurationMs(run) {
  if (!run?.startedAt || !run?.finishedAt) {
    return 0;
  }
  const diff = Date.parse(run.finishedAt) - Date.parse(run.startedAt);
  return Number.isFinite(diff) && diff > 0 ? diff : 0;
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function redactDsn(dsn) {
  return dsn.replace(/\/\/([^@]+)@/g, "//<REDACTED>@");
}

function redactSecrets(value, secrets) {
  if (typeof value === "string") {
    let out = redactDsn(value);
    for (const secret of secrets) {
      if (secret && secret.length > 0) {
        out = out.split(secret).join("<REDACTED>");
      }
    }
    return out;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSecrets(item, secrets));
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactSecrets(v, secrets);
    }
    return out;
  }
  return value;
}

function resolveUserBin(envVar, relativeParts) {
  const override = process.env[envVar]?.trim();
  if (override) {
    return override;
  }
  const base = process.env.USERPROFILE?.trim() || homedir();
  return join(base, ...relativeParts);
}

function fetchLiveSentryDsn(sentryBin) {
  const raw = execFileSync(
    sentryBin,
    ["api", "/projects/ptit-4l/open-factory/keys/"],
    { encoding: "utf8" },
  );
  const keys = JSON.parse(raw);
  assert(Array.isArray(keys) && keys.length > 0, "Sentry API returned no project keys");
  const active = keys.find((k) => k?.isActive && k?.dsn?.public) ?? keys[0];
  const dsn = active?.dsn?.public;
  assert(typeof dsn === "string" && dsn.startsWith("https://"), "Active Sentry DSN missing");
  return {
    dsn,
    dsnUsername: new URL(dsn).username,
    keyActive: Boolean(active?.isActive),
  };
}

function resolveStagedSettingsPath(workspaceDir, sessionId) {
  const hooksDir = join(resolve(workspaceDir), ".factory-hooks");
  const safeToken = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_") || "session";
  const safePath = join(hooksDir, `claude-settings-${safeToken}.json`);
  if (existsSync(safePath)) {
    return safePath;
  }
  const rawPath = join(hooksDir, `claude-settings-${sessionId}.json`);
  return existsSync(rawPath) ? rawPath : undefined;
}

function createObservedHookEngine(stagedLog) {
  const baseHooks = new DefaultHookEngine();
  return {
    async prepare(params) {
      const session = await baseHooks.prepare(params);
      const settingsPath = resolveStagedSettingsPath(
        params.workspaceDir,
        params.sessionId,
      );
      if (settingsPath && existsSync(settingsPath)) {
        const parsed = JSON.parse(readFileSync(settingsPath, "utf8"));
        stagedLog.push({
          workItemId: params.workItemId,
          sessionId: params.sessionId,
          workerName: params.worker.name,
          settingsFilePresent: true,
          hookEvents: Object.keys(parsed?.hooks ?? {}),
          sourceCount: session.sources.length,
        });
      }
      return session;
    },
  };
}

function cloneFactoryForWorkers(compiled, rootDir, overrides, scorerModel) {
  const workers = {};
  for (const [name, worker] of Object.entries(compiled.workers)) {
    workers[name] = {
      ...worker,
      ...overrides(worker),
    };
  }
  const automations = {};
  for (const [name, automation] of Object.entries(compiled.automations)) {
    automations[name] = {
      ...automation,
      ...overrides(automation),
    };
  }
  const runners = {};
  for (const [name, runner] of Object.entries(compiled.runners)) {
    runners[name] = {
      ...runner,
      setupCommands: [],
    };
  }
  const scorers = {};
  for (const [name, scorer] of Object.entries(compiled.scorers)) {
    scorers[name] = {
      ...scorer,
      ...(scorerModel !== undefined ? { model: scorerModel } : {}),
    };
  }
  return {
    ...compiled,
    rootDir,
    workers,
    automations,
    runners,
    scorers,
  };
}

function writeCustomWorkerScript(filePath) {
  const source = [
    'import { readFileSync } from "node:fs";',
    'const prompt = readFileSync(0, "utf8");',
    'if (prompt.includes("[LIVE_PILOT_OPEN_GATE]") && !prompt.includes("Human Answer:")) {',
    '  process.stdout.write(',
    '    JSON.stringify({',
    '      type: "result",',
    '      subtype: "success",',
    '      session_id: "custom-gate-session",',
    '      result: \'<factory-gate>{"gateName":"scoping","prompt":"Approve live pilot deployment gate via Teams?","outputs":"approved or rejected"}</factory-gate>\',',
    '      usage: { input_tokens: 12, output_tokens: 18 },',
    '    }) + "\\n"',
    '  );',
    '  process.exit(0);',
    '}',
    'if (prompt.includes("Select the single next stage") || prompt.includes("Select next transition")) {',
    '  process.stdout.write(',
    '    JSON.stringify({',
    '      type: "result",',
    '      subtype: "success",',
    '      session_id: "custom-route-session",',
    '      result: \'<factory-transition>{"toStage":"end","summary":"Gate resolved","outputs":{"result":"answered"}}</factory-transition>\',',
    '      usage: { input_tokens: 8, output_tokens: 10 },',
    '    }) + "\\n"',
    '  );',
    '  process.exit(0);',
    '}',
    'process.stdout.write(',
    '  JSON.stringify({',
    '    type: "result",',
    '    subtype: "success",',
    '    session_id: "custom-worker-session",',
    '    result: \'<factory-transition>{"toStage":"end","summary":"Webhook automation processed cleanly","outputs":{"goal":"answer","outcome":"answered","result":"answered","status":"pass","summary":"OK","answer":"Processed webhook payload"} }</factory-transition>\',',
    '    usage: { input_tokens: 15, output_tokens: 20 },',
    '  }) + "\\n"',
    ');',
  ].join("\n");
  writeFileSync(filePath, source, "utf8");
}

async function startTeamsReceiver() {
  const received = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    let parsed = raw;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = raw;
    }
    received.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: parsed,
      receivedAt: new Date().toISOString(),
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const addr = server.address();
  return {
    url: `http://127.0.0.1:${addr.port}/teams-webhook`,
    received,
    close: () =>
      new Promise((resolveClose, rejectClose) =>
        server.close((err) => (err ? rejectClose(err) : resolveClose())),
      ),
  };
}

async function runMcpIntrospection(repoRoot, stateDir, task1, task1RunId, task2, task2RunId) {
  const cliBin = resolve(repoRoot, "dist", "cli", "bin.js");
  assert(existsSync(cliBin), `Missing compiled CLI bin at ${cliBin}`);

  const child = spawn(
    process.execPath,
    [cliBin, "mcp", "--state-dir", stateDir, "--factory", repoRoot],
    {
      cwd: repoRoot,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );

  let stdoutBuffer = "";
  let stderrBuffer = "";
  const pending = new Map();

  child.stdout.on("data", (chunk) => {
    stdoutBuffer += chunk.toString("utf8");
    let idx = stdoutBuffer.indexOf("\n");
    while (idx !== -1) {
      const line = stdoutBuffer.slice(0, idx).trim();
      stdoutBuffer = stdoutBuffer.slice(idx + 1);
      if (line.length > 0) {
        const msg = JSON.parse(line);
        const waiter = pending.get(msg.id);
        if (waiter) {
          pending.delete(msg.id);
          waiter.resolve(msg);
        }
      }
      idx = stdoutBuffer.indexOf("\n");
    }
  });
  child.stderr.on("data", (chunk) => {
    stderrBuffer += chunk.toString("utf8");
  });

  const sendRequest = (id, method, params) =>
    new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectReq(new Error(`MCP request "${method}" (${id}) timed out`));
      }, 10_000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolveReq(msg);
        },
      });
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) })}\n`,
        "utf8",
      );
    });

  const sendNotification = (method, params) => {
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) })}\n`,
      "utf8",
    );
  };

  try {
    const initResp = await sendRequest(1, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "prove-live-connections", version: "0.2.0" },
    });
    assert(initResp.result?.protocolVersion === "2024-11-05", "MCP initialize failed");
    sendNotification("notifications/initialized");

    const listToolsResp = await sendRequest(2, "tools/list", {});
    const toolNames = (listToolsResp.result?.tools ?? []).map((t) => t.name);
    for (const expected of [
      "factory_list_runs",
      "factory_get_run",
      "factory_get_transcript",
      "factory_get_diff",
      "factory_list_scores",
      "factory_get_metrics",
    ]) {
      assert(toolNames.includes(expected), `MCP tools/list missing ${expected}`);
    }

    const callTool = async (id, name, args) => {
      const resp = await sendRequest(id, "tools/call", { name, arguments: args });
      assert(!resp.error, `MCP tool ${name} returned RPC error: ${JSON.stringify(resp.error)}`);
      assert(!resp.result?.isError, `MCP tool ${name} returned toolError: ${resp.result?.content?.[0]?.text}`);
      return JSON.parse(resp.result.content[0].text);
    };

    const runsList = await callTool(3, "factory_list_runs", {});
    assert(runsList.total >= 5, `Expected >= 5 work items in MCP store, got ${runsList.total}`);

    const task1Details = await callTool(4, "factory_get_run", { workItemId: task1.id });
    assert(task1Details.workItem?.id === task1.id, "MCP factory_get_run workItemId mismatch");
    assert(task1Details.runs?.length >= 1, "MCP factory_get_run missing runs");

    const task1Transcript = await callTool(5, "factory_get_transcript", {
      workItemId: task1.id,
      runId: task1RunId,
    });
    assert(
      typeof task1Transcript.transcript === "string" && task1Transcript.transcript.length > 0,
      "MCP factory_get_transcript empty",
    );

    const task2Diff = await callTool(6, "factory_get_diff", {
      workItemId: task2.id,
      runId: task2RunId,
    });
    assert(
      typeof task2Diff.diff === "string" && task2Diff.diff.includes("docs/live-pilot-proof.txt"),
      "MCP factory_get_diff missing live proof diff",
    );

    const task2Scores = await callTool(7, "factory_list_scores", {
      workItemId: task2.id,
    });
    assert(task2Scores.total >= 1, "MCP factory_list_scores returned 0 scores");

    const metrics = await callTool(8, "factory_get_metrics", {});
    assert(metrics.totalWorkItems >= 6, "MCP factory_get_metrics totalWorkItems mismatch");
    assert(metrics.byStatus?.failed === 0, `Expected 0 failed work items, got ${metrics.byStatus?.failed}`);

    child.stdin.end();
    const exitCode = await new Promise((resolveExit) => {
      child.once("exit", (code) => resolveExit(code ?? 0));
    });
    assert(exitCode === 0, `MCP server exited with code ${exitCode}: ${stderrBuffer}`);

    return {
      protocolVersion: initResp.result.protocolVersion,
      serverInfo: initResp.result.serverInfo,
      toolCount: toolNames.length,
      toolNames,
      listedWorkItemCount: runsList.total,
      task1RunCount: task1Details.runs.length,
      task1TranscriptLines: task1Transcript.transcript.trim().split(/\r?\n/).length,
      task2DiffBytes: Buffer.byteLength(task2Diff.diff, "utf8"),
      task2ScoresCount: task2Scores.total,
      metrics,
      exitCode,
    };
  } finally {
    if (!child.killed) {
      child.kill();
    }
  }
}

async function main() {
  const startedAt = new Date().toISOString();
  const repoRoot = resolve(process.cwd());
  const reportPath = process.env.LIVE_CONNECTIONS_REPORT_PATH || DEFAULT_REPORT_PATH;

  const claudeBin = resolveUserBin("CLAUDE_BIN", [".local", "bin", "claude.exe"]);
  const sentryBin = resolveUserBin("SENTRY_BIN", [".local", "bin", "sentry.exe"]);
  assert(existsSync(claudeBin), `Missing claude.exe at ${claudeBin}`);
  assert(existsSync(sentryBin), `Missing sentry.exe at ${sentryBin}`);
  process.env.CLAUDE_BIN = claudeBin;

  const claudeVersion = execFileSync(claudeBin, ["--version"], { encoding: "utf8" }).trim();
  const sentryVersion = execFileSync(sentryBin, ["--version"], { encoding: "utf8" }).trim();
  const sentryKeyInfo = fetchLiveSentryDsn(sentryBin);

  const apiToken = randomBytes(24).toString("hex");
  const githubWebhookSecret = randomBytes(24).toString("hex");
  const adoWebhookSecret = randomBytes(24).toString("hex");
  const sentryWebhookSecret = randomBytes(24).toString("hex");
  const teamsOutgoingSecret = randomBytes(32).toString("base64");
  const sensitiveValues = [
    sentryKeyInfo.dsn,
    sentryKeyInfo.dsnUsername,
    apiToken,
    githubWebhookSecret,
    adoWebhookSecret,
    sentryWebhookSecret,
    teamsOutgoingSecret,
    process.env.SENTRY_AUTH_TOKEN,
    process.env.SENTRY_DSN,
  ].filter(Boolean);

  const tempRoot = mkdtempSync(join(tmpdir(), "turbo-live-pilot-"));
  const stateDir = join(tempRoot, "state");
  const factoryRuntimeRoot = join(tempRoot, "factory-root");
  const customWorkerPath = join(tempRoot, "custom-worker.mjs");
  writeCustomWorkerScript(customWorkerPath);

  const stagedHooksLog = [];
  let apiServer;
  let teamsReceiver;
  let telemetry;

  try {
    const compiler = new FactoryCompiler();
    const compiled = await compiler.compile(repoRoot);
    const liveFactory = cloneFactoryForWorkers(
      compiled,
      factoryRuntimeRoot,
      () => ({
        model: "sonnet",
        harness: {
          type: "claude-code",
          model: "sonnet",
          auth: { source: "environment" },
        },
        secrets: [],
      }),
      "sonnet",
    );
    const rawWebhookFactory = cloneFactoryForWorkers(compiled, factoryRuntimeRoot, () => ({
      model: "custom",
      harness: {
        type: "custom",
        model: "custom",
        command: process.execPath,
        args: [customWorkerPath],
        auth: { source: "environment" },
      },
      secrets: [],
    }));
    const webhookFactory = {
      ...rawWebhookFactory,
      blueprint: {
        ...rawWebhookFactory.blueprint,
        stages: {
          ...rawWebhookFactory.blueprint.stages,
          work: {
            ...rawWebhookFactory.blueprint.stages.work,
            gates: [],
            to: [{ stage: "end", unconditional: true }],
          },
        },
      },
    };

    const store = new FileRunStore(stateDir);
    const hooks = createObservedHookEngine(stagedHooksLog);
    const runners = new LocalWorktreeRunner({
      stateRoots: [factoryRuntimeRoot],
      remoteUrlMap: {
        "open-factory/turbo": repoRoot,
        "open-factory/turbo-enterprise": repoRoot,
      },
    });

    const liveHarnesses = createHarnessRegistry({
      claudeCode: new ClaudeCodeAdapter({ binaryPath: claudeBin }),
    });
    const liveEngine = new DefaultBlueprintEngine({
      store,
      runners,
      harnesses: liveHarnesses,
      hooks,
    });

    console.log("[Flow 1.1] Starting live Task 1 (research via real claude.exe)...");
    const task1 = await liveEngine.startWorkItem({
      factory: liveFactory,
      title: "Live Pilot Research: Contracts Index",
      entryStage: "research",
      prompt: [
        "Inspect `src/contracts/index.ts` in your current checkout.",
        "List the exact module export paths re-exported from `src/contracts/index.ts` in 4-6 concise bullet points.",
        "Do NOT modify any files.",
        "End your final response with this exact XML block:",
        '<factory-transition>{"toStage":"end","summary":"Listed src/contracts/index.ts module exports","outputs":{"outcome":"answered","answer":"Listed contracts re-exports from src/contracts/index.ts"}}</factory-transition>',
      ].join("\n"),
    });
    assert(task1.status === "completed", `Task 1 expected completed, got ${task1.status}: ${task1.error ?? ""}`);

    const task1Runs = await store.listWorkerRuns(task1.id);
    assert(task1Runs.length >= 1, "Task 1 expected at least 1 worker run");
    const task1Run = task1Runs[0];
    const task1TranscriptPath = join(
      stateDir,
      "work-items",
      task1.id,
      "runs",
      `${task1Run.runId}.transcript.jsonl`,
    );
    assert(existsSync(task1TranscriptPath), `Missing Task 1 NDJSON transcript at ${task1TranscriptPath}`);
    const task1Transcript = await store.getRunTranscript(task1.id, task1Run.runId);
    assert(task1Transcript && task1Transcript.trim().length > 0, "Task 1 transcript is empty");
    const task1Tokens =
      (task1Run.usage?.inputTokens ?? 0) +
      (task1Run.usage?.outputTokens ?? 0) +
      (task1Run.usage?.cacheReadTokens ?? 0) +
      (task1Run.usage?.cacheWriteTokens ?? 0);
    const task1DurationMs = computeRunDurationMs(task1Run);
    assert(task1DurationMs > 0, "Task 1 durationMs must be > 0");
    assert(task1Tokens > 0, "Task 1 token usage must be > 0");
    assert(
      stagedHooksLog.some((entry) => entry.workItemId === task1.id && entry.settingsFilePresent),
      "Task 1 staged Claude hook settings were not observed",
    );

    console.log("[Flow 1.1b] Running live engine.askForeman() on Task 1...");
    const foremanQa = await liveEngine.askForeman({
      factory: liveFactory,
      workItemId: task1.id,
      question: "Which file under src/contracts/ defines WorkItemRecord? Answer in 1 concise sentence.",
    });
    assert(
      typeof foremanQa.answer === "string" && foremanQa.answer.trim().length > 0,
      "askForeman returned an empty answer",
    );

    const task2Factory = {
      ...liveFactory,
      blueprint: {
        ...liveFactory.blueprint,
        stages: {
          ...liveFactory.blueprint.stages,
          work: {
            ...liveFactory.blueprint.stages.work,
            gates: [],
            to: [{ stage: "end", unconditional: true }],
          },
        },
      },
    };

    console.log("[Flow 1.2] Starting live Task 2 (implement via real claude.exe -> git diff -> score)...");
    const task2Completed = await liveEngine.startWorkItem({
      factory: task2Factory,
      title: "Live Pilot Implement: Proof Artifact & Diff",
      entryStage: "implement",
      prompt: [
        "In your leased git worktree checkout, create a new file `docs/live-pilot-proof.txt` containing `turbo-live-pilot-v0.2.0`.",
        'Then run `git add docs/live-pilot-proof.txt` and `git commit -m "chore: live pilot proof"` in the worktree (do NOT push).',
        "Immediately after committing, finish by emitting this exact XML block:",
        '<factory-transition>{"toStage":"end","summary":"Committed docs/live-pilot-proof.txt on leased factory branch","outputs":{"needs_triage":false,"review_decision":"skip","security_surface":"none","change":"Created and committed docs/live-pilot-proof.txt"}}</factory-transition>',
      ].join("\n"),
    });
    assert(
      task2Completed.status === "completed",
      `Task 2 expected completed after implement, got ${task2Completed.status}: ${task2Completed.error ?? ""}`,
    );
    assert(
      !existsSync(join(repoRoot, "docs", "live-pilot-proof.txt")),
      "Host repository was unexpectedly modified by leased worktree task",
    );

    const task2Runs = await store.listWorkerRuns(task2Completed.id);
    const task2ImplementRun = task2Runs.find((r) => r.stageName === "implement") ?? task2Runs[0];
    assert(task2ImplementRun, "Task 2 missing implement run record");
    const task2Diff = await store.getRunDiff(task2Completed.id, task2ImplementRun.runId);
    assert(
      typeof task2Diff === "string" && task2Diff.includes("docs/live-pilot-proof.txt"),
      "Task 2 store.getRunDiff() missing docs/live-pilot-proof.txt unified diff",
    );

    console.log("[Flow 1.2b] Evaluating Task 2 via DefaultScorerEngine (real claude.exe judge)...");
    const scorerEngine = new DefaultScorerEngine({
      store,
      harnesses: liveHarnesses,
      runners,
      hooks,
      defaultDriver: "claude-code",
      defaultModel: "sonnet",
    });
    const stageScorer = liveFactory.scorers["stage-discipline"];
    assert(stageScorer, "stage-discipline scorer missing from compiled factory");
    const task2RunsAfter = await store.listWorkerRuns(task2Completed.id);
    const task2EventsAfter = await store.listEvents(task2Completed.id);
    const scoreRecord = await scorerEngine.evaluate({
      factory: task2Factory,
      scorer: stageScorer,
      workItem: task2Completed,
      runs: task2RunsAfter,
      events: task2EventsAfter,
    });
    const persistedScores = await store.listScores({ workItemId: task2Completed.id });
    assert(persistedScores.length >= 1, "ScoreRecord was not persisted in RunStore");

    console.log("[Flow 2 & 3] Starting Teams receiver, Sentry telemetry, and DefaultFactoryApiServer...");
    teamsReceiver = await startTeamsReceiver();
    telemetry = initSentryTelemetry({
      dsn: sentryKeyInfo.dsn,
      environment: "live-pilot",
      release: "turbo@0.2.0",
    });
    assert(telemetry.enabled, "Sentry telemetry reporter did not initialize");

    const webhookHarnesses = createHarnessRegistry({
      custom: new CustomHarnessAdapter(),
    });
    const notifications = new DefaultNotificationDispatcher({
      teamsWebhookUrl: teamsReceiver.url,
    });
    const webhookEngine = new DefaultBlueprintEngine({
      store,
      runners,
      harnesses: webhookHarnesses,
      hooks,
      notifications,
    });
    const secretMap = {
      GITHUB_WEBHOOK_SECRET: githubWebhookSecret,
      ADO_WEBHOOK_SECRET: adoWebhookSecret,
      SENTRY_WEBHOOK_SECRET: sentryWebhookSecret,
      TEAMS_OUTGOING_SECRET: teamsOutgoingSecret,
    };
    const webhookIngress = new DefaultWebhookIngress({
      resolveSecret: (name) => secretMap[name],
      stateFilePath: join(stateDir, "webhooks", "deliveries.json"),
    });
    const automationRouter = new DefaultAutomationRouter({
      engine: webhookEngine,
      store,
    });

    apiServer = new DefaultFactoryApiServer({
      factory: webhookFactory,
      store,
      engine: webhookEngine,
      webhookIngress,
      automationRouter,
      authToken: apiToken,
      telemetry,
      host: "127.0.0.1",
      port: 0,
    });
    const addr = await apiServer.start();

    const unauthMetricsRes = await fetch(`${addr.url}/api/v1/metrics`);
    assert(unauthMetricsRes.status === 401, `Expected 401 for unauthenticated metrics, got ${unauthMetricsRes.status}`);
    const authMetricsRes = await fetch(`${addr.url}/api/v1/metrics`, {
      headers: { authorization: `Bearer ${apiToken}` },
    });
    assert(authMetricsRes.status === 200, `Expected 200 for authenticated metrics, got ${authMetricsRes.status}`);

    const sentryDeliveryId = `sentry-live-pilot-${randomUUID()}`;
    const sentryPayload = Buffer.from(
      JSON.stringify({
        action: "triggered",
        data: {
          event: {
            event_id: randomUUID(),
            title: "LivePilotTestError: Synthetic Sentry alert probe",
            culprit: "src/api/index.ts",
          },
        },
        project: { slug: "open-factory" },
      }),
      "utf8",
    );
    const sentrySig = createHmac("sha256", sentryWebhookSecret).update(sentryPayload).digest("hex");

    const sentryRes = await fetch(`${addr.url}/webhooks/sentry-alerts`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "sentry-hook-signature": sentrySig,
        "request-id": sentryDeliveryId,
      },
      body: sentryPayload,
    });
    assert(sentryRes.status === 202, `Expected 202 for Sentry webhook, got ${sentryRes.status}`);
    const sentryBody = await sentryRes.json();
    assert(
      Array.isArray(sentryBody.dispatchedWorkItemIds) && sentryBody.dispatchedWorkItemIds.length === 1,
      "Sentry webhook did not dispatch sentry-incident automation",
    );
    assert(
      sentryBody.workItems?.[0]?.status === "completed",
      `Sentry work item expected completed, got ${sentryBody.workItems?.[0]?.status}: ${sentryBody.workItems?.[0]?.error ?? ""}`,
    );

    const sentryReplayRes = await fetch(`${addr.url}/webhooks/sentry-alerts`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "sentry-hook-signature": sentrySig,
        "request-id": sentryDeliveryId,
      },
      body: sentryPayload,
    });
    assert(sentryReplayRes.status === 409, `Expected 409 replay rejection, got ${sentryReplayRes.status}`);
    const sentryReplayBody = await sentryReplayRes.json();
    assert(sentryReplayBody.replay === true, "Sentry 409 response missing replay: true");

    const sentryMessageId = telemetry.captureMessage(
      "Turbo Open Factory v0.2.0 live-pilot telemetry verification",
      "info",
      { component: "prove-live-connections", sentryWebhookWorkItemId: sentryBody.dispatchedWorkItemIds[0] },
    );
    telemetry.recordMetric("count", "factory.live_pilot.executions", 1, {
      environment: "live-pilot",
    });
    const sentryFlushed = await telemetry.flush(5000);
    assert(sentryFlushed === true, "Sentry telemetry flush returned false");

    const ghPayload = Buffer.from(
      JSON.stringify({
        action: "opened",
        issue: { number: 2026, title: "Live pilot GitHub issue triage" },
        repository: { full_name: "open-factory/turbo" },
      }),
      "utf8",
    );
    const ghSig = `sha256=${createHmac("sha256", githubWebhookSecret).update(ghPayload).digest("hex")}`;
    const ghRes = await fetch(`${addr.url}/webhooks/github-events`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": ghSig,
        "x-github-delivery": randomUUID(),
        "x-github-event": "issues",
      },
      body: ghPayload,
    });
    assert(ghRes.status === 202, `Expected 202 for GitHub webhook, got ${ghRes.status}`);
    const ghBody = await ghRes.json();
    assert(ghBody.dispatchedWorkItemIds?.length >= 1, "GitHub webhook did not dispatch work item");
    assert(
      ghBody.workItems?.[0]?.status === "completed",
      `GitHub work item expected completed, got ${ghBody.workItems?.[0]?.status}: ${ghBody.workItems?.[0]?.error ?? ""}`,
    );

    const adoPayload = Buffer.from(
      JSON.stringify({
        eventType: "git.pullrequest.commented",
        resource: { pullRequestId: 404, comment: "Live pilot ADO feedback" },
      }),
      "utf8",
    );
    const adoSig = `sha256=${createHmac("sha256", adoWebhookSecret).update(adoPayload).digest("hex")}`;
    const adoRes = await fetch(`${addr.url}/webhooks/ado-events`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-vss-signature": adoSig,
        "x-azure-devops-delivery": randomUUID(),
      },
      body: adoPayload,
    });
    assert(adoRes.status === 202, `Expected 202 for ADO webhook, got ${adoRes.status}`);
    const adoBody = await adoRes.json();
    assert(adoBody.dispatchedWorkItemIds?.length >= 1, "ADO webhook did not dispatch work item");
    assert(
      adoBody.workItems?.[0]?.status === "completed",
      `ADO work item expected completed, got ${adoBody.workItems?.[0]?.status}: ${adoBody.workItems?.[0]?.error ?? ""}`,
    );

    console.log("[Flow 3] Triggering human gate -> Teams Adaptive Card -> Teams HMAC unblock...");
    const gatedCreateRes = await fetch(`${addr.url}/api/v1/work-items`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiToken}`,
      },
      body: JSON.stringify({
        title: "Live Pilot Teams Gate Verification",
        entryStage: "triage",
        prompt: "[LIVE_PILOT_OPEN_GATE] Open a human approval gate for Teams Adaptive Card verification.",
      }),
    });
    assert(gatedCreateRes.status === 201, `Expected 201 creating gated work item, got ${gatedCreateRes.status}`);
    const gatedWorkItem = await gatedCreateRes.json();
    assert(
      gatedWorkItem.status === "waiting_human" && gatedWorkItem.openGateId,
      `Expected waiting_human gate, got ${gatedWorkItem.status}: ${gatedWorkItem.error ?? ""}`,
    );

    const teamsCardMessage = teamsReceiver.received.find(
      (msg) =>
        msg.body?.attachments?.[0]?.contentType === "application/vnd.microsoft.card.adaptive" &&
        JSON.stringify(msg.body).includes(gatedWorkItem.openGateId),
    );
    assert(teamsCardMessage, "Local Teams receiver did not receive outbound Adaptive Card for open gate");

    const teamsReplyPayload = Buffer.from(
      JSON.stringify({
        type: "message",
        text: `gate ${gatedWorkItem.openGateId}: approved`,
        workItemId: gatedWorkItem.id,
        gateId: gatedWorkItem.openGateId,
        answer: "approved",
        user: "teams-live-operator",
      }),
      "utf8",
    );
    const teamsHmac = createHmac("sha256", Buffer.from(teamsOutgoingSecret, "base64"))
      .update(teamsReplyPayload)
      .digest("base64");
    const teamsReplyRes = await fetch(`${addr.url}/webhooks/teams-events`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `HMAC ${teamsHmac}`,
      },
      body: teamsReplyPayload,
    });
    if (teamsReplyRes.status !== 202) {
      const errText = await teamsReplyRes.text();
      throw new Error(`Expected 202 for Teams outgoing webhook, got ${teamsReplyRes.status}: ${errText}`);
    }
    const teamsReplyBody = await teamsReplyRes.json();

    const unblockedCheckRes = await fetch(`${addr.url}/api/v1/work-items/${gatedWorkItem.id}`, {
      headers: { authorization: `Bearer ${apiToken}` },
    });
    assert(unblockedCheckRes.status === 200, "Failed to fetch unblocked work item");
    const unblockedItem = await unblockedCheckRes.json();
    assert(
      unblockedItem.status === "completed",
      `Expected Teams-unblocked work item to be completed, got ${unblockedItem.status}`,
    );

    console.log("[Flow 4] Running live turbo mcp stdio JSON-RPC 2.0 introspection...");
    const mcpReport = await runMcpIntrospection(
      repoRoot,
      stateDir,
      task1,
      task1Run.runId,
      task2Completed,
      task2ImplementRun.runId,
    );

    const report = redactSecrets(
      {
        schemaVersion: "0.2.0",
        executedAt: startedAt,
        completedAt: new Date().toISOString(),
        environment: {
          platform: process.platform,
          nodeVersion: process.version,
          claudeVersion,
          sentryCliVersion: sentryVersion,
          sentryProject: "ptit-4l/open-factory",
          sentryKeyActive: sentryKeyInfo.keyActive,
          sentryDsnRedacted: redactDsn(sentryKeyInfo.dsn),
          hostRepoClean: !existsSync(join(repoRoot, "docs", "live-pilot-proof.txt")),
        },
        flow1ClaudeRuntime: {
          task1: {
            workItemId: task1.id,
            status: task1.status,
            runId: task1Run.runId,
            model: task1Run.model,
            durationMs: task1DurationMs,
            usage: task1Run.usage,
            transcriptLines: task1Transcript.trim().split(/\r?\n/).length,
            stagedHooksObserved: stagedHooksLog.filter((e) => e.workItemId === task1.id),
            foremanSummary: task1.foremanSummary,
          },
          askForeman: {
            workItemId: task1.id,
            status: foremanQa.status,
            answer: foremanQa.answer,
          },
          task2: {
            workItemId: task2Completed.id,
            status: task2Completed.status,
            implementRunId: task2ImplementRun.runId,
            durationMs: computeRunDurationMs(task2ImplementRun),
            usage: task2ImplementRun.usage,
            diffBytes: Buffer.byteLength(task2Diff, "utf8"),
            diffPreview: task2Diff.slice(0, 600),
            scoreRecord: {
              id: scoreRecord.id,
              scorerSlug: scoreRecord.scorerSlug,
              label: scoreRecord.label,
              score: scoreRecord.score,
              passed: scoreRecord.passed,
              rationale: scoreRecord.rationale,
              model: scoreRecord.model,
              durationMs: scoreRecord.durationMs,
            },
            persistedScoreCount: persistedScores.length,
          },
        },
        flow2SentryCloud: {
          metricsUnauthStatus: unauthMetricsRes.status,
          metricsAuthStatus: authMetricsRes.status,
          sentryWebhookAcceptedStatus: sentryRes.status,
          sentryDispatchedWorkItemIds: sentryBody.dispatchedWorkItemIds,
          sentryReplayRejectedStatus: sentryReplayRes.status,
          sentryReplayFlag: sentryReplayBody.replay,
          sentryEventId: sentryMessageId,
          sentryTelemetryFlushed: sentryFlushed,
        },
        flow3WebhooksAndTeamsGate: {
          githubWebhookStatus: ghRes.status,
          githubDispatchedWorkItemIds: ghBody.dispatchedWorkItemIds,
          adoWebhookStatus: adoRes.status,
          adoDispatchedWorkItemIds: adoBody.dispatchedWorkItemIds,
          gatedWorkItemId: gatedWorkItem.id,
          openGateId: gatedWorkItem.openGateId,
          teamsAdaptiveCardReceived: true,
          teamsCardTitle: teamsCardMessage.body.attachments[0].content.body?.[0]?.text,
          teamsWebhookUnblockStatus: teamsReplyRes.status,
          teamsUnblockDispatchedIds: teamsReplyBody.dispatchedWorkItemIds,
          finalGateWorkItemStatus: unblockedItem.status,
        },
        flow4McpStdio: mcpReport,
      },
      sensitiveValues,
    );

    mkdirSync(dirname(reportPath), { recursive: true });
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.log(`[PASS] Live operational connections verified. Report written to ${reportPath}`);
    console.log(
      JSON.stringify(
        {
          task1Status: report.flow1ClaudeRuntime.task1.status,
          task1DurationMs: report.flow1ClaudeRuntime.task1.durationMs,
          task2Status: report.flow1ClaudeRuntime.task2.status,
          task2Score: report.flow1ClaudeRuntime.task2.scoreRecord.score,
          sentryWebhook: `${report.flow2SentryCloud.sentryWebhookAcceptedStatus}/${report.flow2SentryCloud.sentryReplayRejectedStatus}`,
          sentryFlushed: report.flow2SentryCloud.sentryTelemetryFlushed,
          teamsGateFinalStatus: report.flow3WebhooksAndTeamsGate.finalGateWorkItemStatus,
          mcpTools: report.flow4McpStdio.toolCount,
          mcpListedWorkItems: report.flow4McpStdio.listedWorkItemCount,
        },
        null,
        2,
      ),
    );
  } finally {
    if (apiServer) {
      await apiServer.stop().catch(() => undefined);
    }
    if (teamsReceiver) {
      await teamsReceiver.close().catch(() => undefined);
    }
    if (telemetry?.enabled) {
      await closeSentryTelemetry(2000).catch(() => undefined);
    }
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

await main();
