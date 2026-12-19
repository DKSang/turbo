import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Ajv2020Module from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  resolveSchemasDir,
  SCHEMA_IDS,
  SCHEMA_REGISTRY,
} from "../../src/contracts/index.js";
import type {
  BlueprintEngine,
  CompiledBenchmarkSuite,
  CompiledFactory,
  CompiledScorer,
  FactoryMetricsSummary,
  ForgeAdapter,
  ForgeRegistry,
  GateCheckpoint,
  HarnessAdapter,
  HarnessRegistry,
  HookEngine,
  PreparedHookSession,
  PullRequestInfo,
  PullRequestSpec,
  RunArtifact,
  RunEvent,
  RunnerLease,
  RunnerManager,
  RunStore,
  ScoreRecord,
  WorkerRunRecord,
  WorkItemRecord,
  WorkItemStatus,
} from "../../src/contracts/index.js";
import {
  computeDeterministicSampleBucket,
  createBenchmarkCurator,
  createBenchmarkRunner,
  createScorerEngine,
  createSelfImprovementLoop,
  DefaultBenchmarkCurator,
  DefaultBenchmarkRunner,
  DefaultScorerEngine,
  DefaultSelfImprovementLoop,
  formatBenchmarkReportMarkdown,
  isFullCommitSha,
  shouldSampleScorer,
} from "../../src/eval/index.js";

const Ajv2020 =
  (Ajv2020Module as unknown as { default?: typeof Ajv2020Module }).default ??
  Ajv2020Module;

const addFormats =
  (addFormatsModule as unknown as { default?: typeof addFormatsModule }).default ??
  addFormatsModule;

const REPO_ROOT = resolve(resolveSchemasDir(), "..", "..");

function loadSchemaRegistryAjv() {
  const schemasDir = resolveSchemasDir();
  const ajv = new Ajv2020({
    strict: false,
    validateSchema: true,
    allErrors: true,
  });
  addFormats(ajv);
  for (const descriptor of SCHEMA_REGISTRY) {
    const raw = readFileSync(join(schemasDir, descriptor.fileName), "utf8");
    ajv.addSchema(JSON.parse(raw) as Record<string, unknown>, descriptor.id);
  }
  return ajv;
}

function parseFrontmatter(markdown: string): {
  readonly frontmatter: Record<string, unknown>;
  readonly body: string;
} {
  const normalized = markdown.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  expect(normalized.startsWith("---\n")).toBe(true);
  const closeIdx = normalized.indexOf("\n---\n", 4);
  expect(closeIdx).toBeGreaterThan(0);
  const yamlText = normalized.slice(4, closeIdx);
  const body = normalized.slice(closeIdx + 5);
  return {
    frontmatter: parseYaml(yamlText) as Record<string, unknown>,
    body,
  };
}

class InMemoryRunStore implements RunStore {
  readonly workItems = new Map<string, WorkItemRecord>();
  readonly runs = new Map<string, WorkerRunRecord[]>();
  readonly events = new Map<string, RunEvent[]>();
  readonly scores: ScoreRecord[] = [];
  readonly gates = new Map<string, GateCheckpoint>();
  readonly transcripts = new Map<string, string>();
  readonly diffs = new Map<string, string>();

  async createWorkItem(
    input: Omit<WorkItemRecord, "createdAt" | "updatedAt">,
  ): Promise<WorkItemRecord> {
    const now = "2026-01-01T00:00:00.000Z";
    const record: WorkItemRecord = {
      ...input,
      createdAt: now,
      updatedAt: now,
    };
    this.workItems.set(record.id, record);
    return record;
  }

  async getWorkItem(id: string): Promise<WorkItemRecord | undefined> {
    return this.workItems.get(id);
  }

  async listWorkItems(filter?: {
    readonly status?: WorkItemStatus;
    readonly limit?: number;
  }): Promise<readonly WorkItemRecord[]> {
    let items = [...this.workItems.values()];
    if (filter?.status !== undefined) {
      items = items.filter((item) => item.status === filter.status);
    }
    if (filter?.limit !== undefined) {
      items = items.slice(0, filter.limit);
    }
    return items;
  }

  async updateWorkItem(
    id: string,
    patch: Partial<WorkItemRecord>,
  ): Promise<WorkItemRecord> {
    const current = this.workItems.get(id);
    if (current === undefined) {
      throw new Error(`Missing work item ${id}`);
    }
    const updated: WorkItemRecord = {
      ...current,
      ...patch,
      updatedAt: "2026-01-01T00:01:00.000Z",
    };
    this.workItems.set(id, updated);
    return updated;
  }

  async recordWorkerRun(run: WorkerRunRecord): Promise<void> {
    const list = this.runs.get(run.workItemId) ?? [];
    list.push(run);
    this.runs.set(run.workItemId, list);
  }

  async updateWorkerRun(
    runId: string,
    patch: Partial<WorkerRunRecord>,
  ): Promise<void> {
    for (const [workItemId, list] of this.runs.entries()) {
      const idx = list.findIndex((entry) => entry.runId === runId);
      if (idx >= 0) {
        const current = list[idx]!;
        const next = [...list];
        next[idx] = { ...current, ...patch };
        this.runs.set(workItemId, next);
        return;
      }
    }
  }

  async listWorkerRuns(workItemId: string): Promise<readonly WorkerRunRecord[]> {
    return this.runs.get(workItemId) ?? [];
  }

  async saveGateCheckpoint(gate: GateCheckpoint): Promise<void> {
    this.gates.set(gate.id, gate);
  }

  async getGateCheckpoint(gateId: string): Promise<GateCheckpoint | undefined> {
    return this.gates.get(gateId);
  }

  async listOpenGates(workItemId?: string): Promise<readonly GateCheckpoint[]> {
    return [...this.gates.values()].filter(
      (gate) =>
        gate.status === "open" &&
        (workItemId === undefined || gate.workItemId === workItemId),
    );
  }

  async appendEvent(event: RunEvent): Promise<void> {
    const list = this.events.get(event.workItemId) ?? [];
    list.push(event);
    this.events.set(event.workItemId, list);
  }

  async listEvents(workItemId: string): Promise<readonly RunEvent[]> {
    return this.events.get(workItemId) ?? [];
  }

  async addArtifact(workItemId: string, artifact: RunArtifact): Promise<void> {
    const current = this.workItems.get(workItemId);
    if (current !== undefined) {
      this.workItems.set(workItemId, {
        ...current,
        artifacts: [...current.artifacts, artifact],
      });
    }
  }

  async recordScore(score: ScoreRecord): Promise<void> {
    this.scores.push(score);
  }

  async listScores(filter?: {
    readonly workItemId?: string;
    readonly scorerSlug?: string;
    readonly passed?: boolean;
  }): Promise<readonly ScoreRecord[]> {
    return this.scores.filter((score) => {
      if (
        filter?.workItemId !== undefined &&
        score.workItemId !== filter.workItemId
      ) {
        return false;
      }
      if (
        filter?.scorerSlug !== undefined &&
        score.scorerSlug !== filter.scorerSlug
      ) {
        return false;
      }
      if (filter?.passed !== undefined && score.passed !== filter.passed) {
        return false;
      }
      return true;
    });
  }

