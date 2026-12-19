import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildBlueprintGraph,
  createFactoryApiServer,
  renderBlueprintDot,
  renderBlueprintMermaid,
} from "../../src/api/index.js";
import type {
  AutomationRouter,
  BlueprintEngine,
  CompiledFactory,
  FactoryMetricsSummary,
  GateCheckpoint,
  MetricsTimeseriesPoint,
  RunStore,
  ScorerEngine,
  TelemetryReporter,
  WebhookIngress,
  WorkItemRecord,
} from "../../src/contracts/index.js";

function createTestFactory(overrides?: Partial<CompiledFactory>): CompiledFactory {
  return {
    rootDir: "/tmp/factory",
    schemaVersion: "0.2.0",
    name: "test-factory",
    codeForges: ["github"],
    repositories: [],
    secrets: [],
    mcpServers: {},
    hooks: [],
    foremanWorker: "foreman",
    blueprint: {
      worker: "foreman",
      start: [
        { stage: "research", when: 'Question is "static" <read-only>', unconditional: false },
        { stage: "work", when: "Change request", unconditional: false },
      ],
      stageOrder: ["research", "work", "nightly_qa"],
      stages: {
        research: {
          kind: "leaf",
          name: "research",
          description: "Answer bounded question",
          worker: "researcher",
          inputs: "question",
          outputs: "outcome: one of answered or needs_worker",
          outputFields: [
            {
              name: "outcome",
              description: "Routing outcome",
              allowedValues: ["answered", "needs_worker"],
              required: true,
            },
          ],
          roleOverride: { model: "claude-haiku-4-5", reasoningLevel: "low" },
          prompt: "Investigate static sources.",
          promptFile: "stages/research.md",
          gates: [],
          to: [
            { stage: "work", when: "needs_worker", unconditional: false },
            { stage: "end", when: "answered", unconditional: false },
          ],
        },
        work: {
          kind: "scope",
          name: "work",
          description: "Nested engineering scope",
          worker: "task-worker",
          gates: [
            {
              name: "handoff",
              when: "result is pr_delivered",
              prompt: "Approve merge?",
              outputs: "merged or closed",
            },
          ],
          to: [{ stage: "end", unconditional: true }],
          scope: {
            worker: "task-worker",
            start: [{ stage: "inner", unconditional: true }],
            stageOrder: ["inner"],
            stages: {
              inner: {
                kind: "scope",
                name: "inner",
                worker: "task-worker",
                gates: [],
                to: [{ stage: "end", unconditional: true }],
                scope: {
                  worker: "task-worker",
                  start: [{ stage: "implement", unconditional: true }],
                  stageOrder: ["implement"],
                  stages: {
                    implement: {
                      kind: "leaf",
                      name: "implement",
                      worker: "task-worker",
                      prompt: "Implement the approved change.",
                      gates: [
                        {
                          name: "approval",
                          prompt: "Approve spec?",
                          outputs: "approved or declined",
                        },
                      ],
                      to: [{ stage: "end", unconditional: true }],
                    },
                  },
                },
              },
            },
          },
        },
        nightly_qa: {
          kind: "leaf",
          name: "nightly_qa",
          worker: "qa-worker",
          prompt: "Run nightly checks.",
          gates: [],
          to: [{ stage: "end", unconditional: true }],
        },
      },
    },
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

function createWorkItem(overrides?: Partial<WorkItemRecord>): WorkItemRecord {
  const now = "2026-12-19T00:00:00.000Z";
  return {
    id: "wi-1",
    factoryName: "test-factory",
    title: "Fix login bug",
    prompt: "Fix the login redirect loop",
    status: "running",
    entryType: "foreman",
    entryTarget: "foreman",
    currentStage: "implement",
    activeWorker: "task-worker",
    context: {},
    artifacts: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function createGate(overrides?: Partial<GateCheckpoint>): GateCheckpoint {
  return {
    id: "gate-1",
    workItemId: "wi-1",
    stageName: "implement",
    gateName: "approval",
    prompt: "Approve?",
    expectedOutputs: "approved",
    status: "open",
    openedAt: "2026-12-19T00:00:00.000Z",
    ...overrides,
  };
}

function createEmptyMetrics(): FactoryMetricsSummary {
  return {
    totalWorkItems: 1,
    byStatus: {
      queued: 0,
      running: 1,
      waiting_human: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
    },
    totalRuns: 1,
    totalDurationMs: 1000,
    totalCostUsd: 0.25,
    totalInputTokens: 100,
    totalOutputTokens: 50,
    hookDenials: 0,
    openGates: 0,
    mergedPullRequests: 0,
    costPerMergedPrUsd: null,
  };
}

function createMockDeps(options?: {
  items?: readonly WorkItemRecord[];
  gates?: readonly GateCheckpoint[];
  transcript?: string;
  diff?: string;
  timeseries?: readonly MetricsTimeseriesPoint[];
  omitOptionalStoreMethods?: boolean;
  askForeman?: BlueprintEngine["askForeman"];
  startWorkItem?: BlueprintEngine["startWorkItem"];
  resumeGate?: BlueprintEngine["resumeGate"];
  dispatch?: AutomationRouter["dispatch"];
  evaluateEligible?: ScorerEngine["evaluateEligible"];
}) {
  const items = new Map<string, WorkItemRecord>(
    (options?.items ?? [createWorkItem()]).map((item) => [item.id, item]),
  );
  const gates = new Map<string, GateCheckpoint>(
    (options?.gates ?? [createGate()]).map((gate) => [gate.id, gate]),
  );
  const getMetricsTimeseries = vi.fn(async () => options?.timeseries ?? []);
  const getRunTranscript = vi.fn(async () => options?.transcript);
  const getRunDiff = vi.fn(async () => options?.diff);

  const store: RunStore = {
    createWorkItem: async (input) => {
      const record: WorkItemRecord = {
        ...input,
        createdAt: "2026-12-19T00:00:00.000Z",
        updatedAt: "2026-12-19T00:00:00.000Z",
      };
      items.set(record.id, record);
      return record;
    },
    getWorkItem: async (id) => items.get(id),
    listWorkItems: async () => Array.from(items.values()),
    updateWorkItem: async (id, patch) => {
      const existing = items.get(id);
      if (existing === undefined) {
        throw new Error(`Missing ${id}`);
      }
      const next = { ...existing, ...patch };
      items.set(id, next);
      return next;
    },
    recordWorkerRun: async () => {},
    updateWorkerRun: async () => {},
    listWorkerRuns: async () => [],
    saveGateCheckpoint: async (gate) => {
      gates.set(gate.id, gate);
    },
    getGateCheckpoint: async (id) => gates.get(id),
    listOpenGates: async () => Array.from(gates.values()).filter((g) => g.status === "open"),
    appendEvent: async () => {},
    listEvents: async () => [],
    addArtifact: async () => {},
    recordScore: async () => {},
    listScores: async () => [],
    getMetricsSummary: async () => createEmptyMetrics(),
    ...(options?.omitOptionalStoreMethods
      ? {}
      : {
          getMetricsTimeseries,
          getRunTranscript,
          getRunDiff,
        }),
  };

  const engine: BlueprintEngine = {
    startWorkItem:
      options?.startWorkItem ??
      (async ({ prompt }) => createWorkItem({ id: "wi-new", prompt, status: "running" })),
    resumeGate:
      options?.resumeGate ??
      (async ({ workItemId }) => createWorkItem({ id: workItemId, status: "running" })),
    sendFollowup: async ({ workItemId }) => createWorkItem({ id: workItemId }),
    cancelWorkItem: async (workItemId) =>
      createWorkItem({ id: workItemId, status: "cancelled" }),
    ...(options?.askForeman !== undefined ? { askForeman: options.askForeman } : {}),
  };

  const webhookIngress: WebhookIngress = {
    verifyAndIngest: async ({ webhookName }) => ({
      valid: true,
      statusCode: 202,
      webhookName,
      deliveryId: "deliv-1",
      event: {
        id: "evt-1",
        provider: "github",
        event: "issues.opened",
        receivedAt: "2026-12-19T00:00:00.000Z",
        payload: {},
      },
    }),
  };

  const automationRouter: AutomationRouter = {
    match: () => [],
    dispatch: options?.dispatch ?? (async () => []),
  };

  const evaluateEligible = vi.fn(options?.evaluateEligible ?? (async () => []));
  const scorerEngine: ScorerEngine = {
    evaluate: vi.fn(),
    evaluateEligible,
  };

  return {
    store,
    engine,
    webhookIngress,
    automationRouter,
    scorerEngine,
    spies: {
      getMetricsTimeseries,
      getRunTranscript,
      getRunDiff,
      evaluateEligible,
    },
  };
}

describe("Blueprint graph projection and serializers", () => {
  it("projects nested scopes, terminals, metadata, edges, and disconnected stages", () => {
    const graph = buildBlueprintGraph(createTestFactory());

    expect(graph.factoryName).toBe("test-factory");
    expect(graph.foremanWorker).toBe("foreman");
    expect(graph.rootScopeId).toBe("root");
    expect(graph.scopes.map((s) => s.id)).toEqual([
      "root::work::inner",
      "root::work",
      "root",
    ]);

    const research = graph.nodes.find((n) => n.id === "root::research");
    expect(research?.kind).toBe("leaf");
    expect(research?.outputFields).toHaveLength(1);
    expect(research?.roleOverride).toEqual({
      model: "claude-haiku-4-5",
      reasoningLevel: "low",
    });
    expect(research?.prompt).toBe("Investigate static sources.");
    expect(research?.promptFile).toBe("stages/research.md");

    const nightly = graph.nodes.find((n) => n.id === "root::nightly_qa");
    expect(nightly).toBeDefined();
    expect(graph.edges.some((e) => e.to === "root::nightly_qa")).toBe(false);
    expect(
      graph.edges.some((e) => e.from === "root::nightly_qa" && e.to === "root::end"),
    ).toBe(true);

    const mermaid = renderBlueprintMermaid(graph);
    expect(mermaid).toContain("flowchart TD");
    expect(mermaid).toContain('subgraph sg_root__work["work [task-worker] | gate: handoff"]');
    expect(mermaid).toContain('subgraph sg_root__work__inner["inner [task-worker]"]');
    expect(mermaid).toContain("gate: approval");
    expect(mermaid).toContain("nightly_qa");
    expect(mermaid).toContain('#quot;static#quot; #lt;read-only#gt;');

    const dot = renderBlueprintDot(graph);
    expect(dot).toContain('digraph "test-factory" {');
    expect(dot).toContain('subgraph "cluster_root__work" {');
    expect(dot).toContain('label="work [task-worker]\\ngate: handoff";');
    expect(dot).not.toContain("\\\\ngate:");
    expect(dot).toContain('subgraph "cluster_root__work__inner" {');
    expect(dot).toContain('ltail="cluster_root__work"');
    expect(dot).toContain('lhead="cluster_root__work"');
    expect(dot).toContain("nightly_qa");
  });

  it("handles a factory without a blueprint", () => {
    const graph = buildBlueprintGraph(createTestFactory({ blueprint: undefined }));
    expect(graph.scopes).toHaveLength(1);
    expect(graph.nodes.map((n) => n.kind)).toEqual(["start", "end"]);
    expect(graph.edges).toEqual([]);
  });
});

describe("DefaultFactoryApiServer hardening and headless routes", () => {
  const originalToken = process.env["TURBO_API_TOKEN"];
  let activeServer: ReturnType<typeof createFactoryApiServer> | undefined;

  afterEach(async () => {
    if (originalToken === undefined) {
      delete process.env["TURBO_API_TOKEN"];
    } else {
      process.env["TURBO_API_TOKEN"] = originalToken;
    }
    if (activeServer !== undefined) {
      await activeServer.stop();
      activeServer = undefined;
    }
  });

  it("fails closed when binding to a non-loopback host without authToken", async () => {
    delete process.env["TURBO_API_TOKEN"];
    const deps = createMockDeps();
    const server = createFactoryApiServer({
      factory: createTestFactory(),
      store: deps.store,
      engine: deps.engine,
      webhookIngress: deps.webhookIngress,
      automationRouter: deps.automationRouter,
      host: "0.0.0.0",
      authToken: "   ",
    });

    await expect(server.start()).rejects.toThrow(/non-loopback host "0\.0\.0\.0"/);

    const allowedServer = createFactoryApiServer({
      factory: createTestFactory(),
      store: deps.store,
      engine: deps.engine,
      webhookIngress: deps.webhookIngress,
      automationRouter: deps.automationRouter,
      host: "0.0.0.0",
      allowUnauthenticatedPublicBind: true,
    });
    activeServer = allowedServer;
    const addr = await allowedServer.start();
    expect(addr.port).toBeGreaterThan(0);
  });

  it("enforces constant-time Bearer auth on /api/v1/* while keeping /healthz and /webhooks open and GET / returning 404", async () => {
    process.env["TURBO_API_TOKEN"] = "super-secret-token";
    const deps = createMockDeps();
    activeServer = createFactoryApiServer({
      factory: createTestFactory(),
      store: deps.store,
      engine: deps.engine,
      webhookIngress: deps.webhookIngress,
      automationRouter: deps.automationRouter,
      host: "127.0.0.1",
    });
    const addr = await activeServer.start();

    const rootRes = await fetch(`${addr.url}/`);
    expect(rootRes.status).toBe(404);

    const healthRes = await fetch(`${addr.url}/healthz`);
    expect(healthRes.status).toBe(200);

    const webhookRes = await fetch(`${addr.url}/webhooks/github`, {
      method: "POST",
      body: "{}",
    });
    expect(webhookRes.status).toBe(202);

    const missingAuth = await fetch(`${addr.url}/api/v1/blueprint`);
    expect(missingAuth.status).toBe(401);
    expect(missingAuth.headers.get("www-authenticate")).toBe("Bearer");

    const wrongScheme = await fetch(`${addr.url}/api/v1/blueprint`, {
      headers: { authorization: "Basic super-secret-token" },
    });
    expect(wrongScheme.status).toBe(401);

    const wrongLen = await fetch(`${addr.url}/api/v1/blueprint`, {
      headers: { authorization: "Bearer short" },
    });
    expect(wrongLen.status).toBe(401);

    const validAuth = await fetch(`${addr.url}/api/v1/blueprint`, {
      headers: { authorization: "Bearer super-secret-token" },
    });
    expect(validAuth.status).toBe(200);
  });

  it("serves /api/v1/blueprint in json, mermaid, and dot formats and rejects invalid format", async () => {
    delete process.env["TURBO_API_TOKEN"];
    const deps = createMockDeps();
    activeServer = createFactoryApiServer({
      factory: createTestFactory(),
      store: deps.store,
      engine: deps.engine,
      webhookIngress: deps.webhookIngress,
      automationRouter: deps.automationRouter,
    });
    const addr = await activeServer.start();

    const jsonRes = await fetch(`${addr.url}/api/v1/blueprint`);
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.headers.get("content-type")).toContain("application/json");
    const graph = (await jsonRes.json()) as { factoryName: string; nodes: unknown[] };
    expect(graph.factoryName).toBe("test-factory");
    expect(graph.nodes.length).toBeGreaterThan(0);

    const mermaidRes = await fetch(`${addr.url}/api/v1/blueprint?format=mermaid`);
    expect(mermaidRes.status).toBe(200);
    expect(mermaidRes.headers.get("content-type")).toContain("text/plain");
    expect(await mermaidRes.text()).toContain("flowchart TD");

    const dotRes = await fetch(`${addr.url}/api/v1/blueprint?format=dot`);
    expect(dotRes.status).toBe(200);
    expect(dotRes.headers.get("content-type")).toContain("text/plain");
    expect(await dotRes.text()).toContain('digraph "test-factory" {');

    const badRes = await fetch(`${addr.url}/api/v1/blueprint?format=svg`);
    expect(badRes.status).toBe(400);
  });

  it("serves /api/v1/metrics/timeseries with validation and optional store fallback", async () => {
    delete process.env["TURBO_API_TOKEN"];
    const points: MetricsTimeseriesPoint[] = [
      {
        bucketStart: "2026-12-19",
        workItems: 3,
        completedWorkItems: 2,
        mergedPrs: 1,
        costUsd: 1.5,
        costPerMergedPrUsd: 1.5,
      },
    ];
    const deps = createMockDeps({ timeseries: points });
    activeServer = createFactoryApiServer({
      factory: createTestFactory(),
      store: deps.store,
      engine: deps.engine,
      webhookIngress: deps.webhookIngress,
      automationRouter: deps.automationRouter,
    });
    const addr = await activeServer.start();

    const okRes = await fetch(`${addr.url}/api/v1/metrics/timeseries?bucket=week&limit=7`);
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ bucket: "week", items: points });
    expect(deps.spies.getMetricsTimeseries).toHaveBeenCalledWith({
      bucket: "week",
      limit: 7,
    });

    const badBucket = await fetch(`${addr.url}/api/v1/metrics/timeseries?bucket=month`);
    expect(badBucket.status).toBe(400);

    const badLimit = await fetch(`${addr.url}/api/v1/metrics/timeseries?limit=0`);
    expect(badLimit.status).toBe(400);

    await activeServer.stop();
    const fallbackDeps = createMockDeps({ omitOptionalStoreMethods: true });
    activeServer = createFactoryApiServer({
      factory: createTestFactory(),
      store: fallbackDeps.store,
      engine: fallbackDeps.engine,
      webhookIngress: fallbackDeps.webhookIngress,
      automationRouter: fallbackDeps.automationRouter,
    });
    const fallbackAddr = await activeServer.start();
    const emptyRes = await fetch(`${fallbackAddr.url}/api/v1/metrics/timeseries`);
    expect(emptyRes.status).toBe(200);
    expect(await emptyRes.json()).toEqual({ bucket: "day", items: [] });
  });

  it("serves run transcript and diff endpoints and returns 404 when absent", async () => {
    delete process.env["TURBO_API_TOKEN"];
    const deps = createMockDeps({
      transcript: '{"type":"assistant","text":"done"}\n',
      diff: "diff --git a/a.ts b/a.ts\n+ok\n",
    });
    activeServer = createFactoryApiServer({
      factory: createTestFactory(),
      store: deps.store,
      engine: deps.engine,
      webhookIngress: deps.webhookIngress,
      automationRouter: deps.automationRouter,
    });
    const addr = await activeServer.start();

    const trRes = await fetch(`${addr.url}/api/v1/work-items/wi-1/runs/run-1/transcript`);
    expect(trRes.status).toBe(200);
    expect(await trRes.text()).toContain('"assistant"');

    const diffRes = await fetch(`${addr.url}/api/v1/work-items/wi-1/runs/run-1/diff`);
    expect(diffRes.status).toBe(200);
    expect(await diffRes.text()).toContain("diff --git");

    const missingItem = await fetch(`${addr.url}/api/v1/work-items/nope/runs/run-1/diff`);
    expect(missingItem.status).toBe(404);

    deps.spies.getRunTranscript.mockResolvedValueOnce(undefined);
    const missingTrace = await fetch(`${addr.url}/api/v1/work-items/wi-1/runs/run-2/transcript`);
    expect(missingTrace.status).toBe(404);
  });

  it("supports ask-foreman with engine delegation and deterministic fallback", async () => {
    delete process.env["TURBO_API_TOKEN"];
    const askForeman = vi.fn(async () => ({
      answer: "Tests are green and PR is ready.",
      status: "running" as const,
      currentStage: "review",
      activeWorker: "task-worker",
    }));
    const deps = createMockDeps({ askForeman });
    activeServer = createFactoryApiServer({
      factory: createTestFactory(),
      store: deps.store,
      engine: deps.engine,
      webhookIngress: deps.webhookIngress,
      automationRouter: deps.automationRouter,
    });
    const addr = await activeServer.start();

    const badReq = await fetch(`${addr.url}/api/v1/work-items/wi-1/ask-foreman`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question: "  " }),
    });
    expect(badReq.status).toBe(400);

    const res = await fetch(`${addr.url}/api/v1/work-items/wi-1/ask-foreman`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question: "How is it going?" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      answer: "Tests are green and PR is ready.",
      status: "running",
      currentStage: "review",
      activeWorker: "task-worker",
    });
    expect(askForeman).toHaveBeenCalledTimes(1);

    await activeServer.stop();
    const fallbackDeps = createMockDeps({
      items: [createWorkItem({ foremanSummary: "Almost done" })],
    });
    activeServer = createFactoryApiServer({
      factory: createTestFactory(),
      store: fallbackDeps.store,
      engine: fallbackDeps.engine,
      webhookIngress: fallbackDeps.webhookIngress,
      automationRouter: fallbackDeps.automationRouter,
    });
    const fallbackAddr = await activeServer.start();
    const fallbackRes = await fetch(
      `${fallbackAddr.url}/api/v1/work-items/wi-1/ask-foreman`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: "Status?" }),
      },
    );
    expect(fallbackRes.status).toBe(200);
    const body = (await fallbackRes.json()) as {
      answer: string;
      status: string;
      currentStage?: string;
      activeWorker?: string;
    };
    expect(body.status).toBe("running");
    expect(body.currentStage).toBe("implement");
    expect(body.activeWorker).toBe("task-worker");
    expect(body.answer).toContain("Almost done");
  });

  it("auto-scores completed work items from API launch, gate resume, and webhooks", async () => {
    delete process.env["TURBO_API_TOKEN"];
    const completedLaunched = createWorkItem({ id: "wi-api", status: "completed" });
    const runningLaunched = createWorkItem({ id: "wi-run", status: "running" });
    const completedResumed = createWorkItem({ id: "wi-1", status: "completed" });
    const completedHook = createWorkItem({ id: "wi-hook-done", status: "completed" });
    const runningHook = createWorkItem({ id: "wi-hook-run", status: "running" });

    let launchCount = 0;
    const telemetry: TelemetryReporter = {
      enabled: false,
      captureException: vi.fn(() => undefined),
      captureMessage: vi.fn(() => undefined),
      withSpan: async (_opts, fn) => fn(),
      log: vi.fn(),
      recordMetric: vi.fn(),
      flush: async () => true,
    };

    const deps = createMockDeps({
      startWorkItem: async () => {
        launchCount += 1;
        return launchCount === 1 ? completedLaunched : runningLaunched;
      },
      resumeGate: async () => completedResumed,
      dispatch: async () => [completedHook, runningHook],
    });
    activeServer = createFactoryApiServer({
      factory: createTestFactory(),
      store: deps.store,
      engine: deps.engine,
      webhookIngress: deps.webhookIngress,
      automationRouter: deps.automationRouter,
      scorerEngine: deps.scorerEngine,
      telemetry,
    });
    const addr = await activeServer.start();

    const apiCompleted = await fetch(`${addr.url}/api/v1/work-items`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "run 1" }),
    });
    expect(apiCompleted.status).toBe(201);

    const apiRunning = await fetch(`${addr.url}/api/v1/work-items`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "run 2" }),
    });
    expect(apiRunning.status).toBe(201);

    deps.spies.evaluateEligible.mockRejectedValueOnce(new Error("scorer offline"));
    const resumeRes = await fetch(
      `${addr.url}/api/v1/work-items/wi-1/gates/gate-1/resume`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ answer: "approved" }),
      },
    );
    expect(resumeRes.status).toBe(200);
    expect(telemetry.captureException).toHaveBeenCalledTimes(1);

    const hookRes = await fetch(`${addr.url}/webhooks/github`, {
      method: "POST",
      body: "{}",
    });
    expect(hookRes.status).toBe(202);

    const scoredIds = deps.spies.evaluateEligible.mock.calls.map(
      (call) => call[0].workItem.id,
    );
    expect(scoredIds).toEqual(["wi-api", "wi-1", "wi-hook-done"]);
  });
});
