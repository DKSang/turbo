import { randomUUID } from "node:crypto";
import {
  appendFile,
  mkdir,
  readdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type {
  FactoryMetricsSummary,
  GateCheckpoint,
  MetricsTimeseriesPoint,
  RunArtifact,
  RunEvent,
  RunStore,
  ScoreRecord,
  WorkItemRecord,
  WorkItemStatus,
  WorkerMetricBreakdown,
  WorkerRunRecord,
} from "../contracts/index.js";

const WORK_ITEM_STATUSES: readonly WorkItemStatus[] = [
  "queued",
  "running",
  "waiting_human",
  "completed",
  "failed",
  "cancelled",
];

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function assertSafeSegment(value: string, label: string): void {
  if (
    value.length === 0 ||
    value === "." ||
    value === ".." ||
    value.includes("/") ||
    value.includes("\\") ||
    value.includes("\0")
  ) {
    throw new Error(`Invalid ${label}: "${value}"`);
  }
}

async function writeTextAtomic(
  filePath: string,
  content: string,
  tmpExt: string,
): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = join(dir, `.tmp-${process.pid}-${randomUUID()}${tmpExt}`);
  try {
    await writeFile(tmpPath, content, "utf8");
    await rename(tmpPath, filePath);
  } catch (error) {
    try {
      await unlink(tmpPath);
    } catch {
    }
    throw error;
  }
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  await writeTextAtomic(filePath, `${JSON.stringify(data, null, 2)}\n`, ".json");
}

async function readTextFile(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if (isEnoent(error)) {
      return undefined;
    }
    throw error;
  }
}

function countMergedPrsForWorkItem(
  item: WorkItemRecord,
  gates: readonly GateCheckpoint[],
): number {
  if (item.status !== "completed") {
    return 0;
  }
  const explicitMerged = item.artifacts.filter(
    (artifact) =>
      artifact.kind === "PULL_REQUEST" &&
      (artifact.metadata?.["state"] === "merged" ||
        artifact.metadata?.["merged"] === true),
  ).length;
  if (explicitMerged > 0) {
    return explicitMerged;
  }
  const hasMergedHandoffGate = gates.some(
    (gate) =>
      gate.status === "answered" &&
      gate.gateName === "handoff" &&
      gate.answer?.trim().toLowerCase() === "merged",
  );
  return hasMergedHandoffGate ? 1 : 0;
}

function toUtcBucketStart(
  isoTimestamp: string,
  bucket: "day" | "week",
): string | undefined {
  const ms = Date.parse(isoTimestamp);
  if (!Number.isFinite(ms)) {
    return undefined;
  }
  const date = new Date(ms);
  if (bucket === "day") {
    return date.toISOString().slice(0, 10);
  }
  const dayOfWeek = date.getUTCDay();
  const diffToMonday = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
  const monday = new Date(
    Date.UTC(
      date.getUTCFullYear(),
      date.getUTCMonth(),
      date.getUTCDate() + diffToMonday,
    ),
  );
  return monday.toISOString().slice(0, 10);
}

async function readJsonFile<T>(filePath: string): Promise<T | undefined> {
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch (error) {
    if (isEnoent(error)) {
      return undefined;
    }
    throw error;
  }
}

async function listJsonFilesInDir<T>(dirPath: string): Promise<T[]> {
  let entries: string[];
  try {
    entries = await readdir(dirPath);
  } catch (error) {
    if (isEnoent(error)) {
      return [];
    }
    throw error;
  }
  const results: T[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json") || entry.startsWith(".tmp-")) {
      continue;
    }
    const parsed = await readJsonFile<T>(join(dirPath, entry));
    if (parsed !== undefined) {
      results.push(parsed);
    }
  }
  return results;
}

/**
 * Append-only and directory-per-work-item file-backed implementation of RunStore.
 */
export class FileRunStore implements RunStore {
  private readonly stateDir: string;
  private readonly locks = new Map<string, Promise<void>>();
  private readonly runToWorkItem = new Map<string, string>();
  private readonly gateToWorkItem = new Map<string, string>();

  constructor(stateDir: string) {
    if (stateDir.trim().length === 0) {
      throw new Error("stateDir must be a non-empty path");
    }
    this.stateDir = resolve(stateDir);
  }

