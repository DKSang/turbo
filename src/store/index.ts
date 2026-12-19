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
  RunArtifact,
  RunEvent,
  RunStore,
  ScoreRecord,
  WorkItemRecord,
  WorkItemStatus,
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

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = join(dir, `.tmp-${process.pid}-${randomUUID()}.json`);
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  try {
    await writeFile(tmpPath, serialized, "utf8");
    await rename(tmpPath, filePath);
  } catch (error) {
    try {
      await unlink(tmpPath);
    } catch {
    }
    throw error;
  }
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

  async getMetricsSummary(): Promise<FactoryMetricsSummary> {
    const byStatus: Record<WorkItemStatus, number> = {
      queued: 0,
      running: 0,
      waiting_human: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
    };

    const workItemIds = await this.listWorkItemIds();
    let totalWorkItems = 0;
    let totalRuns = 0;
    let totalDurationMs = 0;
    let totalCostUsd = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let hookDenials = 0;
    let openGates = 0;
    let mergedPullRequests = 0;

    for (const id of workItemIds) {
      const item = await readJsonFile<WorkItemRecord>(this.workItemFile(id));
      if (item !== undefined) {
        totalWorkItems += 1;
        if (WORK_ITEM_STATUSES.includes(item.status)) {
          byStatus[item.status] += 1;
        }
      }

      const runs = await this.listWorkerRuns(id);
      for (const run of runs) {
        totalRuns += 1;
        if (run.finishedAt !== undefined) {
          const startedMs = Date.parse(run.startedAt);
          const finishedMs = Date.parse(run.finishedAt);
          if (Number.isFinite(startedMs) && Number.isFinite(finishedMs)) {
            totalDurationMs += Math.max(0, finishedMs - startedMs);
          }
        }
        if (run.usage !== undefined) {
          totalInputTokens += run.usage.inputTokens;
          totalOutputTokens += run.usage.outputTokens;
          totalCostUsd += run.usage.totalCostUsd ?? 0;
        }
      }

      const gates = await listJsonFilesInDir<GateCheckpoint>(this.gatesDir(id));
      for (const gate of gates) {
        if (gate.status === "open") {
          openGates += 1;
        }
      }

      if (item !== undefined && item.status === "completed") {
        const hasMergedPrArtifact = item.artifacts.some(
          (artifact) =>
            artifact.kind === "PULL_REQUEST" &&
            (artifact.metadata?.["state"] === "merged" ||
              artifact.metadata?.["merged"] === true),
        );
        const hasMergedHandoffGate = gates.some(
          (gate) =>
            gate.status === "answered" &&
            gate.gateName === "handoff" &&
            gate.answer?.trim().toLowerCase() === "merged",
        );
        if (hasMergedPrArtifact || hasMergedHandoffGate) {
          mergedPullRequests += 1;
        }
      }

      const events = await this.listEvents(id);
      for (const event of events) {
        if (event.type === "hook_denial") {
          hookDenials += 1;
        }
      }
    }

    const costPerMergedPrUsd =
      mergedPullRequests > 0 ? totalCostUsd / mergedPullRequests : null;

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
      mergedPullRequests,
      costPerMergedPrUsd,
    };
  }
}

/**
 * Create a file-backed RunStore rooted at the given state directory.
 */
export function createRunStore(stateDir: string): RunStore {
  return new FileRunStore(stateDir);
}
