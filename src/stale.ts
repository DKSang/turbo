import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { git } from "./git.js";
import type { RunFolder } from "./evidence.js";
import { taskBranch } from "./task-runner.js";
import type { Task } from "./task-source.js";

/** `<run>/run.lock`: written when a run starts, removed when it ends. A run that crashed leaves it behind. */
export interface RunLock {
  pid: number;
  started_at: string;
  /** Ids of the tasks the run may work on. */
  tasks: string[];
}

const LOCK = "run.lock";

export function writeRunLock(run: RunFolder, tasks: Task[]): void {
  const lock: RunLock = { pid: process.pid, started_at: new Date().toISOString(), tasks: tasks.map((t) => t.id) };
  writeFileSync(path.join(run.dir, LOCK), JSON.stringify(lock) + "\n");
}

export function removeRunLock(run: RunFolder): void {
  rmSync(path.join(run.dir, LOCK), { force: true });
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readLockOrUndefined(file: string): RunLock | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as RunLock;
  } catch {
    return undefined;
  }
}

export interface StaleTask {
  task: Task;
  /** The latest dead run that claimed it, if any. */
  lastRun?: { id: string; pid: number };
  /** Whether the task's branch is in the target repo. */
  branchExists: boolean;
  branch: string;
}

/**
 * Tasks left `in-progress` with no live run. A run is live when its `run.lock` names a pid that is still running; it
 * covers the tasks the lock lists. Turbo reports these and changes nothing: whether the work is worth keeping is for
 * the developer to decide.
 */
export async function findStale(repoRoot: string, tasks: Task[]): Promise<StaleTask[]> {
  const runsDir = path.join(repoRoot, ".turbo", "runs");
  const locks: { id: string; lock: RunLock }[] = [];
  if (existsSync(runsDir)) {
    for (const id of readdirSync(runsDir).sort()) {
      const file = path.join(runsDir, id, LOCK);
      if (!existsSync(file)) continue;
      const lock = readLockOrUndefined(file);
      if (lock) locks.push({ id, lock });
    }
  }
  const stale: StaleTask[] = [];
  for (const task of tasks.filter((t) => t.status === "in-progress")) {
    const claims = locks.filter((l) => l.lock.tasks?.includes(task.id));
    if (claims.some((l) => isAlive(l.lock.pid))) continue;
    const last = claims.at(-1);
    const branch = taskBranch(task);
    const branchExists = (await git(repoRoot, "rev-parse", "--verify", "-q", `refs/heads/${branch}`)).exitCode === 0;
    stale.push({ task, ...(last ? { lastRun: { id: last.id, pid: last.lock.pid } } : {}), branchExists, branch });
  }
  return stale;
}

/** The lines Turbo prints for one stale task: what was found and what to do next. */
export function describeStale(s: StaleTask): string[] {
  const seen = s.lastRun ? `run ${s.lastRun.id} (pid ${s.lastRun.pid}) is no longer running` : "no run is live and none claims it";
  const branch = s.branchExists
    ? `Inspect branch ${s.branch} and delete it if you want a clean retry`
    : `No branch ${s.branch} exists, so nothing was built`;
  return [
    `${"stale".padEnd(16)} ${s.task.id}  (in-progress; ${seen})`,
    `${"".padEnd(16)} next step: ${branch}; then set **Status:** in ${s.task.relPath} to ready-for-agent to run it again, or to ready-for-human to take it over. Turbo did not change it.`,
  ];
}
