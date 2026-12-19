import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  CompiledBlueprintScope,
  CompiledFactory,
  CompiledRunner,
  CompiledWorker,
  HarnessAdapter,
  HarnessDriver,
  HarnessRegistry,
  HarnessTurnInput,
  HarnessTurnResult,
  HookEngine,
  HookEvent,
  HookVerdict,
  PreparedHookSession,
  RepoAttachment,
  RunnerLease,
  RunnerManager,
} from "../../src/contracts/index.js";
import { createBlueprintEngine } from "../../src/engine/index.js";
import { createRunStore, FileRunStore } from "../../src/store/index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

interface RecordedLease {
  readonly leaseId: string;
  readonly runnerName: string;
  readonly workItemId: string;
  readonly branchName?: string;
  readonly secrets?: Readonly<Record<string, string>>;
  readonly requiredRepos: readonly RepoAttachment[];
  disposed: boolean;
}

interface RecordedHookSession {
  readonly sessionId: string;
  readonly workerName: string;
  readonly workspaceDir: string;
  disposed: boolean;
  denials: HookVerdict[];
}

interface RecordedTurn {
  readonly workerName: string;
  readonly stageName?: string;
  readonly sessionId: string;
  readonly leaseId: string;
  readonly resumeSession: boolean;
  readonly prompt: string;
  readonly env?: Readonly<Record<string, string>>;
}

function createTestRuntime(
  onTurn: (
    input: HarnessTurnInput,
    turnIndex: number,
  ) => Promise<HarnessTurnResult> | HarnessTurnResult,
) {
  const leases: RecordedLease[] = [];
  const hookSessions: RecordedHookSession[] = [];
  const turns: RecordedTurn[] = [];
  let leaseSeq = 0;
  let turnSeq = 0;

  const runners: RunnerManager = {
    async acquire(params) {
      leaseSeq += 1;
      const leaseId = `lease-${leaseSeq}`;
      const record: RecordedLease = {
        leaseId,
        runnerName: params.runner.name,
        workItemId: params.workItemId,
        branchName: params.branchName,
        secrets: params.secrets,
        requiredRepos: params.requiredRepos,
        disposed: false,
      };
      leases.push(record);
      const lease: RunnerLease = {
        leaseId,
        runner: params.runner,
        workDir: `/tmp/worktrees/${leaseId}`,
        repos: params.requiredRepos.map((attachment) => ({
          attachment,
          checkoutPath: `/tmp/worktrees/${leaseId}/${attachment.name}`,
          branch: params.branchName ?? "main",
          commitSha: "0123456789abcdef0123456789abcdef01234567",
        })),
        async exec() {
          return {
            exitCode: 0,
            stdout: "",
            stderr: "",
            durationMs: 1,
            timedOut: false,
          };
        },
        async dispose() {
          record.disposed = true;
        },
      };
      return lease;
    },
    async cleanupStale() {
      return 0;
    },
  };

  const hooks: HookEngine = {
    async prepare(params) {
      const record: RecordedHookSession = {
        sessionId: params.sessionId,
        workerName: params.worker.name,
        workspaceDir: params.workspaceDir,
        disposed: false,
        denials: [],
      };
      hookSessions.push(record);
      const session: PreparedHookSession = {
        sessionId: params.sessionId,
        workItemId: params.workItemId,
        sources: params.worker.hooks,
        async evaluate(_event: HookEvent): Promise<HookVerdict> {
          return { decision: "allow", strict: true, durationMs: 1 };
        },
        async loadDeferred() {},
        getReport() {
          return {
            sessionId: params.sessionId,
            workItemId: params.workItemId,
            loadedSources: params.worker.hooks,
            totalInvocations: record.denials.length,
            denials: record.denials,
            failures: [],
          };
        },
        async dispose() {
          record.disposed = true;
        },
      };
      return session;
    },
  };

  const makeAdapter = (driver: HarnessDriver): HarnessAdapter => ({
    driver,
    async runTurn(input) {
      turnSeq += 1;
      turns.push({
        workerName: input.worker.name,
        stageName: input.stageName,
        sessionId: input.sessionId,
        leaseId: input.lease.leaseId,
        resumeSession: input.resumeSession ?? false,
        prompt: input.prompt,
        env: input.env,
      });
      return onTurn(input, turnSeq);
    },
  });

  const harnesses: HarnessRegistry = {
    get(driver) {
      return makeAdapter(driver);
    },
  };

  return { runners, hooks, harnesses, leases, hookSessions, turns };
}

function makeWorker(
  name: string,
  role: CompiledWorker["workerRole"],
  overrides: Partial<CompiledWorker> = {},
): CompiledWorker {
  return {
    name,
    workerRole: role,
    spawnableBy: [],
    harness: {
      type: "claude-code",
      model: "claude-sonnet-4-5",
    },
    runner: "local-dev",
    secrets: [],
    mcpServers: {},
    requiredRepos: [],
    hooks: [],
    prompt: `System prompt for ${name}`,
    skillPaths: [],
    ...overrides,
  };
}

function makeRunner(name: string): CompiledRunner {
  return {
    name,
    kind: "local-worktree",
    os: "linux",
    capabilities: { computerUse: false },
    setupCommands: [],
  };
}

