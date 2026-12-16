import path from "node:path";
import type { Agents } from "./agents.js";
import { writeOrchestratorRecord, type OrchestratorRecord, type RunFolder } from "./evidence.js";
import { resolveRoleAgent, runIteration } from "./iteration.js";
import { orchestratorPrompt } from "./prompts.js";
import { PreflightError } from "./target-repo.js";
import { resolveBlockers, type Task } from "./task-source.js";
import type { WorktreeLeaseManager } from "./worktree.js";

export interface Plan {
  /** Run one after another; the tasks of one batch run in parallel. */
  batches: { tasks: string[]; reason?: string }[];
}

class PlanError extends PreflightError {}

function parsePlan(reply: string, ready: Task[], all: Task[]): Plan {
  const blocks = [...reply.matchAll(/<plan>([\s\S]*?)<\/plan>/g)];
  const raw = blocks.at(-1)?.[1];
  if (raw === undefined) throw new PlanError("Orchestrator plan is unusable: the reply has no <plan> block");
  let value: unknown;
  try {
    value = JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, ""));
  } catch {
    throw new PlanError("Orchestrator plan is unusable: the <plan> block is not valid JSON");
  }
  const fail = (why: string): never => {
    throw new PlanError(`Orchestrator plan is unusable: ${why}`);
  };
  const batches = (value as { batches?: unknown } | null)?.batches;
  if (!Array.isArray(batches) || batches.length === 0) return fail("`batches` must be a non-empty array");

  const known = new Set(ready.map((t) => t.id));
  const batchOf = new Map<string, number>();
  const plan: Plan = { batches: [] };
  batches.forEach((b: unknown, i) => {
    const { tasks, reason } = (b ?? {}) as { tasks?: unknown; reason?: unknown };
    if (!Array.isArray(tasks) || tasks.length === 0 || !tasks.every((t) => typeof t === "string")) fail(`batches[${i}].tasks must be a non-empty array of task ids`);
    if (reason !== undefined && typeof reason !== "string") fail(`batches[${i}].reason must be a string`);
    for (const id of tasks as string[]) {
      if (!known.has(id)) fail(`unknown task "${id}" in batches[${i}]`);
      if (batchOf.has(id)) fail(`task "${id}" appears more than once`);
      batchOf.set(id, i);
    }
    plan.batches.push({ tasks: tasks as string[], ...(reason !== undefined ? { reason: reason as string } : {}) });
  });
  for (const t of ready) if (!batchOf.has(t.id)) fail(`task "${t.id}" is not in the plan`);
  for (const t of ready) {
    for (const blocker of resolveBlockers(t, all).filter((b) => known.has(b.id))) {
      if (batchOf.get(blocker.id)! >= batchOf.get(t.id)!) fail(`task "${t.id}" is blocked by "${blocker.id}" but is not planned after it`);
    }
  }
  return plan;
}

export interface OrchestrateOptions {
  agents: Agents;
  ready: Task[];
  all: Task[];
  repoRoot: string;
  baseBranch: string;
  run: RunFolder;
  idleTimeoutSeconds: number;
  worktrees: WorktreeLeaseManager;
}

/**
 * Ask the Orchestrator which ready tasks may run in parallel. The Orchestrator runs read-only in a throwaway worktree
 * (its branch is deleted afterwards) under the same safety hooks and Iteration runner as every agent. One ready task
 * needs no decision. Writes the record (the plan, usage, duration, or why there is none) and returns it with the
 * validated plan; throws PlanError when there is no usable plan.
 */
export async function orchestrate(o: OrchestrateOptions): Promise<{ plan: Plan; record: OrchestratorRecord }> {
  const startedAt = performance.now();
  const started_at = new Date().toISOString();
  const record: OrchestratorRecord = { schema_version: 1, run_id: o.run.id, started_at, finished_at: "", tasks: o.ready.map((t) => t.id), held_back: [] };
  const finish = (): OrchestratorRecord => ({ ...record, finished_at: new Date().toISOString() });

  if (o.ready.length === 1) {
    const plan: Plan = { batches: [{ tasks: [o.ready[0]!.id], reason: "only one task is ready" }] };
    const done = { ...finish(), plan };
    writeOrchestratorRecord(o.run, done);
    return { plan, record: done };
  }
  const agent = resolveRoleAgent(o.agents, "orchestrator");
  if (!agent) throw new PlanError("Several tasks are ready but no Orchestrator agent is configured");

  record.agent = { name: agent.name, model: agent.model, ...(agent.effort ? { effort: agent.effort } : {}) };
  const failed = (message: string, extra: Partial<OrchestratorRecord> = {}): never => {
    writeOrchestratorRecord(o.run, { ...finish(), ...extra, error: message });
    throw new PlanError(message);
  };

  const branch = `turbo-orchestrator/${o.run.id}`;
  const logFile = path.join(o.run.dir, "orchestrator", "orchestrator.log");
  record.log_file = logFile;
  let iteration: Awaited<ReturnType<typeof runIteration>>;
  try {
    iteration = await runIteration({
      role: "orchestrator",
      agents: o.agents,
      environment: {
        kind: "managed",
        worktrees: o.worktrees,
        repoRoot: o.repoRoot,
        runDir: o.run.dir,
        taskId: "orchestrator",
        branch,
        baseBranch: o.baseBranch,
        deleteBranchOnRelease: true,
      },
      repoContext: { branch, baseBranch: o.baseBranch },
      prompt: (repoContext) => orchestratorPrompt(o.ready, o.all, repoContext),
      logFile,
      idleTimeoutSeconds: o.idleTimeoutSeconds,
    });
  } catch (e) {
    return failed(`Orchestrator failed: ${(e as Error).message.split(/\r?\n/)[0]}`, {
      duration_ms: Math.round(performance.now() - startedAt),
    });
  }

  record.usage = iteration.usage;
  record.duration_ms = iteration.durationMs;

  try {
    const plan = parsePlan(iteration.stdout, o.ready, o.all);
    const done = { ...finish(), reply: iteration.stdout, plan };
    writeOrchestratorRecord(o.run, done);
    return { plan, record: done };
  } catch (e) {
    return failed((e as Error).message, { reply: iteration.stdout });
  }
}
