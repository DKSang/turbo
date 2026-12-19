import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileRunStore, createRunStore } from "../../src/store/index.js";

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
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe("FileRunStore enhancements", () => {
  it("persists run transcripts and diffs atomically and links WorkerRunRecord paths", async () => {
    const stateDir = await makeTempDir("of-store-trace-");
    const store = new FileRunStore(stateDir);

    await store.createWorkItem({
      id: "wi-trace-1",
      factoryName: "turbo-test",
      title: "Trace persistence test",
      prompt: "Run worker and save traces",
      status: "running",
      entryType: "foreman",
      entryTarget: "foreman",
      context: {},
      artifacts: [],
    });

    await store.recordWorkerRun({
      runId: "run-trace-1",
      workItemId: "wi-trace-1",
      stageName: "implement",
      workerName: "task-worker",
      driver: "claude-code",
      model: "claude-sonnet-4-5",
      sessionId: "sess-1",
      status: "running",
      startedAt: "2026-03-01T10:00:00.000Z",
    });

    const transcriptContent = [
      JSON.stringify({ type: "system", subtype: "init" }),
      JSON.stringify({ type: "result", subtype: "success", result: "Done" }),
    ].join("\n") + "\n";

    const diffContent = [
      "diff --git a/src/app.ts b/src/app.ts",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -1 +1 @@",
      "-export const v = 1;",
      "+export const v = 2;",
      "",
    ].join("\n");

    const transcriptPath = await store.saveRunTranscript(
      "wi-trace-1",
      "run-trace-1",
      transcriptContent,
    );
    const diffPath = await store.saveRunDiff(
      "wi-trace-1",
      "run-trace-1",
      diffContent,
    );

    expect(transcriptPath).toBe(
      join(stateDir, "work-items", "wi-trace-1", "runs", "run-trace-1.transcript.jsonl"),
    );
    expect(diffPath).toBe(
      join(stateDir, "work-items", "wi-trace-1", "runs", "run-trace-1.diff"),
    );
    expect(existsSync(transcriptPath)).toBe(true);
    expect(existsSync(diffPath)).toBe(true);
    expect(await readFile(transcriptPath, "utf8")).toBe(transcriptContent);
    expect(await readFile(diffPath, "utf8")).toBe(diffContent);

    expect(await store.getRunTranscript("wi-trace-1", "run-trace-1")).toBe(
      transcriptContent,
    );
    expect(await store.getRunDiff("wi-trace-1", "run-trace-1")).toBe(diffContent);
    expect(await store.getRunTranscript("wi-trace-1", "missing-run")).toBeUndefined();
    expect(await store.getRunDiff("wi-trace-1", "missing-run")).toBeUndefined();

    const runs = await store.listWorkerRuns("wi-trace-1");
    expect(runs).toHaveLength(1);
    expect(runs[0]?.transcriptPath).toBe(transcriptPath);
    expect(runs[0]?.diffPath).toBe(diffPath);

    const orphanPath = await store.saveRunTranscript(
      "wi-trace-1",
      "run-without-record",
      "{\"ok\":true}\n",
    );
    expect(existsSync(orphanPath)).toBe(true);
    expect(await store.getRunTranscript("wi-trace-1", "run-without-record")).toBe(
      "{\"ok\":true}\n",
    );

    await expect(
      store.saveRunTranscript("../escape", "run-1", "bad"),
    ).rejects.toThrow("Invalid workItemId");
    await expect(
      store.getRunDiff("wi-trace-1", "bad/run"),
    ).rejects.toThrow("Invalid runId");
  });

  it("computes multi-PR counts, mergeRate, scorerPassRate, and byWorker in getMetricsSummary", async () => {
    const stateDir = await makeTempDir("of-store-metrics-");
    const store = createRunStore(stateDir);

    await store.createWorkItem({
      id: "wi-multi-pr",
      factoryName: "turbo-test",
      title: "Multi-PR work item",
      prompt: "Open 3 PRs and merge 2",
      status: "completed",
      entryType: "foreman",
      entryTarget: "foreman",
      context: {},
      artifacts: [
        {
          id: "pr-1",
          kind: "PULL_REQUEST",
          title: "PR #1",
          metadata: { state: "merged" },
          createdAt: "2026-04-01T10:00:00.000Z",
        },
        {
          id: "pr-2",
          kind: "PULL_REQUEST",
          title: "PR #2",
          metadata: { merged: true },
          createdAt: "2026-04-01T11:00:00.000Z",
        },
        {
          id: "pr-3",
          kind: "PULL_REQUEST",
          title: "PR #3",
          metadata: { state: "open", merged: false },
          createdAt: "2026-04-01T12:00:00.000Z",
        },
      ],
      completedAt: "2026-04-01T13:00:00.000Z",
    });

    await store.saveGateCheckpoint({
      id: "gate-multi",
      workItemId: "wi-multi-pr",
      stageName: "work",
      gateName: "handoff",
      prompt: "Merge?",
      expectedOutputs: "merged",
      status: "answered",
      openedAt: "2026-04-01T12:00:00.000Z",
      answeredAt: "2026-04-01T13:00:00.000Z",
      answer: "merged",
    });

    await store.recordWorkerRun({
      runId: "run-f1",
      workItemId: "wi-multi-pr",
      workerName: "foreman",
      driver: "claude-code",
      model: "claude-sonnet-4-5",
      sessionId: "sess-f1",
      status: "completed",
      startedAt: "2026-04-01T09:00:00.000Z",
      finishedAt: "2026-04-01T09:01:00.000Z",
      usage: { inputTokens: 1000, outputTokens: 200, totalCostUsd: 2.0 },
    });

    await store.recordWorkerRun({
      runId: "run-w1",
      workItemId: "wi-multi-pr",
      workerName: "task-worker",
      driver: "agy",
      model: "gemini-2.5-pro",
      sessionId: "sess-w1",
      status: "completed",
      startedAt: "2026-04-01T09:01:00.000Z",
      finishedAt: "2026-04-01T09:05:00.000Z",
      usage: { inputTokens: 4000, outputTokens: 800, totalCostUsd: 8.0 },
    });

    await store.createWorkItem({
      id: "wi-handoff-fallback",
      factoryName: "turbo-test",
      title: "S7 fallback handoff item",
      prompt: "Merge without PR artifact",
      status: "completed",
      entryType: "foreman",
      entryTarget: "foreman",
      context: {},
      artifacts: [],
      completedAt: "2026-04-02T10:00:00.000Z",
    });

    await store.saveGateCheckpoint({
      id: "gate-fallback",
      workItemId: "wi-handoff-fallback",
      stageName: "work",
      gateName: "handoff",
      prompt: "Merge?",
      expectedOutputs: "merged",
      status: "answered",
      openedAt: "2026-04-02T09:30:00.000Z",
      answeredAt: "2026-04-02T10:00:00.000Z",
      answer: "merged",
    });

    await store.recordWorkerRun({
      runId: "run-w2",
      workItemId: "wi-handoff-fallback",
      workerName: "task-worker",
      driver: "agy",
      model: "gemini-2.5-pro",
      sessionId: "sess-w2",
      status: "completed",
      startedAt: "2026-04-02T09:00:00.000Z",
      finishedAt: "2026-04-02T09:02:00.000Z",
      usage: { inputTokens: 2000, outputTokens: 500, totalCostUsd: 5.0 },
    });

    await store.createWorkItem({
      id: "wi-waiting-pr",
      factoryName: "turbo-test",
      title: "Open PR still waiting",
      prompt: "Wait on review",
      status: "waiting_human",
      entryType: "foreman",
      entryTarget: "foreman",
      context: {},
      artifacts: [
        {
          id: "pr-4",
          kind: "PULL_REQUEST",
          title: "PR #4",
          metadata: { state: "open" },
          createdAt: "2026-04-02T11:00:00.000Z",
        },
      ],
    });

    await store.recordScore({
      id: "sc-1",
      scorerSlug: "quality",
      scorerName: "Quality",
      workItemId: "wi-multi-pr",
      label: "pass",
      score: 1,
      passed: true,
      rationale: "Good",
      durationMs: 100,
      createdAt: "2026-04-01T13:05:00.000Z",
    });
    await store.recordScore({
      id: "sc-2",
      scorerSlug: "quality",
      scorerName: "Quality",
      workItemId: "wi-multi-pr",
      label: "pass",
      score: 0.9,
      passed: true,
      rationale: "Good",
      durationMs: 100,
      createdAt: "2026-04-01T13:06:00.000Z",
    });
    await store.recordScore({
      id: "sc-3",
      scorerSlug: "quality",
      scorerName: "Quality",
      workItemId: "wi-handoff-fallback",
      label: "fail",
      score: 0.3,
      passed: false,
      rationale: "Missed test",
      durationMs: 100,
      createdAt: "2026-04-02T10:05:00.000Z",
    });

    const summary = await store.getMetricsSummary();
    expect(summary.totalPullRequestsOpened).toBe(4);
    expect(summary.mergedPullRequests).toBe(3);
    expect(summary.mergeRate).toBeCloseTo(3 / 4, 6);
    expect(summary.scorerPassRate).toBeCloseTo(2 / 3, 6);
    expect(summary.totalCostUsd).toBeCloseTo(15.0, 6);
    expect(summary.costPerMergedPrUsd).toBeCloseTo(5.0, 6);
    expect(summary.byWorker).toEqual({
      foreman: {
        runs: 1,
        costUsd: 2.0,
        inputTokens: 1000,
        outputTokens: 200,
      },
      "task-worker": {
        runs: 2,
        costUsd: 13.0,
        inputTokens: 6000,
        outputTokens: 1300,
      },
    });
  });

  it("buckets ROI metrics by UTC day and ISO Monday week chronologically", async () => {
    const stateDir = await makeTempDir("of-store-timeseries-");
    const store = new FileRunStore(stateDir);

    await store.createWorkItem({
      id: "wi-ts-1",
      factoryName: "turbo-test",
      title: "Wednesday item",
      prompt: "Ship 2 PRs",
      status: "completed",
      entryType: "foreman",
      entryTarget: "foreman",
      context: {},
      artifacts: [
        {
          id: "pr-ts-1",
          kind: "PULL_REQUEST",
          title: "PR 1",
          metadata: { state: "merged" },
          createdAt: "2026-01-07T12:00:00.000Z",
        },
        {
          id: "pr-ts-2",
          kind: "PULL_REQUEST",
          title: "PR 2",
          metadata: { merged: true },
          createdAt: "2026-01-07T13:00:00.000Z",
        },
      ],
      completedAt: "2026-01-07T14:00:00.000Z",
    });
    await store.recordWorkerRun({
      runId: "run-ts-1",
      workItemId: "wi-ts-1",
      workerName: "task-worker",
      driver: "claude-code",
      model: "claude-sonnet-4-5",
      sessionId: "s-ts-1",
      status: "completed",
      startedAt: "2026-01-07T11:00:00.000Z",
      finishedAt: "2026-01-07T14:00:00.000Z",
      usage: { inputTokens: 100, outputTokens: 50, totalCostUsd: 12 },
    });

    await store.createWorkItem({
      id: "wi-ts-2",
      factoryName: "turbo-test",
      title: "Sunday item same ISO week",
      prompt: "No merge",
      status: "completed",
      entryType: "foreman",
      entryTarget: "foreman",
      context: {},
      artifacts: [],
      completedAt: "2026-01-11T23:59:00.000Z",
    });
    await store.recordWorkerRun({
      runId: "run-ts-2",
      workItemId: "wi-ts-2",
      workerName: "task-worker",
      driver: "claude-code",
      model: "claude-sonnet-4-5",
      sessionId: "s-ts-2",
      status: "completed",
      startedAt: "2026-01-11T20:00:00.000Z",
      finishedAt: "2026-01-11T23:59:00.000Z",
      usage: { inputTokens: 100, outputTokens: 50, totalCostUsd: 8 },
    });

    await store.createWorkItem({
      id: "wi-ts-3",
      factoryName: "turbo-test",
      title: "Next week Monday item",
      prompt: "Ship 1 PR",
      status: "completed",
      entryType: "foreman",
      entryTarget: "foreman",
      context: {},
      artifacts: [
        {
          id: "pr-ts-3",
          kind: "PULL_REQUEST",
          title: "PR 3",
          metadata: { state: "merged" },
          createdAt: "2026-01-12T08:00:00.000Z",
        },
      ],
      completedAt: "2026-01-12T09:00:00.000Z",
    });
    await store.recordWorkerRun({
      runId: "run-ts-3",
      workItemId: "wi-ts-3",
      workerName: "task-worker",
      driver: "claude-code",
      model: "claude-sonnet-4-5",
      sessionId: "s-ts-3",
      status: "completed",
      startedAt: "2026-01-12T07:00:00.000Z",
      finishedAt: "2026-01-12T09:00:00.000Z",
      usage: { inputTokens: 100, outputTokens: 50, totalCostUsd: 5 },
    });

    const daily = await store.getMetricsTimeseries({ bucket: "day" });
    expect(daily).toEqual([
      {
        bucketStart: "2026-01-07",
        workItems: 1,
        completedWorkItems: 1,
        mergedPrs: 2,
        costUsd: 12,
        costPerMergedPrUsd: 6,
      },
      {
        bucketStart: "2026-01-11",
        workItems: 1,
        completedWorkItems: 1,
        mergedPrs: 0,
        costUsd: 8,
        costPerMergedPrUsd: null,
      },
      {
        bucketStart: "2026-01-12",
        workItems: 1,
        completedWorkItems: 1,
        mergedPrs: 1,
        costUsd: 5,
        costPerMergedPrUsd: 5,
      },
    ]);

    const limitedDaily = await store.getMetricsTimeseries({
      bucket: "day",
      limit: 2,
    });
    expect(limitedDaily.map((p) => p.bucketStart)).toEqual([
      "2026-01-11",
      "2026-01-12",
    ]);

    const weekly = await store.getMetricsTimeseries({ bucket: "week" });
    expect(weekly).toEqual([
      {
        bucketStart: "2026-01-05",
        workItems: 2,
        completedWorkItems: 2,
        mergedPrs: 2,
        costUsd: 20,
        costPerMergedPrUsd: 10,
      },
      {
        bucketStart: "2026-01-12",
        workItems: 1,
        completedWorkItems: 1,
        mergedPrs: 1,
        costUsd: 5,
        costPerMergedPrUsd: 5,
      },
    ]);

    expect(
      await store.getMetricsTimeseries({ bucket: "day", limit: 0 }),
    ).toEqual([]);
  });

  it("recovers interrupted running work items and child runs on restart", async () => {
    const stateDir = await makeTempDir("of-store-recover-");
    const store = new FileRunStore(stateDir);

    await store.createWorkItem({
      id: "wi-crashed",
      factoryName: "turbo-test",
      title: "In-flight before crash",
      prompt: "Run task",
      status: "running",
      entryType: "foreman",
      entryTarget: "foreman",
      currentStage: "implement",
      activeWorker: "task-worker",
      context: {},
      artifacts: [],
    });

    await store.recordWorkerRun({
      runId: "run-done-before-crash",
      workItemId: "wi-crashed",
      stageName: "triage",
      workerName: "foreman",
      driver: "claude-code",
      model: "claude-sonnet-4-5",
      sessionId: "sess-1",
      status: "completed",
      startedAt: "2026-05-01T10:00:00.000Z",
      finishedAt: "2026-05-01T10:01:00.000Z",
    });

    await store.recordWorkerRun({
      runId: "run-active-at-crash",
      workItemId: "wi-crashed",
      stageName: "implement",
      workerName: "task-worker",
      driver: "claude-code",
      model: "claude-sonnet-4-5",
      sessionId: "sess-2",
      status: "running",
      startedAt: "2026-05-01T10:01:00.000Z",
    });

    await store.createWorkItem({
      id: "wi-waiting",
      factoryName: "turbo-test",
      title: "Waiting on human",
      prompt: "Pause",
      status: "waiting_human",
      entryType: "foreman",
      entryTarget: "foreman",
      context: {},
      artifacts: [],
    });

    const recovered = await store.recoverInterruptedRuns();
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.id).toBe("wi-crashed");
    expect(recovered[0]?.status).toBe("failed");
    expect(recovered[0]?.error).toBe("Interrupted by server restart");

    const runs = await store.listWorkerRuns("wi-crashed");
    const doneRun = runs.find((r) => r.runId === "run-done-before-crash");
    const crashedRun = runs.find((r) => r.runId === "run-active-at-crash");
    expect(doneRun?.status).toBe("completed");
    expect(crashedRun?.status).toBe("failed");
    expect(crashedRun?.error).toBe("Interrupted by server restart");
    expect(crashedRun?.finishedAt).toBeDefined();

    const events = await store.listEvents("wi-crashed");
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe("work_item_interrupted");
    expect(events[0]?.payload).toEqual({
      reason: "Interrupted by server restart",
      recoveredRunIds: ["run-active-at-crash"],
    });

    const waitingItem = await store.getWorkItem("wi-waiting");
    expect(waitingItem?.status).toBe("waiting_human");

    const secondPass = await store.recoverInterruptedRuns("Custom reason");
    expect(secondPass).toEqual([]);
  });
});