function makeFactory(params: {
  readonly blueprint?: CompiledBlueprintScope;
  readonly workers?: Readonly<Record<string, CompiledWorker>>;
  readonly automations?: CompiledFactory["automations"];
}): CompiledFactory {
  const defaultWorkers: Record<string, CompiledWorker> = {
    foreman: makeWorker("foreman", "foreman"),
    "task-worker": makeWorker("task-worker", "implement"),
    researcher: makeWorker("researcher", "custom", {
      secrets: ["RESEARCH_KEY"],
    }),
  };

  return {
    rootDir: "/tmp/factory",
    schemaVersion: "0.2.0",
    name: "test-factory",
    codeForges: ["github"],
    repositories: [
      {
        codeForge: "github",
        owner: "acme",
        name: "turbo",
        deferred: false,
      },
      {
        codeForge: "github",
        owner: "acme",
        name: "docs",
        deferred: true,
      },
    ],
    secrets: ["RESEARCH_KEY", "DEPLOY_KEY"],
    mcpServers: {},
    hooks: [],
    foremanWorker: "foreman",
    blueprint: params.blueprint,
    workers: params.workers ?? defaultWorkers,
    runners: {
      "local-dev": makeRunner("local-dev"),
    },
    automations: params.automations ?? {},
    webhooks: {},
    scorers: {},
    benchmarks: {},
    sharedSkillPaths: [],
    diagnostics: [],
  };
}

function makeWarpCoreBlueprint(options?: {
  readonly withHandoffGate?: boolean;
}): CompiledBlueprintScope {
  const workScope: CompiledBlueprintScope = {
    worker: "task-worker",
    start: [{ stage: "triage", unconditional: true }],
    stageOrder: ["triage", "implement", "review"],
    stages: {
      triage: {
        kind: "leaf",
        name: "triage",
        worker: "task-worker",
        prompt: "Triage the issue",
        gates: [],
        to: [{ stage: "implement", unconditional: true }],
      },
      implement: {
        kind: "leaf",
        name: "implement",
        worker: "task-worker",
        prompt: "Implement the fix",
        gates: [],
        to: [{ stage: "review", unconditional: true }],
      },
      review: {
        kind: "leaf",
        name: "review",
        worker: "task-worker",
        prompt: "Review the implementation",
        gates: [],
        to: [
          { stage: "implement", when: "review found issues", unconditional: false },
          { stage: "end", when: "review approved", unconditional: false },
        ],
      },
    },
  };

  return {
    worker: "foreman",
    start: [{ stage: "work", unconditional: true }],
    stageOrder: ["work", "nightly_qa"],
    stages: {
      work: {
        kind: "scope",
        name: "work",
        worker: "task-worker",
        scope: workScope,
        gates:
          options?.withHandoffGate === true
            ? [
                {
                  name: "handoff",
                  prompt: "Review PR and merge or request changes",
                  outputs: "merged or more work needed",
                },
              ]
            : [],
        to:
          options?.withHandoffGate === true
            ? [
                {
                  stage: "work",
                  when: "handoff answer is more work needed",
                  unconditional: false,
                },
                {
                  stage: "end",
                  when: "handoff answer is merged",
                  unconditional: false,
                },
              ]
            : [{ stage: "end", unconditional: true }],
      },
      nightly_qa: {
        kind: "leaf",
        name: "nightly_qa",
        worker: "task-worker",
        prompt: "Run nightly QA sweep",
        gates: [],
        to: [{ stage: "end", unconditional: true }],
      },
    },
  };
}

