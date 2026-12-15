import path from "node:path";

export interface WorktreePoolStats {
  hits: number;
  misses: number;
  returned: number;
  discarded: number;
  idle: number;
}

interface RepoPool {
  activeCount: number;
  idle: string[];
  nextSlot: number;
  stats: WorktreePoolStats;
}

const pools = new Map<string, RepoPool>();
const latestStats = new Map<string, WorktreePoolStats>();

const normalizeKey = (repoRoot: string): string => {
  const resolved = path.resolve(repoRoot);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
};

const normalizePath = (p: string): string => {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
};

/** Whether a reusable worktree pool is currently open for `repoRoot`. */
export function isWorktreePoolActive(repoRoot: string): boolean {
  const pool = pools.get(normalizeKey(repoRoot));
  return pool !== undefined && pool.activeCount > 0;
}

/** Whether `target` lives inside `<repoRoot>/.sandcastle/worktrees/` and can be managed by the pool. */
export function isPooledWorktreePath(repoRoot: string, target: string): boolean {
  const root = normalizePath(path.join(repoRoot, ".sandcastle", "worktrees"));
  const candidate = normalizePath(target);
  return candidate.startsWith(root + path.sep);
}

/** Snapshot of pool counters for the current or most recent pool session on `repoRoot`. */
export function worktreePoolStats(repoRoot: string): WorktreePoolStats | undefined {
  const key = normalizeKey(repoRoot);
  const active = pools.get(key);
  if (active) return { ...active.stats, idle: active.idle.length };
  const last = latestStats.get(key);
  return last ? { ...last } : undefined;
}

/** Open or retain a worktree pool session for `repoRoot`. Pair every call with {@link closeWorktreePool}. */
export function openWorktreePool(repoRoot: string): void {
  const key = normalizeKey(repoRoot);
  const existing = pools.get(key);
  if (existing) {
    existing.activeCount += 1;
    return;
  }
  const stats: WorktreePoolStats = { hits: 0, misses: 0, returned: 0, discarded: 0, idle: 0 };
  pools.set(key, { activeCount: 1, idle: [], nextSlot: 0, stats });
  latestStats.set(key, stats);
}

/** Pop an idle parked worktree path from the pool for `repoRoot`, if one is available. */
export function takeIdleWorktree(repoRoot: string): string | undefined {
  const pool = pools.get(normalizeKey(repoRoot));
  if (!pool || pool.activeCount <= 0) return undefined;
  const slot = pool.idle.pop();
  pool.stats.idle = pool.idle.length;
  return slot;
}

/** Allocate a fresh parked slot folder path under `<repoRoot>/.sandcastle/worktrees/`. */
export function allocatePoolSlotPath(repoRoot: string): string {
  const pool = pools.get(normalizeKey(repoRoot));
  const id = pool ? ++pool.nextSlot : Date.now();
  return path.join(repoRoot, ".sandcastle", "worktrees", `__pool-${id}`);
}

/** Return a cleaned, detached worktree slot to the idle pool for `repoRoot`. */
export function returnIdleWorktree(repoRoot: string, slotPath: string): void {
  const pool = pools.get(normalizeKey(repoRoot));
  if (!pool || pool.activeCount <= 0) return;
  pool.idle.push(slotPath);
  pool.stats.returned += 1;
  pool.stats.idle = pool.idle.length;
}

/** Record that a worktree request was satisfied from the idle pool. */
export function recordPoolHit(repoRoot: string): void {
  const pool = pools.get(normalizeKey(repoRoot));
  if (pool) pool.stats.hits += 1;
}

/** Record that a worktree request created a fresh worktree. */
export function recordPoolMiss(repoRoot: string): void {
  const pool = pools.get(normalizeKey(repoRoot));
  if (pool) pool.stats.misses += 1;
}

/** Record that a worktree slot could not be cleanly reused or parked and was destroyed instead. */
export function recordPoolDiscard(repoRoot: string): void {
  const pool = pools.get(normalizeKey(repoRoot));
  if (pool) pool.stats.discarded += 1;
}

/**
 * Release one pool session reference for `repoRoot`. When the last session closes, remove every remaining idle slot
 * with `destroy` and clear the pool entry.
 */
export async function closeWorktreePool(
  repoRoot: string,
  destroy: (repoRoot: string, target: string) => Promise<void>,
): Promise<void> {
  const key = normalizeKey(repoRoot);
  const pool = pools.get(key);
  if (!pool) return;
  pool.activeCount -= 1;
  if (pool.activeCount > 0) return;
  const slots = pool.idle.splice(0);
  pool.stats.idle = 0;
  latestStats.set(key, { ...pool.stats });
  pools.delete(key);
  for (const slot of slots) await destroy(repoRoot, slot);
}
