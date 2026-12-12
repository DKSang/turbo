import childProcess, { execFile } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** pid -> parent pid for every process, excluding the helper process that took the snapshot. */
async function snapshot(): Promise<Map<number, number>> {
  const [file, args] =
    process.platform === "win32"
      ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }']]
      : ["ps", ["-A", "-o", "pid=,ppid="]];
  const p = execFileAsync(file!, args as string[], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const { stdout } = await p;
  const tree = new Map<number, number>();
  for (const line of stdout.split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+)\s+(\d+)$/);
    if (m) tree.set(Number(m[1]), Number(m[2]));
  }
  tree.delete(p.child.pid ?? -1);
  return tree;
}

/** Every process below the given roots, children and grandchildren alike, as long as the chain of parents is unbroken. */
async function descendantsOf(roots: Set<number>): Promise<Set<number>> {
  const tree = await snapshot();
  const found = new Set<number>();
  for (let grew = true; grew; ) {
    grew = false;
    for (const [pid, parent] of tree) {
      if (!found.has(pid) && (roots.has(parent) || found.has(parent))) {
        found.add(pid);
        grew = true;
      }
    }
  }
  return found;
}

async function killAll(pids: number[]): Promise<void> {
  if (pids.length === 0) return;
  if (process.platform === "win32") {
    await execFileAsync("taskkill", ["/F", ...pids.flatMap((p) => ["/PID", String(p)])]).catch(() => {});
    return;
  }
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
}

/** The processes started (and still running) inside the `reapAgentProcesses` call whose async context we are in. */
const scope = new AsyncLocalStorage<Set<number>>();
let tracking = false;

/**
 * Sandcastle starts every agent with `child_process.spawn` from inside the task's own async call chain, so a
 * wrapper around `spawn` can tell which task started which process, even with several tasks running at once.
 * A process is dropped from its scope when it exits, so a reused pid is never mistaken for one of ours.
 */
function trackSpawns(): void {
  if (tracking) return;
  tracking = true;
  const original = childProcess.spawn;
  (childProcess as { spawn: unknown }).spawn = function (this: unknown, ...args: unknown[]) {
    const child = (original as (...a: unknown[]) => ReturnType<typeof original>).apply(this, args);
    const pids = scope.getStore();
    if (pids && child.pid !== undefined) {
      const pid = child.pid;
      pids.add(pid);
      child.once("exit", () => pids.delete(pid));
    }
    return child;
  };
  // Sandcastle imports `spawn` by name: make its binding see the wrapper.
  syncBuiltinESMExports();
}

/**
 * Run `fn` (one agent run, or one task's whole run), then kill every process that `fn` itself started and that is
 * still running, with everything below it, however `fn` ended. Sandcastle 0.19.0 leaves the agent and its children
 * alive after an idle timeout or an abort (upstream issue #766).
 *
 * Only the processes started inside this call's own async context are killed, so it is safe with several tasks
 * running at once: a sibling task's agent is never touched, whatever else is running below Turbo. A child orphaned
 * by an agent that already exited is not found.
 */
export async function reapAgentProcesses<T>(fn: () => Promise<T>): Promise<T> {
  trackSpawns();
  const started = new Set<number>();
  try {
    return await scope.run(started, fn);
  } finally {
    if (started.size > 0) {
      const roots = new Set(started);
      await killAll([...roots, ...(await descendantsOf(roots))]);
    }
  }
}