describe("FileRunStore", () => {
  it("persists per-work-item files atomically, supports cold reload, and computes accurate metrics", async () => {
    const stateDir = await makeTempDir("open-factory-store-");
    const store = createRunStore(stateDir);

    const wi1 = await store.createWorkItem({
      id: "wi-1",
      factoryName: "test-factory",
      title: "First item",
      prompt: "Do work",
      status: "running",
      entryType: "foreman",
      entryTarget: "foreman",
      context: { ticket: "TF-1" },
      artifacts: [],
    });

    const wi2 = await store.createWorkItem({
      id: "wi-2",
      factoryName: "test-factory",
      title: "Second item",
      prompt: "Wait on gate",
      status: "waiting_human",
      entryType: "stage",
      entryTarget: "work",
      openGateId: "gate-open",
      context: {},
      artifacts: [],
    });

    expect(
      existsSync(join(stateDir, "work-items", "wi-1", "work-item.json")),
    ).toBe(true);
    expect(wi1.createdAt).toBe(wi1.updatedAt);

    await store.recordWorkerRun({
      runId: "run-1",
      workItemId: "wi-1",
      stageName: "implement",
      workerName: "task-worker",
      driver: "claude-code",
      model: "claude-sonnet-4-5",
      sessionId: "sess-1",
      status: "running",
      startedAt: "2026-01-01T00:00:00.000Z",
    });

    await store.recordWorkerRun({
      runId: "run-2",
      workItemId: "wi-2",
      stageName: "work",
      workerName: "task-worker",
      driver: "agy",
      model: "gemini-2.5-pro",
      sessionId: "sess-2",
      status: "waiting_human",
      startedAt: "2026-01-01T00:01:00.000Z",
      finishedAt: "2026-01-01T00:01:05.000Z",
      usage: {
        inputTokens: 100,
        outputTokens: 50,
        totalCostUsd: 0.02,
      },
    });

    await store.saveGateCheckpoint({
      id: "gate-open",
      workItemId: "wi-2",
      stageName: "work",
      gateName: "handoff",
      prompt: "Merge PR?",
      expectedOutputs: "merged or changes_requested",
      status: "open",
      openedAt: "2026-01-01T00:01:05.000Z",
    });

    await store.saveGateCheckpoint({
      id: "gate-answered",
      workItemId: "wi-1",
      stageName: "review",
      gateName: "approval",
      prompt: "Approve?",
      expectedOutputs: "yes",
      status: "answered",
      openedAt: "2026-01-01T00:00:02.000Z",
      answeredAt: "2026-01-01T00:00:03.000Z",
      answer: "yes",
    });

    await Promise.all([
      store.appendEvent({
        id: "ev-1",
        workItemId: "wi-1",
        runId: "run-1",
        timestamp: "2026-01-01T00:00:01.000Z",
        type: "stage_entered",
        stageName: "implement",
        workerName: "task-worker",
        payload: {},
      }),
      store.appendEvent({
        id: "ev-2",
        workItemId: "wi-1",
        runId: "run-1",
        timestamp: "2026-01-01T00:00:02.000Z",
        type: "hook_denial",
        stageName: "implement",
        workerName: "task-worker",
        payload: { reason: "blocked rm" },
      }),
      store.appendEvent({
        id: "ev-3",
        workItemId: "wi-2",
        runId: "run-2",
        timestamp: "2026-01-01T00:01:01.000Z",
        type: "hook_denial",
        stageName: "work",
        workerName: "task-worker",
        payload: { reason: "blocked curl" },
      }),
      store.addArtifact("wi-1", {
        id: "art-1",
        kind: "PLAN",
        title: "Implementation Plan",
        createdAt: "2026-01-01T00:00:01.500Z",
      }),
    ]);

    await store.recordScore({
      id: "score-1",
      scorerSlug: "quality",
      scorerName: "Quality",
      workItemId: "wi-1",
      label: "pass",
      score: 1,
      passed: true,
      rationale: "Clean code",
      durationMs: 200,
      createdAt: "2026-01-01T00:00:10.000Z",
    });
    expect(existsSync(join(stateDir, "scores", "score-1.json"))).toBe(true);

    const coldStore = new FileRunStore(stateDir);
    await coldStore.updateWorkerRun("run-1", {
      status: "completed",
      finishedAt: "2026-01-01T00:00:03.250Z",
      usage: {
        inputTokens: 250,
        outputTokens: 125,
        totalCostUsd: 0.05,
      },
    });
    await coldStore.updateWorkItem("wi-1", {
      status: "completed",
      completedAt: "2026-01-01T00:00:03.250Z",
    });

    const reloadedWi1 = await coldStore.getWorkItem("wi-1");
    expect(reloadedWi1?.status).toBe("completed");
    expect(reloadedWi1?.artifacts).toHaveLength(1);
    expect(reloadedWi1?.artifacts[0]?.title).toBe("Implementation Plan");

    const openGates = await coldStore.listOpenGates();
    expect(openGates.map((g) => g.id)).toEqual(["gate-open"]);
    const loadedGate = await coldStore.getGateCheckpoint("gate-open");
    expect(loadedGate?.gateName).toBe("handoff");

    const eventsRaw = await readFile(
      join(stateDir, "work-items", "wi-1", "events.jsonl"),
      "utf8",
    );
    expect(eventsRaw.trim().split("\n")).toHaveLength(2);
    const eventsAfterEv1 = await coldStore.listEvents("wi-1", "ev-1");
    expect(eventsAfterEv1).toHaveLength(1);
    expect(eventsAfterEv1[0]?.type).toBe("hook_denial");

    const waitingItems = await coldStore.listWorkItems({
      status: "waiting_human",
    });
    expect(waitingItems.map((i) => i.id)).toEqual([wi2.id]);

    const passedScores = await coldStore.listScores({
      workItemId: "wi-1",
      passed: true,
    });
    expect(passedScores).toHaveLength(1);

    const summary = await coldStore.getMetricsSummary();
    expect(summary).toEqual({
      totalWorkItems: 2,
      byStatus: {
        queued: 0,
        running: 0,
        waiting_human: 1,
        completed: 1,
        failed: 0,
        cancelled: 0,
      },
      totalRuns: 2,
      totalDurationMs: 8250,
      totalCostUsd: 0.07,
      totalInputTokens: 350,
      totalOutputTokens: 175,
      hookDenials: 2,
      openGates: 1,
      mergedPullRequests: 0,
      costPerMergedPrUsd: null,
    });
  });

  it("computes mergedPullRequests and costPerMergedPrUsd in getMetricsSummary()", async () => {
    const stateDir = await makeTempDir("open-factory-roi-");
    const store = createRunStore(stateDir);

    await store.createWorkItem({
      id: "wi-merged-artifact",
      factoryName: "test-factory",
      title: "Merged via artifact",
      prompt: "Ship PR 1",
      status: "completed",
      entryType: "foreman",
      entryTarget: "foreman",
      context: {},
      artifacts: [
        {
          id: "pr-1",
          kind: "PULL_REQUEST",
          title: "PR #1",
          uri: "https://github.com/acme/turbo/pull/1",
          metadata: { number: 1, state: "merged", merged: true },
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      completedAt: "2026-01-01T00:01:00.000Z",
    });
    await store.recordWorkerRun({
      runId: "run-a",
      workItemId: "wi-merged-artifact",
      workerName: "task-worker",
      driver: "agy",
      model: "gemini-2.5-pro",
      sessionId: "sess-a",
      status: "completed",
      startedAt: "2026-01-01T00:00:00.000Z",
      finishedAt: "2026-01-01T00:01:00.000Z",
      usage: { inputTokens: 100, outputTokens: 50, totalCostUsd: 0.6 },
    });

    await store.createWorkItem({
      id: "wi-merged-gate",
      factoryName: "test-factory",
      title: "Merged via handoff gate",
      prompt: "Ship PR 2",
      status: "completed",
      entryType: "foreman",
      entryTarget: "foreman",
      context: {},
      artifacts: [],
      completedAt: "2026-01-01T00:02:00.000Z",
    });
    await store.saveGateCheckpoint({
      id: "gate-handoff-2",
      workItemId: "wi-merged-gate",
      stageName: "work",
      gateName: "handoff",
      prompt: "Merge?",
      expectedOutputs: "merged",
      status: "answered",
      openedAt: "2026-01-01T00:01:00.000Z",
      answeredAt: "2026-01-01T00:02:00.000Z",
      answer: "merged",
      answeredBy: "forge-webhook",
    });
    await store.recordWorkerRun({
      runId: "run-b",
      workItemId: "wi-merged-gate",
      workerName: "task-worker",
      driver: "agy",
      model: "gemini-2.5-pro",
      sessionId: "sess-b",
      status: "completed",
      startedAt: "2026-01-01T00:01:00.000Z",
      finishedAt: "2026-01-01T00:02:00.000Z",
      usage: { inputTokens: 100, outputTokens: 50, totalCostUsd: 0.4 },
    });

    await store.createWorkItem({
      id: "wi-open-not-completed",
      factoryName: "test-factory",
      title: "Still open",
      prompt: "Ship PR 3",
      status: "waiting_human",
      entryType: "foreman",
      entryTarget: "foreman",
      context: {},
      artifacts: [
        {
          id: "pr-3",
          kind: "PULL_REQUEST",
          title: "PR #3",
          uri: "https://github.com/acme/turbo/pull/3",
          metadata: { number: 3, state: "merged", merged: true },
          createdAt: "2026-01-01T00:02:00.000Z",
        },
      ],
    });

    const summary = await store.getMetricsSummary();
    expect(summary.mergedPullRequests).toBe(2);
    expect(summary.totalCostUsd).toBeCloseTo(1.0);
    expect(summary.costPerMergedPrUsd).toBeCloseTo(0.5);
  });
});

describe("DefaultBlueprintEngine", () => {
  it("runs nested work scope with warm task-worker session across triage -> implement -> review -> implement -> review -> end", async () => {
    const stateDir = await makeTempDir("open-factory-warm-");
    const store = createRunStore(stateDir);
    let reviewCount = 0;

    const runtime = createTestRuntime((input) => {
      if (input.stageName === "review") {
        reviewCount += 1;
        return {
          sessionId: input.sessionId,
          success: true,
          outputText: reviewCount === 1 ? "Needs fixes" : "Looks good",
          transition: {
            toStage: reviewCount === 1 ? "implement" : "end",
            summary: reviewCount === 1 ? "Fix edge case" : "Approved",
          },
          usage: { inputTokens: 10, outputTokens: 5, totalCostUsd: 0.01 },
          durationMs: 10,
        };
      }
      return {
        sessionId: input.sessionId,
        success: true,
        outputText: `Completed ${input.stageName}`,
        usage: { inputTokens: 10, outputTokens: 5, totalCostUsd: 0.01 },
        durationMs: 10,
      };
    });

    const engine = createBlueprintEngine({
      store,
      runners: runtime.runners,
      harnesses: runtime.harnesses,
      hooks: runtime.hooks,
    });

    const factory = makeFactory({ blueprint: makeWarpCoreBlueprint() });
    const result = await engine.startWorkItem({
      factory,
      prompt: "Fix bug #42",
    });

    expect(result.status).toBe("completed");
    expect(runtime.turns.map((t) => t.stageName)).toEqual([
      "triage",
      "implement",
      "review",
      "implement",
      "review",
    ]);
    expect(runtime.turns.map((t) => t.resumeSession)).toEqual([
      false,
      true,
      true,
      true,
      true,
    ]);
    const sessionIds = new Set(runtime.turns.map((t) => t.sessionId));
    expect(sessionIds.size).toBe(1);
    const leaseIds = new Set(runtime.turns.map((t) => t.leaseId));
    expect(leaseIds.size).toBe(1);

    expect(runtime.leases).toHaveLength(1);
    expect(runtime.leases[0]?.branchName).toBe(`factory/${result.id}`);
    expect(runtime.leases[0]?.disposed).toBe(true);
    expect(runtime.hookSessions[0]?.disposed).toBe(true);

    const runs = await store.listWorkerRuns(result.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe("completed");
    expect(runs[0]?.usage?.inputTokens).toBe(50);
  });

  it("records parentRunId and isolated runner/hook/secret sessions on cross-worker handoff (foreman -> researcher -> task-worker)", async () => {
    const stateDir = await makeTempDir("open-factory-handoff-");
    const store = createRunStore(stateDir);

    const blueprint: CompiledBlueprintScope = {
      worker: "foreman",
      start: [{ stage: "plan", unconditional: true }],
      stageOrder: ["plan", "research", "implement"],
      stages: {
        plan: {
          kind: "leaf",
          name: "plan",
          worker: "foreman",
          outputs: "research questions",
          prompt: "Plan the research",
          gates: [],
          to: [{ stage: "research", unconditional: true }],
        },
        research: {
          kind: "leaf",
          name: "research",
          worker: "researcher",
          inputs: "research questions",
          outputs: "findings summary",
          prompt: "Investigate codebase",
          gates: [],
          to: [{ stage: "implement", unconditional: true }],
        },
        implement: {
          kind: "leaf",
          name: "implement",
          worker: "task-worker",
          inputs: "findings summary",
          prompt: "Implement solution",
          gates: [],
          to: [{ stage: "end", unconditional: true }],
        },
      },
    };

    const runtime = createTestRuntime((input) => {
      if (input.stageName === "plan") {
        return {
          sessionId: input.sessionId,
          success: true,
          outputText: "Check auth module",
          transition: {
            toStage: "research",
            summary: "Focus on auth",
            outputs: { target: "src/auth.ts" },
          },
          durationMs: 5,
        };
      }
      if (input.stageName === "research") {
        return {
          sessionId: input.sessionId,
          success: true,
          outputText: "Found token expiry bug",
          transition: {
            toStage: "implement",
            summary: "Expiry check inverted",
            outputs: { line: 42 },
          },
          durationMs: 5,
        };
      }
      return {
        sessionId: input.sessionId,
        success: true,
        outputText: "Fixed line 42",
        durationMs: 5,
      };
    });

    const engine = createBlueprintEngine({
      store,
      runners: runtime.runners,
      harnesses: runtime.harnesses,
      hooks: runtime.hooks,
      resolveSecrets: (names) => {
        const out: Record<string, string> = {};
        for (const name of names) {
          out[name] = `secret-value:${name}`;
        }
        return out;
      },
    });

    const result = await engine.startWorkItem({
      factory: makeFactory({ blueprint }),
      prompt: "Fix auth expiry",
    });

    expect(result.status).toBe("completed");
    expect(runtime.leases).toHaveLength(3);
    expect(runtime.hookSessions).toHaveLength(3);
    for (const lease of runtime.leases) {
      expect(lease.branchName).toBe(`factory/${result.id}`);
      expect(lease.disposed).toBe(true);
    }
    for (const hs of runtime.hookSessions) {
      expect(hs.disposed).toBe(true);
    }

    const researcherTurn = runtime.turns.find(
      (t) => t.workerName === "researcher",
    );
    expect(researcherTurn?.env).toEqual({
      RESEARCH_KEY: "secret-value:RESEARCH_KEY",
    });
    expect(researcherTurn?.prompt).toContain("Focus on auth");
    expect(researcherTurn?.prompt).toContain('"target":"src/auth.ts"');

    const taskWorkerTurn = runtime.turns.find(
      (t) => t.workerName === "task-worker",
    );
    expect(taskWorkerTurn?.env).toBeUndefined();
    expect(taskWorkerTurn?.prompt).toContain("Expected Stage Inputs:");
    expect(taskWorkerTurn?.prompt).toContain("findings summary");
    expect(taskWorkerTurn?.prompt).toContain("Expiry check inverted");
    expect(taskWorkerTurn?.prompt).toContain('"line":42');

    const runs = await store.listWorkerRuns(result.id);
    expect(runs).toHaveLength(3);
    const foremanRun = runs.find((r) => r.workerName === "foreman");
    const researcherRun = runs.find((r) => r.workerName === "researcher");
    const taskWorkerRun = runs.find((r) => r.workerName === "task-worker");
    expect(foremanRun?.parentRunId).toBeUndefined();
    expect(researcherRun?.parentRunId).toBe(foremanRun?.runId);
    expect(taskWorkerRun?.parentRunId).toBe(foremanRun?.runId);
  });

  it("pauses on work.gates.handoff, survives cold reload via resumeGate looping back on 'more work needed', and completes on 'merged'", async () => {
    const stateDir = await makeTempDir("open-factory-gate-");
    const factory = makeFactory({
      blueprint: makeWarpCoreBlueprint({ withHandoffGate: true }),
    });

    const runtime1 = createTestRuntime((input) => {
      if (input.stageName === "review") {
        return {
          sessionId: input.sessionId,
          success: true,
          outputText: "Ready for handoff",
          transition: { toStage: "end" },
          durationMs: 5,
        };
      }
      return {
        sessionId: input.sessionId,
        success: true,
        outputText: `Did ${input.stageName}`,
        durationMs: 5,
      };
    });

    const engine1 = createBlueprintEngine({
      store: createRunStore(stateDir),
      runners: runtime1.runners,
      harnesses: runtime1.harnesses,
      hooks: runtime1.hooks,
    });

    const paused1 = await engine1.startWorkItem({
      factory,
      prompt: "Ship feature X",
    });

    expect(paused1.status).toBe("waiting_human");
    expect(paused1.openGateId).toBeDefined();
    expect(paused1.currentStage).toBe("work");
    expect(runtime1.leases[0]?.disposed).toBe(true);
    const initialSessionId = runtime1.turns[0]?.sessionId;
    expect(initialSessionId).toBeDefined();

    const runtime2 = createTestRuntime((input) => {
      if (input.stageName === "work") {
        return {
          sessionId: input.sessionId,
          success: true,
          outputText: "Looping back to work",
          transition: { toStage: "work" },
          durationMs: 5,
        };
      }
      if (input.stageName === "review") {
        return {
          sessionId: input.sessionId,
          success: true,
          outputText: "Fixed review feedback",
          transition: { toStage: "end" },
          durationMs: 5,
        };
      }
      return {
        sessionId: input.sessionId,
        success: true,
        outputText: `Pass 2 ${input.stageName}`,
        durationMs: 5,
      };
    });

    const coldEngine2 = createBlueprintEngine({
      store: createRunStore(stateDir),
      runners: runtime2.runners,
      harnesses: runtime2.harnesses,
      hooks: runtime2.hooks,
    });

    const paused2 = await coldEngine2.resumeGate({
      factory,
      workItemId: paused1.id,
      gateId: paused1.openGateId!,
      answer: "more work needed",
      answeredBy: "alice",
    });

    expect(paused2.status).toBe("waiting_human");
    expect(paused2.openGateId).toBeDefined();
    expect(paused2.openGateId).not.toBe(paused1.openGateId);
    expect(runtime2.turns.map((t) => t.stageName)).toEqual([
      "work",
      "triage",
      "implement",
      "review",
    ]);
    for (const turn of runtime2.turns) {
      expect(turn.sessionId).toBe(initialSessionId);
      expect(turn.resumeSession).toBe(true);
    }
    expect(runtime2.leases[0]?.branchName).toBe(`factory/${paused1.id}`);
    expect(runtime2.leases[0]?.disposed).toBe(true);

    const runtime3 = createTestRuntime((input) => ({
      sessionId: input.sessionId,
      success: true,
      outputText: "PR merged",
      transition: { toStage: "end" },
      durationMs: 5,
    }));

    const coldEngine3 = createBlueprintEngine({
      store: createRunStore(stateDir),
      runners: runtime3.runners,
      harnesses: runtime3.harnesses,
      hooks: runtime3.hooks,
    });

    const completed = await coldEngine3.resumeGate({
      factory,
      workItemId: paused1.id,
      gateId: paused2.openGateId!,
      answer: "merged",
      answeredBy: "alice",
    });

    expect(completed.status).toBe("completed");
    expect(completed.openGateId).toBeUndefined();
    expect(runtime3.turns).toHaveLength(1);
    expect(runtime3.turns[0]?.sessionId).toBe(initialSessionId);
    expect(runtime3.turns[0]?.resumeSession).toBe(true);
    expect(runtime3.turns[0]?.prompt).toContain("merged");

    const verifyStore = createRunStore(stateDir);
    expect(await verifyStore.listOpenGates(paused1.id)).toEqual([]);
    const g1 = await verifyStore.getGateCheckpoint(paused1.openGateId!);
    const g2 = await verifyStore.getGateCheckpoint(paused2.openGateId!);
    expect(g1?.status).toBe("answered");
    expect(g1?.answer).toBe("more work needed");
    expect(g2?.status).toBe("answered");
    expect(g2?.answer).toBe("merged");
  });

  it("executes disconnected nightly_qa entryStage, nested entryStage, entryWorker, and automation overrides", async () => {
    const stateDir = await makeTempDir("open-factory-entry-");
    const store = createRunStore(stateDir);

    const runtime = createTestRuntime((input) => ({
      sessionId: input.sessionId,
      success: true,
      outputText: `Ran ${input.stageName ?? input.worker.name}`,
      durationMs: 5,
    }));

    const engine = createBlueprintEngine({
      store,
      runners: runtime.runners,
      harnesses: runtime.harnesses,
      hooks: runtime.hooks,
    });

    const factory = makeFactory({
      blueprint: makeWarpCoreBlueprint(),
      automations: {
        nightly: {
          name: "nightly",
          enabled: true,
          target: { kind: "worker", worker: "task-worker" },
          triggers: [],
          prompt: "Automation prompt",
          model: "override-model",
          requiredRepos: [{ owner: "acme", name: "docs", codeForge: "github" }],
        },
      },
    });

    const qaItem = await engine.startWorkItem({
      factory,
      prompt: "Nightly check",
      entryStage: "nightly_qa",
    });
    expect(qaItem.status).toBe("completed");
    expect(qaItem.entryType).toBe("stage");
    expect(qaItem.entryTarget).toBe("nightly_qa");
    expect(runtime.turns.map((t) => t.stageName)).toEqual(["nightly_qa"]);

    const autoItem = await engine.startWorkItem({
      factory,
      prompt: "Trigger payload",
      automationName: "nightly",
    });
    expect(autoItem.status).toBe("completed");
    expect(autoItem.entryType).toBe("automation");
    const autoLease = runtime.leases[runtime.leases.length - 1];
    expect(autoLease?.requiredRepos.map((r) => r.name).sort()).toEqual([
      "docs",
      "turbo",
    ]);
    const autoTurn = runtime.turns[runtime.turns.length - 1];
    expect(autoTurn?.prompt).toContain("Automation prompt");
    expect(autoTurn?.prompt).toContain("Trigger payload");
    const autoRuns = await store.listWorkerRuns(autoItem.id);
    expect(autoRuns[0]?.model).toBe("override-model");

    const workerItem = await engine.startWorkItem({
      factory,
      prompt: "Ad-hoc task",
      entryWorker: "researcher",
    });
    expect(workerItem.status).toBe("completed");
    expect(workerItem.entryType).toBe("worker");
    expect(workerItem.activeWorker).toBe("researcher");
  });

  it("enforces maxStageVisits loop protection, fails closed on illegal transitions, and cancels open gates", async () => {
    const stateDir = await makeTempDir("open-factory-safety-");
    const store = createRunStore(stateDir);

    const loopBlueprint: CompiledBlueprintScope = {
      worker: "foreman",
      start: [{ stage: "a", unconditional: true }],
      stageOrder: ["a", "b"],
      stages: {
        a: {
          kind: "leaf",
          name: "a",
          worker: "foreman",
          prompt: "Step A",
          gates: [],
          to: [{ stage: "b", unconditional: true }],
        },
        b: {
          kind: "leaf",
          name: "b",
          worker: "foreman",
          prompt: "Step B",
          gates: [],
          to: [
            { stage: "a", when: "retry", unconditional: false },
            { stage: "end", when: "done", unconditional: false },
          ],
        },
      },
    };

    const loopRuntime = createTestRuntime((input) => ({
      sessionId: input.sessionId,
      success: true,
      outputText: "loop",
      transition:
        input.stageName === "b" ? { toStage: "a" } : undefined,
      durationMs: 1,
    }));

    const loopEngine = createBlueprintEngine({
      store,
      runners: loopRuntime.runners,
      harnesses: loopRuntime.harnesses,
      hooks: loopRuntime.hooks,
    });

    const loopFailed = await loopEngine.startWorkItem({
      factory: makeFactory({ blueprint: loopBlueprint }),
      prompt: "Infinite loop",
    });

    expect(loopFailed.status).toBe("failed");
    expect(loopFailed.error).toContain("maxStageVisits (25)");
    expect(loopRuntime.turns).toHaveLength(25);
    expect(loopRuntime.leases[0]?.disposed).toBe(true);

    const illegalRuntime = createTestRuntime((input) => ({
      sessionId: input.sessionId,
      success: true,
      outputText: "bad jump",
      transition:
        input.stageName === "b" ? { toStage: "nonexistent" } : undefined,
      durationMs: 1,
    }));
    const illegalEngine = createBlueprintEngine({
      store,
      runners: illegalRuntime.runners,
      harnesses: illegalRuntime.harnesses,
      hooks: illegalRuntime.hooks,
    });
    const illegalResult = await illegalEngine.startWorkItem({
      factory: makeFactory({ blueprint: loopBlueprint }),
      prompt: "Illegal target",
    });
    expect(illegalResult.status).toBe("failed");
    expect(illegalResult.error).toContain("Illegal transition target");

    const gateRuntime = createTestRuntime((input) => {
      if (input.stageName === "review") {
        return {
          sessionId: input.sessionId,
          success: true,
          outputText: "Ready",
          transition: { toStage: "end" },
          durationMs: 1,
        };
      }
      return {
        sessionId: input.sessionId,
        success: true,
        outputText: "ok",
        durationMs: 1,
      };
    });
    const gateEngine = createBlueprintEngine({
      store,
      runners: gateRuntime.runners,
      harnesses: gateRuntime.harnesses,
      hooks: gateRuntime.hooks,
    });
    const gated = await gateEngine.startWorkItem({
      factory: makeFactory({
        blueprint: makeWarpCoreBlueprint({ withHandoffGate: true }),
      }),
      prompt: "Cancel me",
    });
    expect(gated.status).toBe("waiting_human");

    const cancelled = await gateEngine.cancelWorkItem(
      gated.id,
      "User aborted",
    );
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.openGateId).toBeUndefined();
    expect(await store.listOpenGates(gated.id)).toEqual([]);
    const cancelledGate = await store.getGateCheckpoint(gated.openGateId!);
    expect(cancelledGate?.status).toBe("cancelled");
  });

  it("handles conditional start selection, explicit gateOpen, nested entryStage, and hook_denial metrics", async () => {
    const stateDir = await makeTempDir("open-factory-extra-");
    const store = createRunStore(stateDir);

    const conditionalBlueprint: CompiledBlueprintScope = {
      worker: "foreman",
      start: [
        { stage: "fast", when: "trivial task", unconditional: false },
        { stage: "deep", when: "complex task", unconditional: false },
      ],
      stageOrder: ["fast", "deep"],
      stages: {
        fast: {
          kind: "leaf",
          name: "fast",
          worker: "task-worker",
          prompt: "Fast path",
          gates: [
            {
              name: "confirm",
              when: "risky change",
              prompt: "Confirm risky change",
              outputs: "approved",
            },
          ],
          to: [{ stage: "end", unconditional: true }],
        },
        deep: {
          kind: "leaf",
          name: "deep",
          worker: "task-worker",
          prompt: "Deep path",
          gates: [],
          to: [{ stage: "end", unconditional: true }],
        },
      },
    };

    const runtime = createTestRuntime(async (input, turnIndex) => {
      if (turnIndex === 1) {
        await input.hooks.evaluate({
          event: "PreToolUse",
          toolName: "shell",
          cwd: input.lease.workDir,
          sessionId: input.sessionId,
          workItemId: input.workItemId,
        });
        return {
          sessionId: input.sessionId,
          success: true,
          outputText: "Select fast",
          transition: { toStage: "fast" },
          durationMs: 2,
        };
      }
      if (turnIndex === 2) {
        return {
          sessionId: input.sessionId,
          success: true,
          outputText: "Need confirmation",
          gateOpen: {
            gateName: "confirm",
            prompt: "Confirm?",
            outputs: "approved",
          },
          durationMs: 2,
        };
      }
      return {
        sessionId: input.sessionId,
        success: true,
        outputText: "Done",
        durationMs: 2,
      };
    });

    const hooksWithDenial: HookEngine = {
      async prepare(params) {
        const inner = await runtime.hooks.prepare(params);
        const denials: HookVerdict[] = [];
        return {
          ...inner,
          async evaluate() {
            const verdict: HookVerdict = {
              decision: "deny",
              reason: "policy block",
              strict: true,
              durationMs: 1,
            };
            denials.push(verdict);
            return verdict;
          },
          getReport() {
            return {
              sessionId: params.sessionId,
              workItemId: params.workItemId,
              loadedSources: params.worker.hooks,
              totalInvocations: denials.length,
              denials,
              failures: [],
            };
          },
        };
      },
    };

    const engine = createBlueprintEngine({
      store,
      runners: runtime.runners,
      harnesses: runtime.harnesses,
      hooks: hooksWithDenial,
    });

    const factory = makeFactory({ blueprint: conditionalBlueprint });
    const paused = await engine.startWorkItem({
      factory,
      prompt: "Conditional start",
    });

    expect(paused.status).toBe("waiting_human");
    expect(paused.currentStage).toBe("fast");
    expect(runtime.turns[0]?.workerName).toBe("foreman");
    expect(runtime.turns[1]?.workerName).toBe("task-worker");

    const completed = await engine.resumeGate({
      factory,
      workItemId: paused.id,
      gateId: paused.openGateId!,
      answer: "approved",
    });
    expect(completed.status).toBe("completed");

    const metrics = await store.getMetricsSummary();
    expect(metrics.hookDenials).toBeGreaterThanOrEqual(1);

    const nestedRuntime = createTestRuntime((input) => ({
      sessionId: input.sessionId,
      success: true,
      outputText: "ok",
      transition: input.stageName === "review" ? { toStage: "end" } : undefined,
      durationMs: 1,
    }));
    const nestedEngine = createBlueprintEngine({
      store,
      runners: nestedRuntime.runners,
      harnesses: nestedRuntime.harnesses,
      hooks: nestedRuntime.hooks,
    });
    const nestedResult = await nestedEngine.startWorkItem({
      factory: makeFactory({ blueprint: makeWarpCoreBlueprint() }),
      prompt: "Start inside nested implement",
      entryStage: "implement",
    });
    expect(nestedResult.status).toBe("completed");
    expect(nestedRuntime.turns.map((t) => t.stageName)).toEqual([
      "implement",
      "review",
    ]);
  });

  it("supports live sendFollowup steering on paused and completed work items with warm session resume", async () => {
    const stateDir = await makeTempDir("open-factory-followup-");
    const store = createRunStore(stateDir);
    const runtime = createTestRuntime((input) => {
      if (input.prompt.includes("Human Follow-up")) {
        const shouldTransition = input.prompt.includes("Transition back to work");
        return {
          sessionId: input.sessionId,
          success: true,
          outputText: "Applied follow-up fix and updated PR",
          transition: shouldTransition
            ? {
                toStage: "work",
                summary: "Updated PR after follow-up",
                outputs: {
                  artifacts: [
                    {
                      id: "pr-followup-1",
                      kind: "PULL_REQUEST",
                      title: "PR #88",
                      uri: "https://github.com/acme/turbo/pull/88",
                      metadata: { number: 88, state: "open" },
                    },
                  ],
                },
              }
            : undefined,
          durationMs: 2,
        };
      }
      if (input.prompt.includes("Human Answer: merged")) {
        return {
          sessionId: input.sessionId,
          success: true,
          outputText: "Gate approved, completing work item",
          transition: { toStage: "end" },
          durationMs: 2,
        };
      }
      if (input.stageName === "review") {
        return {
          sessionId: input.sessionId,
          success: true,
          outputText: "review passed",
          transition: { toStage: "end" },
          durationMs: 2,
        };
      }
      return {
        sessionId: input.sessionId,
        success: true,
        outputText: `ok:${input.stageName ?? "root"}`,
        durationMs: 2,
      };
    });

    const engine = createBlueprintEngine({
      store,
      runners: runtime.runners,
      harnesses: runtime.harnesses,
      hooks: runtime.hooks,
    });
    const factory = makeFactory({
      blueprint: makeWarpCoreBlueprint({ withHandoffGate: true }),
    });

    const paused = await engine.startWorkItem({
      factory,
      prompt: "Implement feature with PR handoff gate",
    });
    expect(paused.status).toBe("waiting_human");
    expect(paused.openGateId).toBeDefined();

    const firstTurnCount = runtime.turns.length;
    const afterPausedFollowup = await engine.sendFollowup({
      factory,
      workItemId: paused.id,
      prompt: "Also add edge case test and update PR #88",
      author: "operator",
    });
    expect(afterPausedFollowup.status).toBe("waiting_human");
    expect(afterPausedFollowup.openGateId).toBe(paused.openGateId);

    const followupTurn = runtime.turns[firstTurnCount];
    expect(followupTurn?.resumeSession).toBe(true);
    expect(followupTurn?.sessionId).toBe(paused.activeSessionId);
    expect(followupTurn?.prompt).toContain("Human Follow-up (from operator):");

    const eventsAfterPaused = await store.listEvents(paused.id);
    expect(
      eventsAfterPaused.some(
        (e) =>
          e.type === "followup_received" &&
          e.payload["author"] === "operator",
      ),
    ).toBe(true);

    const afterTransitionFollowup = await engine.sendFollowup({
      factory,
      workItemId: paused.id,
      prompt: "Transition back to work and publish PR #88 artifact",
      author: "operator",
    });
    expect(afterTransitionFollowup.status).toBe("waiting_human");
    expect(afterTransitionFollowup.openGateId).toBeDefined();
    expect(afterTransitionFollowup.openGateId).not.toBe(paused.openGateId);
    expect(afterTransitionFollowup.artifacts).toHaveLength(1);
    expect(afterTransitionFollowup.artifacts[0]?.kind).toBe("PULL_REQUEST");

    const completed = await engine.resumeGate({
      factory,
      workItemId: paused.id,
      gateId: afterTransitionFollowup.openGateId!,
      answer: "merged",
      answeredBy: "operator",
    });
    expect(completed.status).toBe("completed");

    const singleWorkerItem = await engine.startWorkItem({
      factory,
      entryWorker: "task-worker",
      prompt: "Initial single-worker task",
    });
    expect(singleWorkerItem.status).toBe("completed");

    const beforeSingleFollowup = runtime.turns.length;
    const afterCompletedFollowup = await engine.sendFollowup({
      factory,
      workItemId: singleWorkerItem.id,
      prompt: "Add final polish",
      author: "reviewer",
    });
    expect(afterCompletedFollowup.status).toBe("completed");
    expect(runtime.turns[beforeSingleFollowup]?.resumeSession).toBe(true);
    expect(runtime.turns[beforeSingleFollowup]?.sessionId).toBe(
      singleWorkerItem.activeSessionId,
    );
  });
});