  private withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.locks.set(key, settled);
    void settled.then(() => {
      if (this.locks.get(key) === settled) {
        this.locks.delete(key);
      }
    });
    return run;
  }

  private workItemsRoot(): string {
    return join(this.stateDir, "work-items");
  }

  private workItemDir(workItemId: string): string {
    assertSafeSegment(workItemId, "workItemId");
    return join(this.workItemsRoot(), workItemId);
  }

  private workItemFile(workItemId: string): string {
    return join(this.workItemDir(workItemId), "work-item.json");
  }

  private eventsFile(workItemId: string): string {
    return join(this.workItemDir(workItemId), "events.jsonl");
  }

  private runsDir(workItemId: string): string {
    return join(this.workItemDir(workItemId), "runs");
  }

  private runFile(workItemId: string, runId: string): string {
    assertSafeSegment(runId, "runId");
    return join(this.runsDir(workItemId), `${runId}.json`);
  }

  private transcriptFile(workItemId: string, runId: string): string {
    assertSafeSegment(runId, "runId");
    return join(this.runsDir(workItemId), `${runId}.transcript.jsonl`);
  }

  private diffFile(workItemId: string, runId: string): string {
    assertSafeSegment(runId, "runId");
    return join(this.runsDir(workItemId), `${runId}.diff`);
  }

  private gatesDir(workItemId: string): string {
    return join(this.workItemDir(workItemId), "gates");
  }

  private gateFile(workItemId: string, gateId: string): string {
    assertSafeSegment(gateId, "gateId");
    return join(this.gatesDir(workItemId), `${gateId}.json`);
  }

  private scoresDir(): string {
    return join(this.stateDir, "scores");
  }

  private scoreFile(scoreId: string): string {
    assertSafeSegment(scoreId, "scoreId");
    return join(this.scoresDir(), `${scoreId}.json`);
  }

  private async listWorkItemIds(): Promise<string[]> {
    let entries;
    try {
      entries = await readdir(this.workItemsRoot(), { withFileTypes: true });
    } catch (error) {
      if (isEnoent(error)) {
        return [];
      }
      throw error;
    }
    const ids: string[] = [];
    for (const entry of entries) {
      if (entry.isDirectory()) {
        ids.push(entry.name);
      }
    }
    return ids;
  }

  async createWorkItem(
    input: Omit<WorkItemRecord, "createdAt" | "updatedAt">,
  ): Promise<WorkItemRecord> {
    assertSafeSegment(input.id, "workItemId");
    return this.withLock(`work-item:${input.id}`, async () => {
      const filePath = this.workItemFile(input.id);
      const existing = await readJsonFile<WorkItemRecord>(filePath);
      if (existing !== undefined) {
        throw new Error(`Work item "${input.id}" already exists`);
      }
      const now = new Date().toISOString();
      const record: WorkItemRecord = {
        ...input,
        createdAt: now,
        updatedAt: now,
      };
      await writeJsonAtomic(filePath, record);
      return record;
    });
  }

  async getWorkItem(id: string): Promise<WorkItemRecord | undefined> {
    assertSafeSegment(id, "workItemId");
    return readJsonFile<WorkItemRecord>(this.workItemFile(id));
  }

  async listWorkItems(filter?: {
    readonly status?: WorkItemStatus;
    readonly limit?: number;
  }): Promise<readonly WorkItemRecord[]> {
    const ids = await this.listWorkItemIds();
    const items: WorkItemRecord[] = [];
    for (const id of ids) {
      const record = await readJsonFile<WorkItemRecord>(this.workItemFile(id));
      if (record === undefined) {
        continue;
      }
      if (filter?.status !== undefined && record.status !== filter.status) {
        continue;
      }
      items.push(record);
    }
    items.sort((a, b) => {
      const byCreated = b.createdAt.localeCompare(a.createdAt);
      return byCreated !== 0 ? byCreated : a.id.localeCompare(b.id);
    });
    if (filter?.limit !== undefined) {
      return filter.limit >= 0 ? items.slice(0, filter.limit) : [];
    }
    return items;
  }

  async updateWorkItem(
    id: string,
    patch: Partial<WorkItemRecord>,
  ): Promise<WorkItemRecord> {
    assertSafeSegment(id, "workItemId");
    return this.withLock(`work-item:${id}`, async () => {
      const filePath = this.workItemFile(id);
      const existing = await readJsonFile<WorkItemRecord>(filePath);
      if (existing === undefined) {
        throw new Error(`Work item "${id}" not found`);
      }
      const updated: WorkItemRecord = {
        ...existing,
        ...patch,
        id: existing.id,
        createdAt: existing.createdAt,
        updatedAt: new Date().toISOString(),
      };
      await writeJsonAtomic(filePath, updated);
      return updated;
    });
  }

  async recordWorkerRun(run: WorkerRunRecord): Promise<void> {
    assertSafeSegment(run.workItemId, "workItemId");
    assertSafeSegment(run.runId, "runId");
    this.runToWorkItem.set(run.runId, run.workItemId);
    await this.withLock(`run:${run.runId}`, async () => {
      await writeJsonAtomic(this.runFile(run.workItemId, run.runId), run);
    });
  }

  private async findWorkItemIdForRun(runId: string): Promise<string | undefined> {
    const cached = this.runToWorkItem.get(runId);
    if (cached !== undefined) {
      return cached;
    }
    const ids = await this.listWorkItemIds();
    for (const workItemId of ids) {
      const candidate = await readJsonFile<WorkerRunRecord>(
        this.runFile(workItemId, runId),
      );
      if (candidate !== undefined) {
        this.runToWorkItem.set(runId, workItemId);
        return workItemId;
      }
    }
    return undefined;
  }

  async updateWorkerRun(
    runId: string,
    patch: Partial<WorkerRunRecord>,
  ): Promise<void> {
    assertSafeSegment(runId, "runId");
    await this.withLock(`run:${runId}`, async () => {
      const workItemId = await this.findWorkItemIdForRun(runId);
      if (workItemId === undefined) {
        throw new Error(`Worker run "${runId}" not found`);
      }
      const filePath = this.runFile(workItemId, runId);
      const existing = await readJsonFile<WorkerRunRecord>(filePath);
      if (existing === undefined) {
        throw new Error(`Worker run "${runId}" not found`);
      }
      const updated: WorkerRunRecord = {
        ...existing,
        ...patch,
        runId: existing.runId,
        workItemId: existing.workItemId,
      };
      await writeJsonAtomic(filePath, updated);
    });
  }

  async listWorkerRuns(workItemId: string): Promise<readonly WorkerRunRecord[]> {
    assertSafeSegment(workItemId, "workItemId");
    const runs = await listJsonFilesInDir<WorkerRunRecord>(
      this.runsDir(workItemId),
    );
    for (const run of runs) {
      this.runToWorkItem.set(run.runId, workItemId);
    }
    runs.sort((a, b) => {
      const byStart = a.startedAt.localeCompare(b.startedAt);
      return byStart !== 0 ? byStart : a.runId.localeCompare(b.runId);
    });
    return runs;
  }

  async saveGateCheckpoint(gate: GateCheckpoint): Promise<void> {
    assertSafeSegment(gate.workItemId, "workItemId");
    assertSafeSegment(gate.id, "gateId");
    this.gateToWorkItem.set(gate.id, gate.workItemId);
    await this.withLock(`gate:${gate.id}`, async () => {
      await writeJsonAtomic(this.gateFile(gate.workItemId, gate.id), gate);
    });
  }

  async getGateCheckpoint(gateId: string): Promise<GateCheckpoint | undefined> {
    assertSafeSegment(gateId, "gateId");
    const cached = this.gateToWorkItem.get(gateId);
    if (cached !== undefined) {
      const gate = await readJsonFile<GateCheckpoint>(
        this.gateFile(cached, gateId),
      );
      if (gate !== undefined) {
        return gate;
      }
    }
    const ids = await this.listWorkItemIds();
    for (const workItemId of ids) {
      const gate = await readJsonFile<GateCheckpoint>(
        this.gateFile(workItemId, gateId),
      );
      if (gate !== undefined) {
        this.gateToWorkItem.set(gateId, workItemId);
        return gate;
      }
    }
    return undefined;
  }

  async listOpenGates(
    workItemId?: string,
  ): Promise<readonly GateCheckpoint[]> {
    const workItemIds =
      workItemId !== undefined
        ? (assertSafeSegment(workItemId, "workItemId"), [workItemId])
        : await this.listWorkItemIds();
    const openGates: GateCheckpoint[] = [];
    for (const itemId of workItemIds) {
      const gates = await listJsonFilesInDir<GateCheckpoint>(
        this.gatesDir(itemId),
      );
      for (const gate of gates) {
        this.gateToWorkItem.set(gate.id, itemId);
        if (gate.status === "open") {
          openGates.push(gate);
        }
      }
    }
    openGates.sort((a, b) => {
      const byOpened = a.openedAt.localeCompare(b.openedAt);
      return byOpened !== 0 ? byOpened : a.id.localeCompare(b.id);
    });
    return openGates;
  }

  async appendEvent(event: RunEvent): Promise<void> {
    assertSafeSegment(event.workItemId, "workItemId");
    await this.withLock(`events:${event.workItemId}`, async () => {
      const filePath = this.eventsFile(event.workItemId);
      await mkdir(dirname(filePath), { recursive: true });
      await appendFile(filePath, `${JSON.stringify(event)}\n`, "utf8");
    });
  }

  async listEvents(
    workItemId: string,
    since?: string,
  ): Promise<readonly RunEvent[]> {
    assertSafeSegment(workItemId, "workItemId");
    let raw: string;
    try {
      raw = await readFile(this.eventsFile(workItemId), "utf8");
    } catch (error) {
      if (isEnoent(error)) {
        return [];
      }
      throw error;
    }
    const events: RunEvent[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length === 0) {
        continue;
      }
      events.push(JSON.parse(trimmed) as RunEvent);
    }
    if (since === undefined) {
      return events;
    }
    const idIndex = events.findIndex((event) => event.id === since);
    if (idIndex >= 0) {
      return events.slice(idIndex + 1);
    }
    const sinceMs = Date.parse(since);
    if (Number.isFinite(sinceMs)) {
      return events.filter((event) => {
        const eventMs = Date.parse(event.timestamp);
        return Number.isFinite(eventMs)
          ? eventMs > sinceMs
          : event.timestamp > since;
      });
    }
    return [];
  }

  async addArtifact(workItemId: string, artifact: RunArtifact): Promise<void> {
    assertSafeSegment(workItemId, "workItemId");
    await this.withLock(`work-item:${workItemId}`, async () => {
      const filePath = this.workItemFile(workItemId);
      const existing = await readJsonFile<WorkItemRecord>(filePath);
      if (existing === undefined) {
        throw new Error(`Work item "${workItemId}" not found`);
      }
      const nextArtifacts = existing.artifacts.some((a) => a.id === artifact.id)
        ? existing.artifacts.map((a) => (a.id === artifact.id ? artifact : a))
        : [...existing.artifacts, artifact];
      const updated: WorkItemRecord = {
        ...existing,
        artifacts: nextArtifacts,
        updatedAt: new Date().toISOString(),
      };
      await writeJsonAtomic(filePath, updated);
    });
  }

  async recordScore(score: ScoreRecord): Promise<void> {
    assertSafeSegment(score.id, "scoreId");
    await this.withLock(`score:${score.id}`, async () => {
      await writeJsonAtomic(this.scoreFile(score.id), score);
    });
  }

  async listScores(filter?: {
    readonly workItemId?: string;
    readonly scorerSlug?: string;
    readonly passed?: boolean;
  }): Promise<readonly ScoreRecord[]> {
    const scores = await listJsonFilesInDir<ScoreRecord>(this.scoresDir());
    const filtered = scores.filter((score) => {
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
    filtered.sort((a, b) => {
      const byCreated = b.createdAt.localeCompare(a.createdAt);
      return byCreated !== 0 ? byCreated : a.id.localeCompare(b.id);
    });
    return filtered;
  }

  private async attachRunTracePath(
    workItemId: string,
    runId: string,
    patch: Partial<Pick<WorkerRunRecord, "transcriptPath" | "diffPath">>,
  ): Promise<void> {
    await this.withLock(`run:${runId}`, async () => {
      const filePath = this.runFile(workItemId, runId);
      const existing = await readJsonFile<WorkerRunRecord>(filePath);
      if (existing === undefined) {
        return;
      }
      this.runToWorkItem.set(runId, workItemId);
      const updated: WorkerRunRecord = {
        ...existing,
        ...patch,
      };
      await writeJsonAtomic(filePath, updated);
    });
  }

  async saveRunTranscript(
    workItemId: string,
    runId: string,
    content: string,
  ): Promise<string> {
    assertSafeSegment(workItemId, "workItemId");
    assertSafeSegment(runId, "runId");
    const filePath = this.transcriptFile(workItemId, runId);
    await this.withLock(`trace:${workItemId}:${runId}:transcript`, async () => {
      await writeTextAtomic(filePath, content, ".tmp");
    });
    await this.attachRunTracePath(workItemId, runId, {
      transcriptPath: filePath,
    });
    return filePath;
  }

  async getRunTranscript(
    workItemId: string,
    runId: string,
  ): Promise<string | undefined> {
    assertSafeSegment(workItemId, "workItemId");
    assertSafeSegment(runId, "runId");
    return readTextFile(this.transcriptFile(workItemId, runId));
  }

  async saveRunDiff(
    workItemId: string,
    runId: string,
    diff: string,
  ): Promise<string> {
    assertSafeSegment(workItemId, "workItemId");
    assertSafeSegment(runId, "runId");
    const filePath = this.diffFile(workItemId, runId);
    await this.withLock(`trace:${workItemId}:${runId}:diff`, async () => {
      await writeTextAtomic(filePath, diff, ".tmp");
    });
    await this.attachRunTracePath(workItemId, runId, {
      diffPath: filePath,
    });
    return filePath;
  }

  async getRunDiff(
    workItemId: string,
    runId: string,
  ): Promise<string | undefined> {
    assertSafeSegment(workItemId, "workItemId");
    assertSafeSegment(runId, "runId");
    return readTextFile(this.diffFile(workItemId, runId));
  }

  async getMetricsSummary(): Promise<FactoryMetricsSummary> {
    const byStatus: Record<WorkItemStatus, number> = {
      queued: 0,
      running: 0,
      waiting_human: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
    };
    const byWorkerMutable: Record<
      string,
      {
        runs: number;
        costUsd: number;
        inputTokens: number;
        outputTokens: number;
      }
    > = {};

    const workItemIds = await this.listWorkItemIds();
    let totalWorkItems = 0;
    let totalRuns = 0;
    let totalDurationMs = 0;
    let totalCostUsd = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let hookDenials = 0;
    let openGates = 0;
    let totalPullRequestsOpened = 0;
    let mergedPullRequests = 0;

    for (const id of workItemIds) {
      const item = await readJsonFile<WorkItemRecord>(this.workItemFile(id));
      if (item !== undefined) {
        totalWorkItems += 1;
        if (WORK_ITEM_STATUSES.includes(item.status)) {
          byStatus[item.status] += 1;
        }
        for (const artifact of item.artifacts) {
          if (artifact.kind === "PULL_REQUEST") {
            totalPullRequestsOpened += 1;
          }
        }
      }

      const runs = await this.listWorkerRuns(id);
      for (const run of runs) {
        totalRuns += 1;
        let workerStats = byWorkerMutable[run.workerName];
        if (workerStats === undefined) {
          workerStats = {
            runs: 0,
            costUsd: 0,
            inputTokens: 0,
            outputTokens: 0,
          };
          byWorkerMutable[run.workerName] = workerStats;
        }
        workerStats.runs += 1;

        if (run.finishedAt !== undefined) {
          const startedMs = Date.parse(run.startedAt);
          const finishedMs = Date.parse(run.finishedAt);
          if (Number.isFinite(startedMs) && Number.isFinite(finishedMs)) {
            totalDurationMs += Math.max(0, finishedMs - startedMs);
          }
        }
        if (run.usage !== undefined) {
          const cost = run.usage.totalCostUsd ?? 0;
          totalInputTokens += run.usage.inputTokens;
          totalOutputTokens += run.usage.outputTokens;
          totalCostUsd += cost;
          workerStats.inputTokens += run.usage.inputTokens;
          workerStats.outputTokens += run.usage.outputTokens;
          workerStats.costUsd += cost;
        }
      }

      const gates = await listJsonFilesInDir<GateCheckpoint>(this.gatesDir(id));
      for (const gate of gates) {
        if (gate.status === "open") {
          openGates += 1;
        }
      }

      if (item !== undefined) {
        mergedPullRequests += countMergedPrsForWorkItem(item, gates);
      }

      const events = await this.listEvents(id);
      for (const event of events) {
        if (event.type === "hook_denial") {
          hookDenials += 1;
        }
      }
    }

    const scores = await this.listScores();
    const passedScores = scores.filter((score) => score.passed).length;
    const scorerPassRate =
      scores.length > 0 ? passedScores / scores.length : null;
    const mergeRate =
      totalPullRequestsOpened > 0
        ? mergedPullRequests / totalPullRequestsOpened
        : null;
    const costPerMergedPrUsd =
      mergedPullRequests > 0 ? totalCostUsd / mergedPullRequests : null;

    const byWorker: Record<string, WorkerMetricBreakdown> = {};
    for (const [workerName, stats] of Object.entries(byWorkerMutable)) {
      byWorker[workerName] = stats;
    }

    return {
      totalWorkItems,
      byStatus,
      totalRuns,
      totalDurationMs,
      totalCostUsd,
      totalInputTokens,
      totalOutputTokens,
      hookDenials,
      openGates,
      totalPullRequestsOpened,
      mergedPullRequests,
      mergeRate,
      scorerPassRate,
      costPerMergedPrUsd,
      byWorker,
    };
  }

  async getMetricsTimeseries(options?: {
    readonly bucket?: "day" | "week";
    readonly limit?: number;
  }): Promise<readonly MetricsTimeseriesPoint[]> {
    const bucketMode = options?.bucket ?? "day";
    const buckets = new Map<
      string,
      {
        workItems: number;
        completedWorkItems: number;
        mergedPrs: number;
        costUsd: number;
      }
    >();

    const ensureBucket = (bucketStart: string) => {
      let entry = buckets.get(bucketStart);
      if (entry === undefined) {
        entry = {
          workItems: 0,
          completedWorkItems: 0,
          mergedPrs: 0,
          costUsd: 0,
        };
        buckets.set(bucketStart, entry);
      }
      return entry;
    };

    const workItemIds = await this.listWorkItemIds();
    for (const id of workItemIds) {
      const item = await readJsonFile<WorkItemRecord>(this.workItemFile(id));
      if (item !== undefined) {
        const gates = await listJsonFilesInDir<GateCheckpoint>(
          this.gatesDir(id),
        );
        const itemTimestamp = item.completedAt ?? item.createdAt;
        const itemBucket = toUtcBucketStart(itemTimestamp, bucketMode);
        if (itemBucket !== undefined) {
          const entry = ensureBucket(itemBucket);
          entry.workItems += 1;
          if (item.status === "completed") {
            entry.completedWorkItems += 1;
          }
          entry.mergedPrs += countMergedPrsForWorkItem(item, gates);
        }
      }

      const runs = await this.listWorkerRuns(id);
      for (const run of runs) {
        const cost = run.usage?.totalCostUsd ?? 0;
        const runBucket = toUtcBucketStart(run.startedAt, bucketMode);
        if (runBucket !== undefined) {
          const entry = ensureBucket(runBucket);
          entry.costUsd += cost;
        }
      }
    }

    const points: MetricsTimeseriesPoint[] = [...buckets.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([bucketStart, stats]) => ({
        bucketStart,
        workItems: stats.workItems,
        completedWorkItems: stats.completedWorkItems,
        mergedPrs: stats.mergedPrs,
        costUsd: stats.costUsd,
        costPerMergedPrUsd:
          stats.mergedPrs > 0 ? stats.costUsd / stats.mergedPrs : null,
      }));

    if (options?.limit !== undefined) {
      if (options.limit <= 0) {
        return [];
      }
      if (points.length > options.limit) {
        return points.slice(-options.limit);
      }
    }

    return points;
  }

  async recoverInterruptedRuns(
    reason?: string,
  ): Promise<readonly WorkItemRecord[]> {
    const effectiveReason =
      reason !== undefined && reason.trim().length > 0
        ? reason
        : "Interrupted by server restart";
    const workItemIds = await this.listWorkItemIds();
    const recovered: WorkItemRecord[] = [];

    for (const id of workItemIds) {
      const item = await readJsonFile<WorkItemRecord>(this.workItemFile(id));
      if (item === undefined || item.status !== "running") {
        continue;
      }
      const now = new Date().toISOString();
      const runs = await this.listWorkerRuns(id);
      const recoveredRunIds: string[] = [];
      for (const run of runs) {
        if (run.status === "running") {
          await this.updateWorkerRun(run.runId, {
            status: "failed",
            finishedAt: now,
            error: effectiveReason,
          });
          recoveredRunIds.push(run.runId);
        }
      }

      const updatedItem = await this.updateWorkItem(id, {
        status: "failed",
        error: effectiveReason,
        completedAt: now,
      });

      await this.appendEvent({
        id: `ev-${randomUUID()}`,
        workItemId: id,
        timestamp: now,
        type: "work_item_interrupted",
        stageName: item.currentStage,
        workerName: item.activeWorker,
        payload: {
          reason: effectiveReason,
          recoveredRunIds,
        },
      });

      recovered.push(updatedItem);
    }

    recovered.sort((a, b) => {
      const byCreated = b.createdAt.localeCompare(a.createdAt);
      return byCreated !== 0 ? byCreated : a.id.localeCompare(b.id);
    });
    return recovered;
  }
}

/**
 * Create a file-backed RunStore rooted at the given state directory.
 */
export function createRunStore(stateDir: string): RunStore {
  return new FileRunStore(stateDir);
}