  async saveRunTranscript(
    workItemId: string,
    runId: string,
    content: string,
  ): Promise<string> {
    this.transcripts.set(`${workItemId}:${runId}`, content);
    return `runs/${runId}.transcript.jsonl`;
  }

  async getRunTranscript(
    workItemId: string,
    runId: string,
  ): Promise<string | undefined> {
    return this.transcripts.get(`${workItemId}:${runId}`);
  }

  async saveRunDiff(
    workItemId: string,
    runId: string,
    diff: string,
  ): Promise<string> {
    this.diffs.set(`${workItemId}:${runId}`, diff);
    return `runs/${runId}.diff`;
  }

  async getRunDiff(
    workItemId: string,
    runId: string,
  ): Promise<string | undefined> {
    return this.diffs.get(`${workItemId}:${runId}`);
  }

  async getMetricsSummary(): Promise<FactoryMetricsSummary> {
    return {
      totalWorkItems: this.workItems.size,
      byStatus: {
        queued: 0,
        running: 0,
        waiting_human: 0,
        completed: 0,
        failed: 0,
        cancelled: 0,
      },
      totalRuns: 0,
      totalDurationMs: 0,
      totalCostUsd: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      hookDenials: 0,
      openGates: 0,
      mergedPullRequests: 0,
      costPerMergedPrUsd: null,
    };
  }
}

function makeBaseFactory(
  scorers: Readonly<Record<string, CompiledScorer>> = {},
): CompiledFactory {
  return {
    rootDir: "/tmp/test-factory",
    schemaVersion: "0.2.0",
    name: "test-factory",
    codeForges: ["github"],
    repositories: [
      {
        codeForge: "github",
        owner: "acme",
        name: "turbo",
        defaultBranch: "main",
        deferred: false,
      },
    ],
    secrets: [],
    mcpServers: {},
    hooks: [],
    foremanWorker: "foreman",
    workers: {
      foreman: {
        name: "foreman",
        workerRole: "foreman",
        spawnableBy: [],
        model: "default-model",
        secrets: [],
        mcpServers: {},
        requiredRepos: [],
        hooks: [],
        prompt: "Coordinate work.",
        skillPaths: [],
      },
      "task-worker": {
        name: "task-worker",
        workerRole: "implement",
        spawnableBy: ["foreman"],
        model: "baseline-model",
        secrets: [],
        mcpServers: {},
        requiredRepos: [],
        hooks: [],
        prompt: "Implement tasks.",
        skillPaths: [],
      },
    },
    runners: {
      local: {
        name: "local",
        kind: "local-worktree",
        os: "linux",
        capabilities: { computerUse: false },
        setupCommands: [],
      },
    },
    automations: {},
    webhooks: {},
    scorers,
    benchmarks: {},
    sharedSkillPaths: [],
    diagnostics: [],
  };
}

function makeWorkItem(
  overrides: Partial<WorkItemRecord> = {},
): WorkItemRecord {
  return {
    id: "wi-1",
    factoryName: "test-factory",
    title: "Implement feature",
    prompt: "Add validation",
    status: "completed",
    entryType: "foreman",
    entryTarget: "foreman",
    context: {},
    artifacts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:05.000Z",
    completedAt: "2026-01-01T00:00:05.000Z",
    ...overrides,
  };
}

function makeWorkerRun(
  overrides: Partial<WorkerRunRecord> = {},
): WorkerRunRecord {
  return {
    runId: "run-1",
    workItemId: "wi-1",
    workerName: "task-worker",
    stageName: "implement",
    driver: "claude-code",
    model: "baseline-model",
    sessionId: "sess-1",
    status: "completed",
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:05.000Z",
    usage: {
      inputTokens: 100,
      outputTokens: 50,
      totalCostUsd: 0.25,
    },
    ...overrides,
  };
}

function makeScorer(overrides: Partial<CompiledScorer> = {}): CompiledScorer {
  return {
    slug: "quality",
    name: "Quality Scorer",
    target: { kind: "task" },
    output: "classification",
    labels: [
      { value: "excellent", score: 1 },
      { value: "acceptable", score: 0.7 },
      { value: "poor", score: 0 },
    ],
    passingScore: 0.7,
    samplingRate: 1,
    secrets: [],
    mcpServers: {},
    rubric: "Evaluate implementation quality and test coverage.",
    ...overrides,
  };
}

describe("components/core v0.2.0 shared component validation", () => {
  it("validates warp-factory-component-exports.yaml against SCHEMA_IDS['component-exports']", () => {
    const ajv = loadSchemaRegistryAjv();
    const validate = ajv.getSchema(SCHEMA_IDS["component-exports"]);
    expect(validate).toBeDefined();

    const raw = readFileSync(
      join(REPO_ROOT, "components", "core", "warp-factory-component-exports.yaml"),
      "utf8",
    );
    const parsed = parseYaml(raw) as Record<string, unknown>;
    expect(validate!(parsed)).toBe(true);
    expect(parsed.schemaVersion).toBe("0.2.0");
  });

  it("validates all three warp/core worker.md frontmatters against SCHEMA_IDS.worker", () => {
    const ajv = loadSchemaRegistryAjv();
    const validate = ajv.getSchema(SCHEMA_IDS.worker);
    expect(validate).toBeDefined();

    const expectedRoles: Record<string, string> = {
      foreman: "foreman",
      researcher: "custom",
      "task-worker": "implement",
    };

    for (const [workerName, role] of Object.entries(expectedRoles)) {
      const filePath = join(
        REPO_ROOT,
        "components",
        "core",
        "workers",
        "core",
        workerName,
        "worker.md",
      );
      expect(existsSync(filePath)).toBe(true);
      const { frontmatter, body } = parseFrontmatter(
        readFileSync(filePath, "utf8"),
      );
      expect(validate!(frontmatter)).toBe(true);
      expect(frontmatter.workerRole).toBe(role);
      expect(body.trim().length).toBeGreaterThan(0);
    }
  });

  it("validates components/core/blueprints/core/blueprint.yaml and stage prompt files", () => {
    const ajv = loadSchemaRegistryAjv();
    const validate = ajv.compile({
      $ref: `${SCHEMA_IDS.factory}#/$defs/blueprint`,
    });

    const blueprintDir = join(REPO_ROOT, "components", "core", "blueprints", "core");
    const parsed = parseYaml(
      readFileSync(join(blueprintDir, "blueprint.yaml"), "utf8"),
    ) as {
      worker: string;
      stages: {
        research: { prompt: { file: string } };
        work: {
          gates: Record<string, unknown>;
          stages: Record<string, { prompt: { file: string } }>;
        };
      };
    };

    expect(validate(parsed)).toBe(true);
    expect(parsed.worker).toBe("warp/core/foreman@^1");
    expect(parsed.stages.work.gates.handoff).toBeDefined();
    expect(Object.keys(parsed.stages.work.stages)).toEqual([
      "triage",
      "spec",
      "implement",
      "security-check",
      "review",
    ]);

    const stageFiles = [
      parsed.stages.research.prompt.file,
      ...Object.values(parsed.stages.work.stages).map((s) => s.prompt.file),
    ];
    let sawChoice = false;
    let sawSlot = false;
    for (const relPath of stageFiles) {
      const fullPath = join(blueprintDir, relPath);
      expect(existsSync(fullPath)).toBe(true);
      const content = readFileSync(fullPath, "utf8");
      if (content.includes("<choice ")) {
        sawChoice = true;
      }
      if (content.includes("<slot ")) {
        sawSlot = true;
      }
    }
    expect(sawChoice).toBe(true);
    expect(sawSlot).toBe(true);
  });
});

