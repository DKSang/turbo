import path from "node:path";
import { defaultAgents, type Agents } from "./agents.js";
import { createRunFolder, writeOrchestratorRecord, type RunFolder } from "./evidence.js";
import { git } from "./git.js";
import { orchestrate } from "./orchestrator.js";
import { reapAgentProcesses } from "./process-tree.js";
import { ensureExcluded, inspectTarget, PreflightError, type TargetRepo } from "./target-repo.js";
import { describeStale, findStale, removeRunLock, writeRunLock, type StaleTask } from "./stale.js";
import { runTask, taskBranch, type TaskResult } from "./task-runner.js";
import { appendComment, loadTasks, resolveBlockers, selectReady, type Task } from "./task-source.js";

export interface TurboOptions {
  targetRepo: string;
  agents?: Agents;
  /** Where the one-screen summary and messages go, one line per call. */
  out?: (line: string) => void;
  idleTimeoutSeconds?: number;
}

export interface HeldBack {
  kind: "held-back";
  task: Task;
  /** Why Turbo did not start it. Its status stays `ready-for-agent`, so the next run picks it up again. */
  reason: string;
}

export interface TurboResult {
  /** 0: nothing failed. 1: refused to start. 2: at least one task went to ready-for-human or was held back. */
  exitCode: 0 | 1 | 2;
  /** Every task that ran, in plan order. */
  results: TaskResult[];
  /** Tasks not started because a prerequisite failed. */
  heldBack: HeldBack[];
  /** Tasks found `in-progress` with no live run at start. Reported, never changed. */
  stale: StaleTask[];
}

