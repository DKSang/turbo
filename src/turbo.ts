import path from "node:path";
import { defaultAgents, type Agents } from "./agents.js";
import { createRunFolder } from "./evidence.js";
import { reapAgentProcesses } from "./process-tree.js";
import { ensureExcluded, inspectTarget, PreflightError } from "./target-repo.js";
import { runTask, type TaskResult } from "./task-runner.js";
import { loadTasks, selectReady } from "./task-source.js";

export interface TurboOptions {
  targetRepo: string;
  agents?: Agents;
  /** Where the one-screen summary and messages go, one line per call. */
  out?: (line: string) => void;
  idleTimeoutSeconds?: number;
}

export interface TurboResult {
  /** 0: nothing failed. 1: refused to start. 2: at least one task went to ready-for-human. */
  exitCode: 0 | 1 | 2;
  results: TaskResult[];
}

/** Start Turbo on a target repo: pick the `ready-for-agent` tasks and run each one. */
export async function runTurbo(options: TurboOptions): Promise<TurboResult> {
  const out = options.out ?? ((l: string) => console.log(l));
  try {
    const target = await inspectTarget(options.targetRepo);
    const tasks = loadTasks(target.root);
    if (tasks.length === 0) throw new PreflightError(`No tasks found: expected .scratch/<feature>/issues/*.md in ${target.root}`);
    const ready = selectReady(tasks);
    if (ready.length === 0) {
      out(`No ready-for-agent tasks in ${target.root} (${tasks.length} task file(s) found). Nothing to do.`);
      return { exitCode: 0, results: [] };
    }

    await ensureExcluded(target.root, [".sandcastle/", ".turbo/"]);
    const run = createRunFolder(target.root);
    const agents = options.agents ?? defaultAgents();
    const results: TaskResult[] = [];
    for (const task of ready) {
      const ctx = { repoRoot: target.root, baseBranch: target.baseBranch, run, agents, idleTimeoutSeconds: options.idleTimeoutSeconds ?? 900 };
      // Whatever agent process the task leaves running (idle timeout, abort) is killed when the task ends.
      results.push(await reapAgentProcesses(() => runTask(task, ctx)));
    }

    out(`Turbo run ${run.id} on ${target.root}`);
    for (const r of results) {
      out(`${r.outcome.padEnd(16)} ${r.task.id}  ${r.branch}`);
      out(`${"".padEnd(16)} evidence: ${path.relative(target.root, r.evidencePath)}${r.reason ? `\n${"".padEnd(16)} reason: ${r.reason}` : ""}`);
    }
    const handed = results.filter((r) => r.outcome === "handed-off").length;
    out(`${handed} handed-off, ${results.length - handed} ready-for-human`);
    return { exitCode: handed === results.length ? 0 : 2, results };
  } catch (e) {
    if (e instanceof PreflightError) {
      out(`turbo: ${e.message}`);
      return { exitCode: 1, results: [] };
    }
    throw e;
  }
}
