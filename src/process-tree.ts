import { execFile } from "node:child_process";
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

/** Every process below `root`, children and grandchildren alike, as long as the chain of parents is unbroken. */
async function descendantsOf(root: number): Promise<Set<number>> {
  const tree = await snapshot();
  const found = new Set<number>();
  for (let grew = true; grew; ) {
    grew = false;
    for (const [pid, parent] of tree) {
      if (!found.has(pid) && (parent === root || found.has(parent))) {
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

/**
 * Run `fn` (an agent run), then kill every process it started that is still running, however `fn` ended.
 * Sandcastle 0.19.0 leaves the agent and its children alive after an idle timeout or an abort (upstream issue
 * #766). Only processes that are new descendants of this process are killed; the ones that existed before are
 * left alone. Tasks run one at a time, so everything new below Turbo belongs to this agent run.
 */
export async function reapAgentProcesses<T>(fn: () => Promise<T>): Promise<T> {
  const before = await descendantsOf(process.pid);
  try {
    return await fn();
  } finally {
    const leftover = [...(await descendantsOf(process.pid))].filter((pid) => !before.has(pid));
    await killAll(leftover);
  }
}