const branchExists = async (repoRoot: string, branch: string): Promise<boolean> =>
  (await git(repoRoot, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`)).exitCode === 0;

/**
 * Where a task forks from, or why it must not start. Every prerequisite has to be handed off: built in this run, or
 * in an earlier one with its branch still there. A task is never built on missing work.
 */
async function checkPrerequisites(task: Task, all: Task[], done: Map<string, TaskResult | HeldBack>, repoRoot: string): Promise<{ heldBack: string } | { baseBranch?: string }> {
  const bases: { id: string; branch: string }[] = [];
  for (const blocker of resolveBlockers(task, all)) {
    const outcome = done.get(blocker.id);
    if (outcome?.kind === "held-back") return { heldBack: `prerequisite ${blocker.id} was held back` };
    if (outcome) {
      if (outcome.outcome !== "handed-off") return { heldBack: `prerequisite ${blocker.id} failed (${outcome.outcome})` };
      bases.push({ id: blocker.id, branch: outcome.branch });
      continue;
    }
    // Not built in this run: only a handoff from an earlier run counts.
    if (blocker.status !== "handed-off") return { heldBack: `prerequisite ${blocker.id} ${blocker.status ? `is ${blocker.status}` : "has no status"}` };
    const branch = taskBranch(blocker);
    if (!(await branchExists(repoRoot, branch))) return { heldBack: `prerequisite ${blocker.id} was handed off but its branch ${branch} is missing` };
    bases.push({ id: blocker.id, branch });
  }
  if (bases.length > 1) return { heldBack: `it has several prerequisites (${bases.map((b) => b.id).join(", ")}) and Turbo cannot build on more than one` };
  return bases[0] ? { baseBranch: bases[0].branch } : {};
}

/** Start Turbo on a target repo: pick the `ready-for-agent` tasks, let the Orchestrator plan them, and run them. */
export async function runTurbo(options: TurboOptions): Promise<TurboResult> {
  const out = options.out ?? ((l: string) => console.log(l));
  try {
    const target = await inspectTarget(options.targetRepo);
    const tasks = loadTasks(target.root);
    if (tasks.length === 0) throw new PreflightError(`No tasks found: expected .scratch/<feature>/issues/*.md in ${target.root}`);
    // A task a crashed run left `in-progress` would otherwise be skipped without a word.
    const stale = await findStale(target.root, tasks);
    for (const s of stale) describeStale(s).forEach(out);
    const ready = selectReady(tasks);
    if (ready.length === 0) {
      out(`No ready-for-agent tasks in ${target.root} (${tasks.length} task file(s) found). Nothing to do.`);
      return { exitCode: 0, results: [], heldBack: [], stale };
    }

    await ensureExcluded(target.root, [".sandcastle/", ".turbo/"]);
    const run = createRunFolder(target.root);
    writeRunLock(run, ready);
    try {
      return await runPlanned(options, out, target, tasks, ready, run, stale);
    } finally {
      removeRunLock(run);
    }
  } catch (e) {
    if (e instanceof PreflightError) {
      out(`turbo: ${e.message}`);
      return { exitCode: 1, results: [], heldBack: [], stale: [] };
    }
    throw e;
  }
}

/** Everything after the run folder exists: plan, run the batches, print the summary. */
async function runPlanned(options: TurboOptions, out: (line: string) => void, target: TargetRepo, tasks: Task[], ready: Task[], run: RunFolder, stale: StaleTask[]): Promise<TurboResult> {
  const agents = options.agents ?? defaultAgents();
  const idleTimeoutSeconds = options.idleTimeoutSeconds ?? 900;
  // A malformed or missing plan stops the run here, before any task changes.
  const { plan, record: planRecord } = await orchestrate({ agent: agents.orchestrator, ready, all: tasks, repoRoot: target.root, baseBranch: target.baseBranch, run, idleTimeoutSeconds });

  const byId = new Map(ready.map((t) => [t.id, t]));
  const done = new Map<string, TaskResult | HeldBack>();
  const order: string[] = [];
  for (const batch of plan.batches) {
    const starting: { task: Task; baseBranch: string }[] = [];
    for (const id of batch.tasks) {
      const task = byId.get(id)!;
      order.push(id);
      const check = await checkPrerequisites(task, tasks, done, target.root);
      if ("heldBack" in check) {
        done.set(id, { kind: "held-back", task, reason: check.heldBack });
        // Status stays as it is, so the next run picks the task up again.
        appendComment(task, `held back, not started: ${check.heldBack}.`);
      } else starting.push({ task, baseBranch: check.baseBranch ?? target.baseBranch });
    }
    // The tasks of a batch run in parallel; one failing does not cancel the others.
    const settled = await Promise.allSettled(
      starting.map(({ task, baseBranch }) => {
        const ctx = { repoRoot: target.root, baseBranch, run, agents, idleTimeoutSeconds };
        // Whatever agent process this task leaves running (idle timeout, abort) is killed when it ends; no other task's.
        return reapAgentProcesses(() => runTask(task, ctx));
      }),
    );
    settled.forEach((s, i) => {
      if (s.status === "fulfilled") done.set(starting[i]!.task.id, s.value);
    });
    const crashed = settled.find((s) => s.status === "rejected");
    if (crashed) throw (crashed as PromiseRejectedResult).reason;
  }

  const results = order.map((id) => done.get(id)!).filter((r): r is TaskResult => r.kind === "task");
  const heldBack = order.map((id) => done.get(id)!).filter((r): r is HeldBack => r.kind === "held-back");
  writeOrchestratorRecord(run, { ...planRecord, held_back: heldBack.map((h) => ({ task: h.task.id, reason: h.reason })) });

  out(`Turbo run ${run.id} on ${target.root}`);
  for (const id of order) {
    const r = done.get(id)!;
    if (r.kind === "held-back") {
      out(`${"held back".padEnd(16)} ${r.task.id}  (not started)`);
      out(`${"".padEnd(16)} reason: ${r.reason}`);
      continue;
    }
    out(`${r.outcome.padEnd(16)} ${r.task.id}  ${r.branch}`);
    out(`${"".padEnd(16)} evidence: ${path.relative(target.root, r.evidencePath)}${r.reason ? `\n${"".padEnd(16)} reason: ${r.reason}` : ""}`);
  }
  const handed = results.filter((r) => r.outcome === "handed-off").length;
  out(`${handed} handed-off, ${results.length - handed} ready-for-human${heldBack.length ? `, ${heldBack.length} held back` : ""}`);
  return { exitCode: handed === results.length && heldBack.length === 0 ? 0 : 2, results, heldBack, stale };
}
