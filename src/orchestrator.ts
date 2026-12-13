import path from "node:path";
import { createSandbox } from "@ai-hero/sandcastle";
import { noSandbox } from "@ai-hero/sandcastle/sandboxes/no-sandbox";
import { providerFor, type AgentConfig } from "./agents.js";
import { writeOrchestratorRecord, type OrchestratorRecord, type RunFolder } from "./evidence.js";
import { git } from "./git.js";
import { installSafetyHooks } from "./hooks.js";
import { withRepoLock } from "./lock.js";
import { prepareWorktree, removeWorktree, worktreePathFor } from "./worktree.js";
import { reapAgentProcesses } from "./process-tree.js";
import { PreflightError } from "./target-repo.js";
import { resolveBlockers, type Task } from "./task-source.js";

export interface Plan {
  /** Run one after another; the tasks of one batch run in parallel. */
  batches: { tasks: string[]; reason?: string }[];
}

/** The Orchestrator's answer cannot be used. The run stops before it changes anything. */
export class PlanError extends PreflightError {}

/**
 * Prompt for the Orchestrator. Built in TypeScript as a literal string, like the other prompts. It gets every ready
 * task in full (`.scratch/` is not in its worktree) and answers with one `<plan>` block.
 */
export function orchestratorPrompt(ready: Task[], all: Task[]): string {
  const blocks = ready.map((t) => {
    const blockers = resolveBlockers(t, all).map((b) => `${b.id} (status: ${b.status ?? "none"})`);
    return [
      `===== TASK ${t.id} =====`,
      `Title: ${t.title}`,
      `Blocked by: ${t.blockedBy.length === 0 ? "nothing" : t.blockedBy.join(", ")}${blockers.length ? ` -> ${blockers.join(", ")}` : ""}`,
      "",
      t.text,
      `===== END TASK ${t.id} =====`,
    ].join("\n");
  });
  return [
    "You are the Orchestrator. Several tasks are ready to be built in this repository, each by a separate coding agent in its own git worktree and branch. Decide which of them may run at the same time and which must wait.",
    "",
    "Rules:",
    "- You are read-only. Look at this repository as much as you need (code, docs, deployment configuration), but do not change anything, commit, push, or open a pull request.",
    "- Order the tasks in batches. The tasks of one batch run in parallel, and a batch starts only after the previous one has finished.",
    "- Respect every `Blocked by:` line: a task goes in a later batch than the ready task it is blocked by.",
    "- Judge shared resources yourself. Two tasks that deploy to or change the same Fabric Lab workspace would overwrite each other: put them in different batches, unless you judge that they cannot conflict. Tasks that edit the same files are likely to conflict too.",
    "- Every task listed below must appear in exactly one batch. Use the task ids exactly as written.",
    "- When tasks are independent, put them all in one batch: parallel runs finish sooner.",
    "",
    "Finish with your plan as JSON inside <plan> tags, exactly in this shape, and nothing else inside the tags:",
    '<plan>{"batches":[{"tasks":["<task id>","<task id>"],"reason":"why these can run together"},{"tasks":["<task id>"],"reason":"why this has to wait"}]}</plan>',
    "",
    ...blocks,
  ].join("\n");
}

/** The last `<plan>` block of the reply, parsed and checked against the ready tasks. Throws PlanError. */
export function parsePlan(reply: string, ready: Task[], all: Task[]): Plan {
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
  agent: AgentConfig | undefined;
  ready: Task[];
  all: Task[];
  repoRoot: string;
  baseBranch: string;
  run: RunFolder;
  idleTimeoutSeconds: number;
}

/**
 * Ask the Orchestrator which ready tasks may run in parallel. The Orchestrator runs read-only in a throwaway worktree
 * (its branch is deleted afterwards) under the same safety hooks as every agent. One ready task needs no decision.
 * Writes the record (the plan, or why there is none) and returns it with the validated plan; throws PlanError when
 * there is no usable plan.
 */
export async function orchestrate(o: OrchestrateOptions): Promise<{ plan: Plan; record: OrchestratorRecord }> {
  const started_at = new Date().toISOString();
  const record: OrchestratorRecord = { schema_version: 1, run_id: o.run.id, started_at, finished_at: "", tasks: o.ready.map((t) => t.id), held_back: [] };
  const finish = (): OrchestratorRecord => ({ ...record, finished_at: new Date().toISOString() });

  if (o.ready.length === 1) {
    const plan: Plan = { batches: [{ tasks: [o.ready[0]!.id], reason: "only one task is ready" }] };
    const done = { ...finish(), plan };
    writeOrchestratorRecord(o.run, done);
    return { plan, record: done };
  }
  if (!o.agent) throw new PlanError("Several tasks are ready but no Orchestrator agent is configured");

  record.agent = { name: o.agent.name, model: o.agent.model };
  const failed = (message: string, extra: Partial<OrchestratorRecord> = {}): never => {
    writeOrchestratorRecord(o.run, { ...finish(), ...extra, error: message });
    throw new PlanError(message);
  };

  const branch = `turbo-orchestrator/${o.run.id}`;
  const logFile = path.join(o.run.dir, "orchestrator", "orchestrator.log");
  record.log_file = logFile;
  let reply: string;
  try {
    reply = await reapAgentProcesses(async () => {
      // Turbo creates the worktree itself (Sandcastle caps creation at 30 s); createSandbox then reuses it.
      const sandbox = await withRepoLock(o.repoRoot, async () => {
        await prepareWorktree(o.repoRoot, branch, o.baseBranch);
        try {
          return await createSandbox({ branch, baseBranch: o.baseBranch, sandbox: noSandbox(), cwd: o.repoRoot });
        } catch (e) {
          await removeWorktree(o.repoRoot, worktreePathFor(o.repoRoot, branch));
          throw e;
        }
      });
      try {
        const session = await installSafetyHooks({ repoRoot: o.repoRoot, worktreePath: sandbox.worktreePath, runDir: o.run.dir, taskId: "orchestrator" });
        const result = await sandbox.run({
          agent: providerFor(o.agent!, session),
          prompt: orchestratorPrompt(o.ready, o.all),
          maxIterations: 1,
          idleTimeoutSeconds: o.idleTimeoutSeconds,
          logging: { type: "file", path: logFile },
        });
        return result.stdout;
      } finally {
        const { preservedWorktreePath } = await withRepoLock(o.repoRoot, () => sandbox.close());
        await withRepoLock(o.repoRoot, async () => {
          await removeWorktree(o.repoRoot, preservedWorktreePath ?? sandbox.worktreePath);
          await git(o.repoRoot, "branch", "-D", branch);
        });
      }
    });
  } catch (e) {
    return failed(`Orchestrator failed: ${(e as Error).message.split(/\r?\n/)[0]}`);
  }

  try {
    const plan = parsePlan(reply, o.ready, o.all);
    const done = { ...finish(), reply, plan };
    writeOrchestratorRecord(o.run, done);
    return { plan, record: done };
  } catch (e) {
    return failed((e as Error).message, { reply });
  }
}