describe("DefaultScorerEngine", () => {
  it("enforces deterministic samplingRate over workItem.id + ':' + scorer.slug", async () => {
    const bucket = computeDeterministicSampleBucket("wi-42", "quality");
    expect(bucket).toBeGreaterThanOrEqual(0);
    expect(bucket).toBeLessThan(1);
    expect(shouldSampleScorer(0, "wi-42", "quality")).toBe(false);
    expect(shouldSampleScorer(1, "wi-42", "quality")).toBe(true);

    const justBelow = Math.max(0, bucket - 0.0001);
    const justAbove = Math.min(1, bucket + 0.0001);
    expect(shouldSampleScorer(justBelow, "wi-42", "quality")).toBe(false);
    expect(shouldSampleScorer(justAbove, "wi-42", "quality")).toBe(true);
    expect(() => shouldSampleScorer(1.5, "wi-42", "quality")).toThrow(
      /samplingRate/,
    );

    const store = new InMemoryRunStore();
    const judge = vi.fn(async () => ({
      rawText: JSON.stringify({ label: "excellent", rationale: "Great job." }),
    }));
    const engine = createScorerEngine({
      store,
      judge,
      idFactory: () => "score-1",
    });

    const factory = makeBaseFactory({
      quality: makeScorer({ samplingRate: justAbove }),
      skipped: makeScorer({ slug: "skipped", samplingRate: 0 }),
    });
    const workItem = makeWorkItem({ id: "wi-42" });

    const first = await engine.evaluateEligible({ factory, workItem });
    const second = await engine.evaluateEligible({ factory, workItem });
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(first[0]!.scorerSlug).toBe("quality");
    expect(judge).toHaveBeenCalledTimes(2);
  });

  it("filters eligibility across workers, stages, and task targets", async () => {
    const store = new InMemoryRunStore();
    const workItem = makeWorkItem({ id: "wi-filter", status: "completed" });
    await store.recordWorkerRun(
      makeWorkerRun({
        workItemId: "wi-filter",
        workerName: "task-worker",
        stageName: "implement",
      }),
    );
    await store.appendEvent({
      id: "ev-1",
      workItemId: "wi-filter",
      timestamp: "2026-01-01T00:00:02.000Z",
      type: "stage_entered",
      stageName: "review",
      payload: {},
    });

    const judge = vi.fn(async () => ({
      rawText: '{"label":"excellent","rationale":"Looks solid."}',
    }));
    const engine = new DefaultScorerEngine({ store, judge });
    const factory = makeBaseFactory({
      workerMatch: makeScorer({
        slug: "worker-match",
        target: { kind: "workers", workers: ["task-worker"] },
      }),
      workerMiss: makeScorer({
        slug: "worker-miss",
        target: { kind: "workers", workers: ["other-worker"] },
      }),
      stageEventMatch: makeScorer({
        slug: "stage-event-match",
        target: { kind: "stages", stages: ["review"] },
      }),
      stageMiss: makeScorer({
        slug: "stage-miss",
        target: { kind: "stages", stages: ["deploy"] },
      }),
      taskMatch: makeScorer({
        slug: "task-match",
        target: { kind: "task" },
      }),
    });

    const scored = await engine.evaluateEligible({ factory, workItem });
    expect(scored.map((s) => s.scorerSlug).sort()).toEqual([
      "stage-event-match",
      "task-match",
      "worker-match",
    ]);

    const failedItem = makeWorkItem({ id: "wi-failed", status: "failed" });
    const failedScored = await engine.evaluateEligible({
      factory: makeBaseFactory({
        taskOnly: makeScorer({ slug: "task-only", target: { kind: "task" } }),
      }),
      workItem: failedItem,
    });
    expect(failedScored).toHaveLength(0);
  });

  it("enforces passingScore boundary and fails closed on unknown labels or bad JSON", async () => {
    const store = new InMemoryRunStore();
    const factory = makeBaseFactory();
    const scorer = makeScorer({ passingScore: 0.7 });
    const workItem = makeWorkItem();

    const exactBoundaryEngine = new DefaultScorerEngine({
      store,
      judge: async () => ({
        rawText: '```json\n{"label":"acceptable","rationale":"Meets bar."}\n```',
      }),
      idFactory: () => "s-pass",
      now: () => new Date("2026-01-01T00:00:10.000Z"),
    });
    const passRecord = await exactBoundaryEngine.evaluate({
      factory,
      scorer,
      workItem,
      runs: [],
      events: [],
    });
    expect(passRecord.score).toBe(0.7);
    expect(passRecord.passed).toBe(true);

    const belowEngine = new DefaultScorerEngine({
      store,
      judge: async () => ({
        rawText: '{"label":"poor","rationale":"Missing tests."}',
      }),
      idFactory: () => "s-fail",
    });
    const failRecord = await belowEngine.evaluate({
      factory,
      scorer,
      workItem,
      runs: [],
      events: [],
    });
    expect(failRecord.score).toBe(0);
    expect(failRecord.passed).toBe(false);

    const unknownLabelEngine = new DefaultScorerEngine({
      store,
      judge: async () => ({
        rawText: '{"label":"hallucinated","rationale":"Not allowed."}',
      }),
    });
    await expect(
      unknownLabelEngine.evaluate({
        factory,
        scorer,
        workItem,
        runs: [],
        events: [],
      }),
    ).rejects.toThrow(/unknown label "hallucinated"/);

    const badJsonEngine = new DefaultScorerEngine({
      store,
      judge: async () => ({
        rawText: "not valid json",
      }),
    });
    await expect(
      badJsonEngine.evaluate({
        factory,
        scorer,
        workItem,
        runs: [],
        events: [],
      }),
    ).rejects.toThrow(/malformed JSON/);

    expect(store.scores).toHaveLength(2);
  });

  it("supports live HarnessRegistry + RunnerManager fallback when judge is omitted", async () => {
    const store = new InMemoryRunStore();
    const dispose = vi.fn(async () => {});
    const lease: RunnerLease = {
      leaseId: "lease-1",
      runner: makeBaseFactory().runners.local!,
      workDir: "/tmp/lease-1",
      repos: [],
      exec: async () => ({
        exitCode: 0,
        stdout: "",
        stderr: "",
        durationMs: 1,
        timedOut: false,
      }),
      dispose,
    };
    const runners: RunnerManager = {
      acquire: vi.fn(async () => lease),
      cleanupStale: async () => 0,
    };
    const adapter: HarnessAdapter = {
      driver: "claude-code",
      runTurn: vi.fn(async () => ({
        sessionId: "judge-sess",
        success: true,
        outputText: '{"label":"excellent","rationale":"Verified via harness."}',
        durationMs: 42,
      })),
    };
    const harnesses: HarnessRegistry = {
      get: () => adapter,
    };

    const engine = new DefaultScorerEngine({ store, harnesses, runners });
    const record = await engine.evaluate({
      factory: makeBaseFactory(),
      scorer: makeScorer(),
      workItem: makeWorkItem(),
      runs: [],
      events: [],
    });

    expect(record.passed).toBe(true);
    expect(record.label).toBe("excellent");
    expect(record.durationMs).toBe(42);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("enforces HookEngine.prepare/dispose and embeds bounded transcripts and diffs in scorer prompts", async () => {
    const store = new InMemoryRunStore();
    const workItem = makeWorkItem({ id: "wi-trace" });
    const run = makeWorkerRun({
      runId: "run-trace-1",
      workItemId: "wi-trace",
      workerName: "task-worker",
      stageName: "implement",
    });
    await store.recordWorkerRun(run);
    await store.saveRunTranscript(
      workItem.id,
      run.runId,
      `{"event":"tool","msg":"ran tests"}\n${"x".repeat(4500)}`,
    );
    await store.saveRunDiff(
      workItem.id,
      run.runId,
      "diff --git a/src/a.ts b/src/a.ts\n+export const ok = true;",
    );

    const hookDispose = vi.fn(async () => {});
    const hookSession: PreparedHookSession = {
      sessionId: "sess-judge",
      workItemId: workItem.id,
      sources: [],
      evaluate: async () => ({ decision: "allow", strict: true, durationMs: 1 }),
      loadDeferred: async () => {},
      getReport: () => ({
        sessionId: "sess-judge",
        workItemId: workItem.id,
        loadedSources: [],
        totalInvocations: 0,
        denials: [],
        failures: [],
      }),
      dispose: hookDispose,
    };
    const prepare = vi.fn(async () => hookSession);
    const hooks: HookEngine = { prepare };

    const leaseDispose = vi.fn(async () => {});
    const lease: RunnerLease = {
      leaseId: "lease-hook",
      runner: makeBaseFactory().runners.local!,
      workDir: "/tmp/lease-hook",
      repos: [],
      exec: async () => ({
        exitCode: 0,
        stdout: "",
        stderr: "",
        durationMs: 1,
        timedOut: false,
      }),
      dispose: leaseDispose,
    };
    const runners: RunnerManager = {
      acquire: vi.fn(async () => lease),
      cleanupStale: async () => 0,
    };

    let capturedPrompt = "";
    let capturedHooks: PreparedHookSession | undefined;
    const adapter: HarnessAdapter = {
      driver: "claude-code",
      runTurn: vi.fn(async (input) => {
        capturedPrompt = input.prompt;
        capturedHooks = input.hooks;
        return {
          sessionId: input.sessionId,
          success: true,
          outputText: '{"label":"excellent","rationale":"Diff and trace look clean."}',
          durationMs: 15,
        };
      }),
    };
    const harnesses: HarnessRegistry = { get: () => adapter };

    const engine = new DefaultScorerEngine({
      store,
      harnesses,
      runners,
      hooks,
      idFactory: () => "sess-judge",
    });

    const record = await engine.evaluate({
      factory: makeBaseFactory(),
      scorer: makeScorer(),
      workItem,
      runs: [run],
      events: [],
    });

    expect(record.passed).toBe(true);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        workItemId: workItem.id,
        sessionId: "sess-judge",
        workspaceDir: lease.workDir,
      }),
    );
    expect(capturedHooks).toBe(hookSession);
    expect(hookDispose).toHaveBeenCalledTimes(1);
    expect(leaseDispose).toHaveBeenCalledTimes(1);
    expect(capturedPrompt).toContain("Run transcripts and diffs:");
    expect(capturedPrompt).toContain('{"event":"tool","msg":"ran tests"}');
    expect(capturedPrompt).toContain("...[truncated]");
    expect(capturedPrompt).toContain("+export const ok = true;");
  });
});

