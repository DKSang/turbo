import { copyFileSync, existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { createSandbox, createWorktree, type Sandbox } from "@ai-hero/sandcastle";
import { noSandbox } from "@ai-hero/sandcastle/sandboxes/no-sandbox";
import { gitWithin } from "./git.js";
import { withRepoLock } from "./lock.js";
import {
  allocatePoolSlotPath,
  closeWorktreePool,
  isPooledWorktreePath,
  isWorktreePoolActive,
  openWorktreePool,
  recordPoolDiscard,
  recordPoolHit,
  recordPoolMiss,
  returnIdleWorktree,
  takeIdleWorktree,
  worktreePoolStats,
  type WorktreePoolStats,
} from "./worktree-pool.js";

/**
 * Sandcastle creates a task worktree inside a fixed 30 s cap, and `git worktree add` on a large repo (tens of thousands of
 * tracked files, Windows) takes longer. So Turbo creates the worktree itself, with a generous cap, at the path Sandcastle
 * would use; `createSandbox` / `createWorktree` then finds it and reuses it. Inside a pool session, completed clean
 * worktrees are reset, detached, and parked for reuse by later tasks before being destroyed when the pool closes.
 */
export const WORKTREE_TIMEOUT_MS = 15 * 60 * 1000;

export { worktreePoolStats, type WorktreePoolStats };

const LONG_PATHS = ["-c", "core.longpaths=true"];
const NO_UPSTREAM_TRACKING = ["-c", "branch.autoSetupMerge=false", "-c", "push.autoSetupRemote=false"];
const FLAGS = [...LONG_PATHS, ...NO_UPSTREAM_TRACKING];

const noHooksFlag = (repoRoot: string): string[] => ["-c", `core.hooksPath=${path.join(repoRoot, ".sandcastle", "no-hooks")}`];

/** Convert an absolute Windows path to extended-length form (`\\?\...`) so deep deletions past 260 chars succeed. */
export function toLongPath(target: string): string {
  if (process.platform !== "win32") return target;
  const resolved = path.resolve(target);
  if (resolved.startsWith("\\\\?\\")) return resolved;
  if (resolved.startsWith("\\\\")) return `\\\\?\\UNC\\${resolved.slice(2)}`;
  return `\\\\?\\${resolved}`;
}

/** Where Sandcastle puts the worktree of `branch`: `<repo>/.sandcastle/worktrees/<branch with "/" replaced by "-">`. */
export function worktreePathFor(repoRoot: string, branch: string): string {
  return path.join(repoRoot, ".sandcastle", "worktrees", branch.replaceAll("/", "-"));
}

const sandboxGitConfigPath = (repoRoot: string, target: string): string =>
  path.join(repoRoot, ".sandcastle", "gitconfigs", `${path.basename(target)}.gitconfig`);

function prepareSandboxGitConfig(repoRoot: string, target: string): string {
  const file = sandboxGitConfigPath(repoRoot, target);
  mkdirSync(path.dirname(file), { recursive: true });
  const hostConfig = process.env.GIT_CONFIG_GLOBAL || path.join(homedir(), ".gitconfig");
  if (hostConfig && existsSync(hostConfig)) copyFileSync(hostConfig, file);
  else writeFileSync(file, "");
  return file;
}

const exists = async (repoRoot: string, ref: string) => (await gitWithin(repoRoot, WORKTREE_TIMEOUT_MS, "show-ref", "--verify", "--quiet", ref)).exitCode === 0;

const samePath = (a: string, b: string): boolean => {
  const norm = (p: string) => {
    const resolved = path.resolve(p);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return norm(a) === norm(b);
};

async function isLinkedWorktree(worktreePath: string): Promise<boolean> {
  const dotGit = path.join(worktreePath, ".git");
  if (!existsSync(dotGit)) return false;
  try {
    if (!statSync(dotGit).isFile()) return false;
  } catch {
    return false;
  }
  const top = await gitWithin(worktreePath, WORKTREE_TIMEOUT_MS, ...FLAGS, "rev-parse", "--show-toplevel");
  if (top.exitCode !== 0 || !top.stdout.trim()) return false;
  try {
    return samePath(realpathSync.native(top.stdout.trim()), realpathSync.native(worktreePath));
  } catch {
    return false;
  }
}

async function isCleanWithIgnored(worktreePath: string): Promise<boolean> {
  const status = await gitWithin(worktreePath, WORKTREE_TIMEOUT_MS, ...FLAGS, "status", "--porcelain", "--ignored");
  return status.exitCode === 0 && status.stdout.trim() === "";
}

async function resetWorktree(repoRoot: string, slotPath: string, branch: string, baseBranch: string): Promise<boolean> {
  if (!(await isLinkedWorktree(slotPath))) return false;
  if ((await gitWithin(slotPath, WORKTREE_TIMEOUT_MS, ...FLAGS, "reset", "--hard")).exitCode !== 0) return false;
  if ((await gitWithin(slotPath, WORKTREE_TIMEOUT_MS, ...FLAGS, "clean", "-ffdx")).exitCode !== 0) return false;
  const checkoutArgs = (await exists(repoRoot, `refs/heads/${branch}`))
    ? ["checkout", "--force", branch]
    : ["checkout", "--force", "-b", branch, baseBranch];
  if ((await gitWithin(slotPath, WORKTREE_TIMEOUT_MS, ...FLAGS, ...checkoutArgs)).exitCode !== 0) return false;
  if ((await gitWithin(slotPath, WORKTREE_TIMEOUT_MS, ...FLAGS, "clean", "-ffdx")).exitCode !== 0) return false;
  if (!(await isCleanWithIgnored(slotPath))) return false;
  const head = await gitWithin(slotPath, WORKTREE_TIMEOUT_MS, "symbolic-ref", "--short", "-q", "HEAD");
  return head.exitCode === 0 && head.stdout.trim() === branch;
}

async function acquirePooledWorktree(repoRoot: string, branch: string, baseBranch: string, target: string): Promise<boolean> {
  for (let slot = takeIdleWorktree(repoRoot); slot !== undefined; slot = takeIdleWorktree(repoRoot)) {
    try {
      if (!existsSync(slot) || !(await resetWorktree(repoRoot, slot, branch, baseBranch))) {
        recordPoolDiscard(repoRoot);
        await destroyWorktree(repoRoot, slot);
        continue;
      }
      mkdirSync(path.dirname(target), { recursive: true });
      if (existsSync(target)) await destroyWorktree(repoRoot, target);
      const moved = await gitWithin(repoRoot, WORKTREE_TIMEOUT_MS, ...FLAGS, "worktree", "move", slot, target);
      if (moved.exitCode !== 0) {
        recordPoolDiscard(repoRoot);
        await destroyWorktree(repoRoot, slot);
        await destroyWorktree(repoRoot, target);
        continue;
      }
      recordPoolHit(repoRoot);
      return true;
    } catch {
      recordPoolDiscard(repoRoot);
      await destroyWorktree(repoRoot, slot);
      await destroyWorktree(repoRoot, target);
    }
  }
  return false;
}

async function parkWorktreeInPool(repoRoot: string, target: string): Promise<boolean> {
  await rm(sandboxGitConfigPath(repoRoot, target), { force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  if (!(await isLinkedWorktree(target))) return false;
  if ((await gitWithin(target, WORKTREE_TIMEOUT_MS, ...FLAGS, "reset", "--hard")).exitCode !== 0) return false;
  if ((await gitWithin(target, WORKTREE_TIMEOUT_MS, ...FLAGS, "clean", "-ffdx")).exitCode !== 0) return false;
  if ((await gitWithin(target, WORKTREE_TIMEOUT_MS, ...FLAGS, ...noHooksFlag(repoRoot), "checkout", "--detach", "--force", "HEAD")).exitCode !== 0) {
    return false;
  }
  if (!(await isCleanWithIgnored(target))) return false;
  const slotPath = allocatePoolSlotPath(repoRoot);
  if (existsSync(slotPath)) await destroyWorktree(repoRoot, slotPath);
  const moved = await gitWithin(repoRoot, WORKTREE_TIMEOUT_MS, ...FLAGS, "worktree", "move", target, slotPath);
  if (moved.exitCode !== 0) return false;
  returnIdleWorktree(repoRoot, slotPath);
  return true;
}

/**
 * Run `fn` with an active reusable worktree pool for `repoRoot`. Completed clean worktrees are parked and reused by
 * later tasks in the same session, and every remaining idle slot is destroyed when `fn` completes.
 */
export async function withWorktreePool<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
  openWorktreePool(repoRoot);
  try {
    return await fn();
  } finally {
    await withRepoLock(repoRoot, () => closeWorktreePool(repoRoot, destroyWorktree));
  }
}

/**
 * Create or reuse the worktree of `branch` where Sandcastle will look for it: on the existing local branch, or on a new
 * branch from `baseBranch`. Call inside the repo lock. Throws when git fails or takes longer than WORKTREE_TIMEOUT_MS.
 */
export async function prepareWorktree(repoRoot: string, branch: string, baseBranch: string): Promise<string> {
  const target = worktreePathFor(repoRoot, branch);
  const registered = (await gitWithin(repoRoot, WORKTREE_TIMEOUT_MS, "worktree", "list", "--porcelain")).stdout;
  const alreadyRegistered = registered.split("\n").some((l) => l.trim() === `branch refs/heads/${branch}`);
  if (alreadyRegistered) return target;
  if (isWorktreePoolActive(repoRoot) && (await acquirePooledWorktree(repoRoot, branch, baseBranch, target))) {
    return target;
  }
  const args = (await exists(repoRoot, `refs/heads/${branch}`)) ? [target, branch] : ["-b", branch, target, baseBranch];
  const add = await gitWithin(repoRoot, WORKTREE_TIMEOUT_MS, ...FLAGS, "worktree", "add", ...args);
  if (add.exitCode !== 0) {
    await destroyWorktree(repoRoot, target);
    throw new Error(`could not create the worktree for branch ${branch}`);
  }
  if (isWorktreePoolActive(repoRoot)) recordPoolMiss(repoRoot);
  return target;
}

/** Create the worktree with Turbo's own generous cap, then hand it to Sandcastle, which reuses it. Removes the worktree again when the sandbox cannot be created. */
export function createSandboxOnPreparedWorktree(repoRoot: string, branch: string, baseBranch: string): Promise<Sandbox> {
  return withRepoLock(repoRoot, async () => {
    const target = await prepareWorktree(repoRoot, branch, baseBranch);
    const gitConfig = prepareSandboxGitConfig(repoRoot, target);
    try {
      if (!isWorktreePoolActive(repoRoot)) {
        return await createSandbox({ branch, baseBranch, sandbox: noSandbox({ env: { GIT_CONFIG_GLOBAL: gitConfig } }), cwd: repoRoot });
      }
      const wt = await createWorktree({ cwd: repoRoot, branchStrategy: { type: "branch", branch, baseBranch } });
      const raw = await wt.createSandbox({ sandbox: noSandbox({ env: { GIT_CONFIG_GLOBAL: gitConfig } }) });
      let closed = false;
      const close = async () => {
        if (closed) return { preservedWorktreePath: undefined };
        closed = true;
        await raw.close();
        await rm(gitConfig, { force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
        const status = await gitWithin(target, WORKTREE_TIMEOUT_MS, ...FLAGS, "status", "--porcelain");
        if (status.exitCode !== 0 || status.stdout.trim() !== "") return { preservedWorktreePath: target };
        return { preservedWorktreePath: undefined };
      };
      return {
        ...raw,
        close,
        async [Symbol.asyncDispose]() {
          await close();
        },
      };
    } catch (e) {
      await destroyWorktree(repoRoot, target);
      throw e;
    }
  });
}

/**
 * Physically remove the worktree at `target`: unregistered, folder deleted (including Windows long paths past 260 chars),
 * sandbox gitconfig deleted, and worktree metadata pruned. Call inside the repo lock. Never throws; the branch is left alone.
 */
export async function destroyWorktree(repoRoot: string, target: string): Promise<void> {
  try {
    await gitWithin(repoRoot, WORKTREE_TIMEOUT_MS, ...FLAGS, "worktree", "remove", "--force", "--force", target);
    await rm(toLongPath(target), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    await rm(sandboxGitConfigPath(repoRoot, target), { force: true, maxRetries: 5, retryDelay: 200 });
    await gitWithin(repoRoot, WORKTREE_TIMEOUT_MS, "worktree", "prune");
  } catch {}
}

/**
 * Release the worktree at `target`: when a pool is active for `repoRoot` and `target` is managed under `.sandcastle/worktrees/`,
 * reset, detach, and park it in the idle pool (destroying it instead if parking fails). Otherwise physically remove it.
 * Call inside the repo lock. Never throws; the branch is left alone.
 */
export async function removeWorktree(repoRoot: string, target: string): Promise<void> {
  if (isWorktreePoolActive(repoRoot) && isPooledWorktreePath(repoRoot, target)) {
    try {
      if (await parkWorktreeInPool(repoRoot, target)) return;
    } catch {}
    recordPoolDiscard(repoRoot);
  }
  await destroyWorktree(repoRoot, target);
}