describe("DefaultBenchmarkRunner", () => {
  const SHA_A = "0123456789abcdef0123456789abcdef01234567";
  const SHA_B = "ABCDEF0123456789abcdef0123456789ABCDEF01";

  it("rejects non-40-character commit SHAs before running any task", async () => {
    expect(isFullCommitSha(SHA_A)).toBe(true);
    expect(isFullCommitSha(SHA_B)).toBe(true);
    expect(isFullCommitSha("aeafa83")).toBe(false);
    expect(isFullCommitSha(`${SHA_A}0`)).toBe(false);
    expect(isFullCommitSha("g123456789abcdef0123456789abcdef01234567")).toBe(
      false,
    );

    const store = new InMemoryRunStore();
    const startWorkItem = vi.fn();
    const engine: BlueprintEngine = {
      startWorkItem,
      resumeGate: vi.fn(),
      sendFollowup: vi.fn(),
      cancelWorkItem: vi.fn(),
    };
    const scorerEngine = new DefaultScorerEngine({
      store,
      judge: async () => ({
        rawText: '{"label":"pass","rationale":"ok"}',
      }),
    });
    const runner = createBenchmarkRunner({ engine, store, scorerEngine });

    const suite: CompiledBenchmarkSuite = {
      slug: "invalid-sha",
      name: "Invalid SHA Suite",
      target: { kind: "task" },
      configurations: [{ name: "baseline", workers: [] }],
      tasks: [
        {
          slug: "bad-ref",
          title: "Bad ref",
          prompt: "Do work",
          successCriteria: "Pass",
          tags: [],
          startingRepoRefs: [
            {
              codeForge: "github",
              owner: "acme",
              repo: "turbo",
              commitSha: "aeafa83",
            },
          ],
        },
      ],
    };

    await expect(
      runner.runSuite({ factory: makeBaseFactory(), suite }),
    ).rejects.toThrow(/40-character hex SHA/);
    expect(startWorkItem).not.toHaveBeenCalled();
  });

  it("runs a 2-variant x 2-task matrix and formats a Markdown comparison report", async () => {
    const store = new InMemoryRunStore();
    const observedModels: string[] = [];
    const observedBaseRefs: Array<Readonly<Record<string, string>> | undefined> =
      [];
    let seq = 0;

    const blueprintEngine: BlueprintEngine = {
      async startWorkItem(params) {
        seq += 1;
        const id = `bench-wi-${seq}`;
        const taskWorker = params.factory.workers["task-worker"]!;
        const effectiveModel =
          taskWorker.harness?.model ?? taskWorker.model ?? "unknown";
        observedModels.push(effectiveModel);
        observedBaseRefs.push(params.baseRefs);

        const wi = await store.createWorkItem({
          id,
          factoryName: params.factory.name,
          title: params.title ?? id,
          prompt: params.prompt,
          status: "completed",
          entryType: params.entryWorker ? "worker" : "foreman",
          entryTarget: params.entryWorker ?? params.factory.foremanWorker,
          context: params.context ?? {},
          artifacts: [],
          completedAt: "2026-01-01T00:00:05.000Z",
        });
        await store.recordWorkerRun(
          makeWorkerRun({
            runId: `bench-run-${seq}`,
            workItemId: id,
            model: effectiveModel,
            usage: {
              inputTokens: 200,
              outputTokens: 100,
              totalCostUsd: effectiveModel === "pro-model" ? 0.5 : 0.1,
            },
          }),
        );
        return wi;
      },
      resumeGate: vi.fn(),
      sendFollowup: vi.fn(),
      cancelWorkItem: vi.fn(),
    };

    const scorerEngine = new DefaultScorerEngine({
      store,
      judge: async ({ workItem }) => {
        const config = workItem.context.benchmarkConfig;
        const task = workItem.context.benchmarkTask;
        const passed = config === "pro" || task === "task-1";
        return {
          rawText: JSON.stringify({
            label: passed ? "pass" : "fail",
            rationale: passed ? "Criteria satisfied." : "Missed edge case.",
          }),
        };
      },
    });

    const runner = new DefaultBenchmarkRunner({
      engine: blueprintEngine,
      store,
      scorerEngine,
    });

    const factory = makeBaseFactory();
    const suite: CompiledBenchmarkSuite = {
      slug: "core-bench",
      name: "Core Benchmark",
      target: { kind: "worker", worker: "task-worker" },
      configurations: [
        {
          name: "baseline",
          workers: [{ worker: "task-worker", model: "baseline-model" }],
        },
        {
          name: "pro",
          workers: [
            {
              worker: "task-worker",
              harness: { type: "agy", model: "pro-model" },
            },
          ],
        },
      ],
      tasks: [
        {
          slug: "task-1",
          title: "Task One",
          prompt: "Fix bug one",
          successCriteria: "Tests pass",
          tags: ["bug"],
          startingRepoRefs: [
            {
              codeForge: "github",
              owner: "acme",
              repo: "turbo",
              commitSha: SHA_A,
            },
          ],
        },
        {
          slug: "task-2",
          title: "Task Two",
          prompt: "Fix bug two",
          successCriteria: "Edge case passes",
          tags: ["edge"],
          startingRepoRefs: [
            {
              codeForge: "github",
              owner: "acme",
              repo: "turbo",
              commitSha: SHA_B,
            },
          ],
        },
      ],
    };

    const report = await runner.runSuite({ factory, suite });

    expect(factory.workers["task-worker"]!.model).toBe("baseline-model");
    expect(factory.workers["task-worker"]!.harness).toBeUndefined();
    expect(observedModels).toEqual([
      "baseline-model",
      "baseline-model",
      "pro-model",
      "pro-model",
    ]);
    expect(observedBaseRefs).toEqual([
      { "acme/turbo": SHA_A },
      { "acme/turbo": SHA_B },
      { "acme/turbo": SHA_A },
      { "acme/turbo": SHA_B },
    ]);

    expect(report.results).toHaveLength(4);
    expect(report.variants).toHaveLength(2);

    const baseline = report.variants[0]!;
    expect(baseline.configName).toBe("baseline");
    expect(baseline.totalTasks).toBe(2);
    expect(baseline.passedTasks).toBe(1);
    expect(baseline.passRate).toBe(0.5);
    expect(baseline.avgScore).toBe(0.5);
    expect(baseline.totalCostUsd).toBeCloseTo(0.2);

    const pro = report.variants[1]!;
    expect(pro.configName).toBe("pro");
    expect(pro.totalTasks).toBe(2);
    expect(pro.passedTasks).toBe(2);
    expect(pro.passRate).toBe(1);
    expect(pro.avgScore).toBe(1);
    expect(pro.totalCostUsd).toBeCloseTo(1.0);

    const markdown = formatBenchmarkReportMarkdown(report);
    expect(markdown).toContain("# Benchmark Report: Core Benchmark (`core-bench`)");
    expect(markdown).toContain("| baseline | 1/2 | 50.0% | 0.50 |");
    expect(markdown).toContain("| pro | 2/2 | 100.0% | 1.00 |");
    expect(markdown).toContain("| task-2 | baseline | FAIL | 0.00 |");
    expect(markdown).toContain("| task-2 | pro | PASS | 1.00 |");
    expect(markdown).toContain("P50 (ms)");
    expect(markdown).toContain("P95 (ms)");
    expect(markdown).toContain("Max (ms)");
  });

  it("computes p50/p95/max latencies and flags cross-variant and intra-variant durationBallooned anomalies", async () => {
    const store = new InMemoryRunStore();
    const durationsByKey: Record<string, number> = {
      "fast:t1": 100,
      "fast:t2": 100,
      "fast:t3": 100,
      "slow:t1": 400,
      "slow:t2": 400,
      "slow:t3": 400,
      "spike:t1": 100,
      "spike:t2": 100,
      "spike:t3": 500,
    };
    let clockMs = 0;
    let seq = 0;

    const blueprintEngine: BlueprintEngine = {
      async startWorkItem(params) {
        seq += 1;
        const cfg = String(params.context?.benchmarkConfig ?? "");
        const task = String(params.context?.benchmarkTask ?? "");
        clockMs += durationsByKey[`${cfg}:${task}`] ?? 0;
        const id = `lat-wi-${seq}`;
        return store.createWorkItem({
          id,
          factoryName: params.factory.name,
          title: params.title ?? id,
          prompt: params.prompt,
          status: "completed",
          entryType: "foreman",
          entryTarget: params.factory.foremanWorker,
          context: params.context ?? {},
          artifacts: [],
          completedAt: new Date(clockMs).toISOString(),
        });
      },
      resumeGate: vi.fn(),
      sendFollowup: vi.fn(),
      cancelWorkItem: vi.fn(),
    };

    const scorerEngine = new DefaultScorerEngine({
      store,
      judge: async () => ({
        rawText: '{"label":"pass","rationale":"ok"}',
        durationMs: 0,
      }),
      now: () => new Date(clockMs),
    });

    const runner = new DefaultBenchmarkRunner({
      engine: blueprintEngine,
      store,
      scorerEngine,
      now: () => new Date(clockMs),
    });

    const suite: CompiledBenchmarkSuite = {
      slug: "latency-suite",
      name: "Latency Suite",
      target: { kind: "task" },
      configurations: [
        { name: "fast", workers: [] },
        { name: "slow", workers: [] },
        { name: "spike", workers: [] },
      ],
      tasks: [
        {
          slug: "t1",
          title: "Task 1",
          prompt: "Do 1",
          successCriteria: "Pass",
          tags: [],
          startingRepoRefs: [],
        },
        {
          slug: "t2",
          title: "Task 2",
          prompt: "Do 2",
          successCriteria: "Pass",
          tags: [],
          startingRepoRefs: [],
        },
        {
          slug: "t3",
          title: "Task 3",
          prompt: "Do 3",
          successCriteria: "Pass",
          tags: [],
          startingRepoRefs: [],
        },
      ],
    };

    const report = await runner.runSuite({
      factory: makeBaseFactory(),
      suite,
    });
    const byName = new Map(report.variants.map((v) => [v.configName, v]));

    const fast = byName.get("fast")!;
    expect(fast.p50DurationMs).toBe(100);
    expect(fast.p95DurationMs).toBe(100);
    expect(fast.maxDurationMs).toBe(100);
    expect(fast.durationBallooned).toBe(false);

    const slow = byName.get("slow")!;
    expect(slow.avgDurationMs).toBe(400);
    expect(slow.p50DurationMs).toBe(400);
    expect(slow.p95DurationMs).toBe(400);
    expect(slow.maxDurationMs).toBe(400);
    expect(slow.durationBallooned).toBe(true);

    const spike = byName.get("spike")!;
    expect(spike.p50DurationMs).toBe(100);
    expect(spike.p95DurationMs).toBe(500);
    expect(spike.maxDurationMs).toBe(500);
    expect(spike.durationBallooned).toBe(true);

    const markdown = formatBenchmarkReportMarkdown(report);
    expect(markdown).toContain("[BALLOONING]");
    expect(markdown).toContain("P50");
    expect(markdown).toContain("P95");
    expect(markdown).toMatch(/\| fast \|.*\| 100 \| 100 \| 100 \|.*\| OK \|/);
    expect(markdown).toMatch(/\| slow \|.*\| 400 \| 400 \| 400 \|.*\| \[BALLOONING\] \|/);
    expect(markdown).toMatch(/\| spike \|.*\| 100 \| 500 \| 500 \|.*\| \[BALLOONING\] \|/);
  });
});

describe("DefaultBenchmarkCurator", () => {
  const SHA_1 = "1111111111111111111111111111111111111111";
  const SHA_2 = "2222222222222222222222222222222222222222";

  it("mines completed runs, prioritizes hard tasks, and writes schema-valid v0.2.0 suite and task files", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "turbo-curator-"));
    try {
      const store = new InMemoryRunStore();
      await store.createWorkItem(
        makeWorkItem({
          id: "wi-trivial",
          title: "Trivial typo fix",
          prompt: "Fix typo in docs",
          status: "completed",
          completedAt: "2026-01-02T00:00:00.000Z",
        }),
      );
      await store.recordWorkerRun(
        makeWorkerRun({
          runId: "r-triv",
          workItemId: "wi-trivial",
          startedAt: "2026-01-02T00:00:00.000Z",
          finishedAt: "2026-01-02T00:00:02.000Z",
          usage: { inputTokens: 10, outputTokens: 5, totalCostUsd: 0.01 },
        }),
      );

      await store.createWorkItem(
        makeWorkItem({
          id: "wi-hard",
          title: "Fix race condition in scheduler",
          prompt: "Resolve flaky lock acquisition under parallel load.",
          status: "completed",
          completedAt: "2026-01-03T00:00:00.000Z",
          artifacts: [
            {
              id: "art-pr",
              kind: "PULL_REQUEST",
              title: "PR #42",
              uri: "https://github.com/acme/turbo/pull/42",
              createdAt: "2026-01-03T00:00:00.000Z",
            },
          ],
        }),
      );
      await store.recordWorkerRun(
        makeWorkerRun({
          runId: "r-hard-1",
          workItemId: "wi-hard",
          stageName: "triage",
          startedAt: "2026-01-03T00:00:00.000Z",
          finishedAt: "2026-01-03T00:01:00.000Z",
          usage: { inputTokens: 500, outputTokens: 200, totalCostUsd: 0.2 },
        }),
      );
      await store.recordWorkerRun(
        makeWorkerRun({
          runId: "r-hard-2",
          workItemId: "wi-hard",
          stageName: "implement",
          diffPath: "runs/r-hard-2.diff",
          startedAt: "2026-01-03T00:01:00.000Z",
          finishedAt: "2026-01-03T00:05:00.000Z",
          usage: { inputTokens: 1200, outputTokens: 600, totalCostUsd: 0.5 },
        }),
      );
      await store.appendEvent({
        id: "ev-sha",
        workItemId: "wi-hard",
        timestamp: "2026-01-03T00:00:00.000Z",
        type: "stage_entered",
        stageName: "implement",
        payload: { baseRefs: { "acme/turbo": SHA_1 } },
      });
      await store.recordScore({
        id: "sc-h1",
        scorerSlug: "quality",
        scorerName: "Quality",
        workItemId: "wi-hard",
        label: "poor",
        score: 0,
        passed: false,
        rationale: "Initial attempt missed lock timeout.",
        durationMs: 20,
        createdAt: "2026-01-03T00:05:00.000Z",
      });
      await store.recordScore({
        id: "sc-h2",
        scorerSlug: "quality",
        scorerName: "Quality",
        workItemId: "wi-hard",
        label: "excellent",
        score: 1,
        passed: true,
        rationale: "Final attempt added deterministic lock test.",
        durationMs: 20,
        createdAt: "2026-01-03T00:06:00.000Z",
      });

      await store.createWorkItem(
        makeWorkItem({
          id: "wi-failed-ignored",
          title: "Unfinished task",
          prompt: "Should not be mined",
          status: "failed",
        }),
      );

      const curator = createBenchmarkCurator({
        store,
        defaultCommitSha: SHA_2,
      });
      const result = await curator.curate({
        factory: { ...makeBaseFactory(), rootDir: tempDir },
        suiteSlug: "mined-hard-tasks",
        sampleSize: 20,
        limit: 1,
      });

      expect(result.sampledCount).toBe(2);
      expect(result.selectedCount).toBe(1);
      expect(result.candidates[0]!.workItemId).toBe("wi-hard");
      expect(result.candidates[0]!.costUsd).toBeCloseTo(0.7);
      expect(result.candidates[0]!.durationMs).toBe(300000);
      expect(result.candidates[0]!.startingRepoRefs).toEqual([
        {
          codeForge: "github",
          owner: "acme",
          repo: "turbo",
          commitSha: SHA_1,
        },
      ]);
      expect(existsSync(result.suiteFilePath)).toBe(true);
      expect(result.taskFilePaths).toHaveLength(1);
      expect(existsSync(result.taskFilePaths[0]!)).toBe(true);

      const ajv = loadSchemaRegistryAjv();
      const validateSuite = ajv.getSchema(SCHEMA_IDS["benchmark-suite"])!;
      const validateTask = ajv.getSchema(SCHEMA_IDS["benchmark-task"])!;

      const suiteYaml = parseYaml(
        readFileSync(result.suiteFilePath, "utf8"),
      ) as Record<string, unknown>;
      expect(validateSuite(suiteYaml)).toBe(true);
      expect(suiteYaml.tasks).toHaveLength(1);

      const taskYaml = parseYaml(
        readFileSync(result.taskFilePaths[0]!, "utf8"),
      ) as Record<string, unknown>;
      expect(validateTask(taskYaml)).toBe(true);
      expect(taskYaml.startingRepoRefs).toEqual([
        {
          codeForge: "github",
          owner: "acme",
          repo: "turbo",
          ref: SHA_1,
        },
      ]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("fails closed when a 40-char starting commit SHA is missing or invalid", async () => {
    const store = new InMemoryRunStore();
    await store.createWorkItem(
      makeWorkItem({
        id: "wi-no-sha",
        title: "Task without SHA",
        prompt: "Do work",
        status: "completed",
      }),
    );

    const missingShaCurator = new DefaultBenchmarkCurator({
      store,
      writeToFactoryRoot: false,
    });
    await expect(
      missingShaCurator.curate({
        factory: makeBaseFactory(),
        suiteSlug: "missing-sha",
      }),
    ).rejects.toThrow(/40-character starting commit SHA/);

    const badShaCurator = new DefaultBenchmarkCurator({
      store,
      defaultCommitSha: "deadbeef",
      writeToFactoryRoot: false,
    });
    await expect(
      badShaCurator.curate({
        factory: makeBaseFactory(),
        suiteSlug: "bad-sha",
      }),
    ).rejects.toThrow(/40-character hex SHA/);
  });
});

describe("DefaultSelfImprovementLoop", () => {
  it("gates failed scores by minFailures and skips empty proposal input", async () => {
    const store = new InMemoryRunStore();
    await store.recordScore({
      id: "sc-1",
      scorerSlug: "quality",
      scorerName: "Quality",
      workItemId: "wi-1",
      label: "poor",
      score: 0,
      passed: false,
      rationale: "No error handling.",
      durationMs: 10,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    await store.recordScore({
      id: "sc-2",
      scorerSlug: "quality",
      scorerName: "Quality",
      workItemId: "wi-2",
      label: "excellent",
      score: 1,
      passed: true,
      rationale: "Great.",
      durationMs: 10,
      createdAt: "2026-01-01T00:00:01.000Z",
    });

    const runners: RunnerManager = {
      acquire: vi.fn(),
      cleanupStale: async () => 0,
    };
    const loop = createSelfImprovementLoop({
      store,
      runners,
      idFactory: () => "prop-0",
      now: () => new Date("2026-01-01T00:05:00.000Z"),
    });

    const belowThreshold = await loop.collectFailedScores({
      scorerSlug: "quality",
      minFailures: 2,
    });
    expect(belowThreshold).toEqual([]);

    const skipped = await loop.proposeImprovements({
      factory: makeBaseFactory(),
      failedScores: belowThreshold,
      openPullRequest: true,
    });
    expect(skipped.status).toBe("skipped");
    expect(skipped.failedScoreIds).toEqual([]);
    expect(runners.acquire).not.toHaveBeenCalled();

    const metThreshold = await loop.collectFailedScores({
      scorerSlug: "quality",
      minFailures: 1,
    });
    expect(metThreshold).toHaveLength(1);
    expect(metThreshold[0]!.id).toBe("sc-1");
  });

  it("proposes edits in an isolated branch and opens a ready (non-draft, non-merged) PR", async () => {
    const store = new InMemoryRunStore();
    const failedScores: ScoreRecord[] = [
      {
        id: "fail-1",
        scorerSlug: "quality",
        scorerName: "Quality",
        workItemId: "wi-10",
        label: "poor",
        score: 0,
        passed: false,
        rationale: "Skipped boundary tests.",
        durationMs: 12,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "fail-2",
        scorerSlug: "quality",
        scorerName: "Quality",
        workItemId: "wi-11",
        label: "poor",
        score: 0,
        passed: false,
        rationale: "Did not follow retry skill.",
        durationMs: 15,
        createdAt: "2026-01-01T00:01:00.000Z",
      },
    ];

    const dispose = vi.fn(async () => {});
    const lease: RunnerLease = {
      leaseId: "imp-lease",
      runner: makeBaseFactory().runners.local!,
      workDir: "/tmp/imp-lease",
      repos: [
        {
          attachment: makeBaseFactory().repositories[0]!,
          checkoutPath: "/tmp/imp-lease/turbo",
          branch: "factory/self-improve-abc12345",
          commitSha: "0123456789abcdef0123456789abcdef01234567",
        },
      ],
      exec: async () => ({
        exitCode: 0,
        stdout:
          " M stages/implement.md\n M factory.yaml\n M blueprints/core/blueprint.yaml\n M scorers/quality/scorer.md\n M automations/triage/automation.md\n M webhooks/github/webhook.yaml\n",
        stderr: "",
        durationMs: 5,
        timedOut: false,
      }),
      dispose,
    };

    const acquire = vi.fn(async () => lease);
    const runners: RunnerManager = {
      acquire,
      cleanupStale: async () => 0,
    };

    let capturedPrSpec: PullRequestSpec | undefined;
    const forgeAdapter: ForgeAdapter = {
      forge: "github",
      pushBranch: vi.fn(async () => ({
        pushed: true,
        commitSha: "fedcba9876543210fedcba9876543210fedcba98",
      })),
      openOrUpdatePullRequest: vi.fn(async (spec): Promise<PullRequestInfo> => {
        capturedPrSpec = spec;
        return {
          id: 99,
          number: 99,
          url: "https://github.com/acme/turbo/pull/99",
          title: spec.title,
          state: "open",
          headBranch: spec.headBranch,
          baseBranch: spec.baseBranch,
          headSha: "fedcba9876543210fedcba9876543210fedcba98",
        };
      }),
      getPullRequest: vi.fn(),
      postComment: vi.fn(),
      mergePullRequest: vi.fn(),
    };
    const forges: ForgeRegistry = {
      get: () => forgeAdapter,
      has: (forge) => forge === "github",
    };

    let capturedPrompt = "";
    const loop = new DefaultSelfImprovementLoop({
      store,
      runners,
      forges,
      idFactory: () => "abc12345",
      now: () => new Date("2026-01-01T00:10:00.000Z"),
      workerExecutor: async (input) => {
        capturedPrompt = input.prompt;
        return {
          summary: "Tighten implement stage checklist and retry skill.",
          targetFiles: ["skills/retry/SKILL.md"],
        };
      },
    });

    const proposal = await loop.proposeImprovements({
      factory: makeBaseFactory(),
      failedScores,
      openPullRequest: true,
    });

    expect(acquire).toHaveBeenCalledWith(
      expect.objectContaining({
        branchName: "factory/self-improve-abc12345",
      }),
    );
    expect(capturedPrompt).toContain("fail-1");
    expect(capturedPrompt).toContain("Skipped boundary tests.");
    expect(capturedPrompt).toContain("fail-2");
    expect(capturedPrompt).toContain("Did not follow retry skill.");
    expect(dispose).toHaveBeenCalledTimes(1);

    expect(proposal.status).toBe("pr_opened");
    expect(proposal.patchBranch).toBe("factory/self-improve-abc12345");
    expect(proposal.pullRequestUrl).toBe("https://github.com/acme/turbo/pull/99");
    expect(proposal.failedScoreIds).toEqual(["fail-1", "fail-2"]);
    expect(proposal.targetFiles).toEqual([
      "automations/triage/automation.md",
      "blueprints/core/blueprint.yaml",
      "factory.yaml",
      "scorers/quality/scorer.md",
      "skills/retry/SKILL.md",
      "stages/implement.md",
      "webhooks/github/webhook.yaml",
    ]);

    expect(capturedPrSpec).toBeDefined();
    expect(capturedPrSpec!.draft).toBe(false);
    expect(capturedPrSpec!.headBranch).toBe("factory/self-improve-abc12345");
    expect(capturedPrSpec!.baseBranch).toBe("main");
    expect(capturedPrSpec!.body).toContain("fail-1");
    expect(capturedPrSpec!.body).toContain("fail-2");
  });

  it("fails closed before push/PR when any modified or untracked file falls outside the editable Factory allowlist", async () => {
    const store = new InMemoryRunStore();
    const failedScores: ScoreRecord[] = [
      {
        id: "fail-sec",
        scorerSlug: "quality",
        scorerName: "Quality",
        workItemId: "wi-sec",
        label: "poor",
        score: 0,
        passed: false,
        rationale: "Need better retry guidance.",
        durationMs: 5,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ];

    const dispose = vi.fn(async () => {});
    const makeLease = (stdout: string, exitCode = 0): RunnerLease => ({
      leaseId: "sec-lease",
      runner: makeBaseFactory().runners.local!,
      workDir: "/tmp/sec-lease",
      repos: [
        {
          attachment: makeBaseFactory().repositories[0]!,
          checkoutPath: "/tmp/sec-lease/turbo",
          branch: "factory/self-improve-sec1",
          commitSha: "0123456789abcdef0123456789abcdef01234567",
        },
      ],
      exec: async () => ({
        exitCode,
        stdout,
        stderr: exitCode === 0 ? "" : "git failed",
        durationMs: 5,
        timedOut: false,
      }),
      dispose,
    });

    const pushBranch = vi.fn();
    const openOrUpdatePullRequest = vi.fn();
    const forgeAdapter: ForgeAdapter = {
      forge: "github",
      pushBranch,
      openOrUpdatePullRequest,
      getPullRequest: vi.fn(),
      postComment: vi.fn(),
      mergePullRequest: vi.fn(),
    };
    const forges: ForgeRegistry = {
      get: () => forgeAdapter,
      has: (forge) => forge === "github",
    };

    const badStatuses = [
      " M skills/retry/SKILL.md\n?? src/hack.ts\n",
      " M package.json\n",
      " M .env\n",
      "R  src/secret.ts -> skills/leak.md\n",
      " M skills/../package.json\n",
    ];

    for (const statusOut of badStatuses) {
      const runners: RunnerManager = {
        acquire: vi.fn(async () => makeLease(statusOut)),
        cleanupStale: async () => 0,
      };
      const loop = new DefaultSelfImprovementLoop({
        store,
        runners,
        forges,
        idFactory: () => "sec1",
        workerExecutor: async () => ({
          summary: "Attempted out-of-scope edit.",
          targetFiles: ["skills/retry/SKILL.md"],
        }),
      });
      await expect(
        loop.proposeImprovements({
          factory: makeBaseFactory(),
          failedScores,
          openPullRequest: true,
        }),
      ).rejects.toThrow(/security boundary violation/i);
    }

    const failedStatusLoop = new DefaultSelfImprovementLoop({
      store,
      runners: {
        acquire: vi.fn(async () => makeLease("", 128)),
        cleanupStale: async () => 0,
      },
      forges,
      idFactory: () => "sec2",
      workerExecutor: async () => ({
        summary: "git status failure case",
      }),
    });
    await expect(
      failedStatusLoop.proposeImprovements({
        factory: makeBaseFactory(),
        failedScores,
        openPullRequest: true,
      }),
    ).rejects.toThrow(/failed closed/i);

    expect(pushBranch).not.toHaveBeenCalled();
    expect(openOrUpdatePullRequest).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledTimes(badStatuses.length + 1);
  });

  it("enforces HookEngine.prepare/dispose and embeds transcripts and diffs in improvement prompts", async () => {
    const store = new InMemoryRunStore();
    const run = makeWorkerRun({
      runId: "run-imp-1",
      workItemId: "wi-imp",
      stageName: "implement",
    });
    await store.recordWorkerRun(run);
    await store.saveRunTranscript(
      "wi-imp",
      run.runId,
      '{"event":"assistant","text":"forgot edge case test"}',
    );
    await store.saveRunDiff(
      "wi-imp",
      run.runId,
      "diff --git a/src/retry.ts b/src/retry.ts\n-return 1;\n+return 2;",
    );

    const hookDispose = vi.fn(async () => {});
    const hookSession: PreparedHookSession = {
      sessionId: "imp-sess",
      workItemId: "factory/self-improve-imp1",
      sources: [],
      evaluate: async () => ({ decision: "allow", strict: true, durationMs: 1 }),
      loadDeferred: async () => {},
      getReport: () => ({
        sessionId: "imp-sess",
        workItemId: "factory/self-improve-imp1",
        loadedSources: [],
        totalInvocations: 0,
        denials: [],
        failures: [],
      }),
      dispose: hookDispose,
    };
    const prepare = vi.fn(async () => hookSession);
    const hooks: HookEngine = { prepare };

    const leaseDispose = vi.fn(async () => {});
    const lease: RunnerLease = {
      leaseId: "imp-hook-lease",
      runner: makeBaseFactory().runners.local!,
      workDir: "/tmp/imp-hook-lease",
      repos: [],
      exec: async () => ({
        exitCode: 0,
        stdout: " M workers/task-worker/worker.md\n",
        stderr: "",
        durationMs: 2,
        timedOut: false,
      }),
      dispose: leaseDispose,
    };

    let capturedPrompt = "";
    let capturedHooks: PreparedHookSession | undefined;
    const adapter: HarnessAdapter = {
      driver: "claude-code",
      runTurn: vi.fn(async (input) => {
        capturedPrompt = input.prompt;
        capturedHooks = input.hooks;
        return {
          sessionId: input.sessionId,
          success: true,
          outputText: "Updated worker guidance.",
          durationMs: 10,
        };
      }),
    };

    const loop = new DefaultSelfImprovementLoop({
      store,
      runners: {
        acquire: vi.fn(async () => lease),
        cleanupStale: async () => 0,
      },
      harnesses: { get: () => adapter },
      hooks,
      idFactory: () => "imp1",
    });

    const proposal = await loop.proposeImprovements({
      factory: makeBaseFactory(),
      failedScores: [
        {
          id: "fs-1",
          scorerSlug: "quality",
          scorerName: "Quality",
          workItemId: "wi-imp",
          label: "poor",
          score: 0,
          passed: false,
          rationale: "Missed retry edge case.",
          durationMs: 10,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      openPullRequest: false,
    });

    expect(proposal.status).toBe("proposed");
    expect(proposal.targetFiles).toEqual(["workers/task-worker/worker.md"]);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(capturedHooks).toBe(hookSession);
    expect(hookDispose).toHaveBeenCalledTimes(1);
    expect(leaseDispose).toHaveBeenCalledTimes(1);
    expect(capturedPrompt).toContain("Persisted run transcripts and diffs:");
    expect(capturedPrompt).toContain("forgot edge case test");
    expect(capturedPrompt).toContain("+return 2;");
  });
});
