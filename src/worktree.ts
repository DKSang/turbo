import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { createWorktree, type Sandbox } from "@ai-hero/sandcastle";
import { noSandbox } from "@ai-hero/sandcastle/sandboxes/no-sandbox";
import { gitWithin } from "./git.js";

const WORKTREE_TIMEOUT_MS = 15 * 60 * 1000;
const LONG_PATHS = ["-c", "core.longpaths=true"];
const NO_UPSTREAM_TRACKING = ["-c", "branch.autoSetupMerge=false", "-c", "push.autoSetupRemote=false"];
const FLAGS = [...LONG_PATHS, ...NO_UPSTREAM_TRACKING];

const noHooksFlag = (repoRoot: string): string[] => ["-c", `core.hooksPath=${path.join(repoRoot, ".sandcastle", "no-hooks")}`];

export interface WorktreePoolStats {
  hits: number;
  misses: number;
  returned: number;
  discarded: number;
  idle: number;
}

interface AcquireWorktreeOptions {
  branch: string;
  baseBranch: string;
  deleteBranchOnRelease?: boolean;
}

interface WorktreeLease {
  readonly branch: string;
  readonly worktreePath: string;
  readonly sandbox: Sandbox;
  release(): Promise<void>;
}

export interface WorktreeLeaseManager {
  /** Acquire a serialized, sandboxed worktree lease for `options.branch` from `options.baseBranch`. */
  acquire(options: AcquireWorktreeOptions): Promise<WorktreeLease>;
  /** Snapshot of pool counters for this lease manager. */
  stats(): WorktreePoolStats;
  /** Destroy every remaining idle parked slot and close this manager. Idempotent. */
  close(): Promise<void>;
}

/** Convert an absolute Windows path to extended-length form (`\\?\...`) so deep deletions past 260 chars succeed. */
export function toLongPath(target: string): string {
  if (process.platform !== "win32") return target;
  const resolved = path.resolve(target);
  if (resolved.startsWith("\\\\?\\")) return resolved;
  if (resolved.startsWith("\\\\")) return `\\\\?\\UNC\\${resolved.slice(2)}`;
  return `\\\\?\\${resolved}`;
}

const normalizePath = (p: string): string => {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
};

const samePath = (a: string, b: string): boolean => normalizePath(a) === normalizePath(b);

function isPooledWorktreePath(repoRoot: string, target: string): boolean {
  const root = normalizePath(path.join(repoRoot, ".sandcastle", "worktrees"));
  return normalizePath(target).startsWith(root + path.sep);
}

function worktreePathFor(repoRoot: string, branch: string): string {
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
  const content = readFileSync(file, "utf8");
  const hasName = /^\s*name\s*=/m.test(content);
  const hasEmail = /^\s*email\s*=/m.test(content);
  if (!hasName || !hasEmail) {
    const lead = content === "" || content.endsWith("\n") ? "" : "\n";
    const lines = ["[user]"];
    if (!hasName) lines.push("\tname = Turbo");
    if (!hasEmail) lines.push("\temail = turbo@localhost");
    appendFileSync(file, `${lead}${lines.join("\n")}\n`, "utf8");
  }
  return file;
}

function resolveCommonGitDir(repoRoot: string): string | undefined {
  const dotGit = path.join(repoRoot, ".git");
  try {
    const st = statSync(dotGit);
    if (st.isDirectory()) return dotGit;
    if (!st.isFile()) return undefined;
    const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
    if (!match) return undefined;
    const gitDir = path.resolve(repoRoot, match[1]!.trim());
    const commonFile = path.join(gitDir, "commondir");
    if (existsSync(commonFile)) return path.resolve(gitDir, readFileSync(commonFile, "utf8").trim());
    return gitDir;
  } catch {
    return undefined;
  }
}

function resolveWorktreeGitDir(worktreePath: string): string | undefined {
  const dotGit = path.join(worktreePath, ".git");
  try {
    if (!statSync(dotGit).isFile()) return undefined;
    const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
    if (!match) return undefined;
    return path.resolve(worktreePath, match[1]!.trim());
  } catch {
    return undefined;
  }
}

async function refExists(repoRoot: string, ref: string): Promise<boolean> {
  const gitDir = resolveCommonGitDir(repoRoot);
  if (!gitDir) {
    return (await gitWithin(repoRoot, WORKTREE_TIMEOUT_MS, "show-ref", "--verify", "--quiet", ref)).exitCode === 0;
  }
  if (existsSync(path.join(gitDir, ...ref.split("/")))) return true;
  const packedRefs = path.join(gitDir, "packed-refs");
  if (!existsSync(packedRefs)) return false;
  try {
    const content = readFileSync(packedRefs, "utf8");
    for (const line of content.split(/\r?\n/)) {
      if (!line || line.startsWith("#") || line.startsWith("^")) continue;
      const space = line.indexOf(" ");
      if (space !== -1 && line.slice(space + 1).trim() === ref) return true;
    }
  } catch {}
  return false;
}

function isBranchRegisteredInWorktree(repoRoot: string, branch: string): boolean {
  const gitDir = resolveCommonGitDir(repoRoot);
  if (!gitDir) return false;
  const expected = `ref: refs/heads/${branch}`;
  try {
    if (readFileSync(path.join(gitDir, "HEAD"), "utf8").trim() === expected) return true;
  } catch {}
  const worktreesDir = path.join(gitDir, "worktrees");
  if (!existsSync(worktreesDir)) return false;
  try {
    for (const entry of readdirSync(worktreesDir)) {
      try {
        if (readFileSync(path.join(worktreesDir, entry, "HEAD"), "utf8").trim() === expected) return true;
      } catch {}
    }
  } catch {}
  return false;
}

function isLinkedWorktree(worktreePath: string): boolean {
  const dotGit = path.join(worktreePath, ".git");
  const gitDir = resolveWorktreeGitDir(worktreePath);
  if (!gitDir) return false;
  try {
    if (!statSync(gitDir).isDirectory()) return false;
    const backRef = path.join(gitDir, "gitdir");
    if (!existsSync(backRef)) return false;
    const recordedDotGit = path.resolve(gitDir, readFileSync(backRef, "utf8").trim());
    return samePath(realpathSync.native(recordedDotGit), realpathSync.native(dotGit));
  } catch {
    return false;
  }
}

async function isCleanWithIgnored(worktreePath: string): Promise<boolean> {
  const status = await gitWithin(worktreePath, WORKTREE_TIMEOUT_MS, ...FLAGS, "status", "--porcelain", "--ignored");
  return status.exitCode === 0 && status.stdout.trim() === "";
}

async function destroyWorktree(repoRoot: string, target: string): Promise<void> {
  try {
    const removed = await gitWithin(repoRoot, WORKTREE_TIMEOUT_MS, ...FLAGS, "worktree", "remove", "--force", "--force", target);
    const longTarget = toLongPath(target);
    if (existsSync(longTarget)) await rm(longTarget, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    const cfgPath = sandboxGitConfigPath(repoRoot, target);
    if (existsSync(cfgPath)) await rm(cfgPath, { force: true, maxRetries: 5, retryDelay: 200 });
    if (removed.exitCode !== 0) await gitWithin(repoRoot, WORKTREE_TIMEOUT_MS, "worktree", "prune");
  } catch {}
}

async function resetWorktree(repoRoot: string, slotPath: string, branch: string, baseBranch: string): Promise<boolean> {
  if (!isLinkedWorktree(slotPath)) return false;
  const checkoutArgs = (await refExists(repoRoot, `refs/heads/${branch}`))
    ? ["checkout", "--force", branch]
    : ["checkout", "--force", "-b", branch, baseBranch];
  if ((await gitWithin(slotPath, WORKTREE_TIMEOUT_MS, ...FLAGS, ...checkoutArgs)).exitCode !== 0) return false;
  if ((await gitWithin(slotPath, WORKTREE_TIMEOUT_MS, ...FLAGS, "clean", "-ffdx")).exitCode !== 0) return false;
  if (!(await isCleanWithIgnored(slotPath))) return false;
  const gitDir = resolveWorktreeGitDir(slotPath);
  if (gitDir) {
    try {
      return readFileSync(path.join(gitDir, "HEAD"), "utf8").trim() === `ref: refs/heads/${branch}`;
    } catch {}
  }
  const head = await gitWithin(slotPath, WORKTREE_TIMEOUT_MS, "symbolic-ref", "--short", "-q", "HEAD");
  return head.exitCode === 0 && head.stdout.trim() === branch;
}

/**
 * Physically remove a standalone worktree at `target`: unregistered, folder deleted (including Windows long paths past
 * 260 chars), sandbox gitconfig deleted, and worktree metadata pruned. Never throws; the branch is left alone.
 */
export async function removeWorktree(repoRoot: string, target: string): Promise<void> {
  await destroyWorktree(repoRoot, target);
}

interface WorktreeLeaseManagerOptions {
  pool?: boolean;
}

/**
 * Create a run-scoped worktree lease manager for `repoRoot`. Serializes `.git` worktree operations, prepares sandbox
 * gitconfigs with identity fallback, preserves dirty worktrees on release, parks clean worktrees for reuse within this
 * run, and destroys idle slots on `close()`.
 */
export function createWorktreeLeaseManager(repoRoot: string, options: WorktreeLeaseManagerOptions = {}): WorktreeLeaseManager {
  const poolEnabled = options.pool ?? true;
  let lockTail: Promise<unknown> = Promise.resolve();
  const idle: string[] = [];
  let nextSlot = 0;
  let closed = false;
  const counters: WorktreePoolStats = { hits: 0, misses: 0, returned: 0, discarded: 0, idle: 0 };

  function withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = lockTail.then(fn, fn);
    lockTail = run.catch(() => {});
    return run;
  }

  async function acquirePooledWorktree(branch: string, baseBranch: string, target: string): Promise<boolean> {
    while (idle.length > 0) {
      const slot = idle.pop()!;
      counters.idle = idle.length;
      try {
        if (!existsSync(slot) || !(await resetWorktree(repoRoot, slot, branch, baseBranch))) {
          counters.discarded += 1;
          await destroyWorktree(repoRoot, slot);
          continue;
        }
        mkdirSync(path.dirname(target), { recursive: true });
        if (existsSync(target)) await destroyWorktree(repoRoot, target);
        const moved = await gitWithin(repoRoot, WORKTREE_TIMEOUT_MS, ...FLAGS, "worktree", "move", slot, target);
        if (moved.exitCode !== 0) {
          counters.discarded += 1;
          await destroyWorktree(repoRoot, slot);
          await destroyWorktree(repoRoot, target);
          continue;
        }
        counters.hits += 1;
        return true;
      } catch {
        counters.discarded += 1;
        await destroyWorktree(repoRoot, slot);
        await destroyWorktree(repoRoot, target);
      }
    }
    return false;
  }

  async function prepareWorktree(branch: string, baseBranch: string): Promise<string> {
    const target = worktreePathFor(repoRoot, branch);
    if (isBranchRegisteredInWorktree(repoRoot, branch)) return target;
    if (await acquirePooledWorktree(branch, baseBranch, target)) return target;
    const args = (await refExists(repoRoot, `refs/heads/${branch}`)) ? [target, branch] : ["-b", branch, target, baseBranch];
    const add = await gitWithin(repoRoot, WORKTREE_TIMEOUT_MS, ...FLAGS, "worktree", "add", ...args);
    if (add.exitCode !== 0) {
      await destroyWorktree(repoRoot, target);
      throw new Error(`could not create the worktree for branch ${branch}`);
    }
    counters.misses += 1;
    return target;
  }

  async function parkWorktree(target: string): Promise<boolean> {
    await rm(sandboxGitConfigPath(repoRoot, target), { force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
    if (!isLinkedWorktree(target)) return false;
    if ((await gitWithin(target, WORKTREE_TIMEOUT_MS, ...FLAGS, "clean", "-ffdx")).exitCode !== 0) return false;
    if ((await gitWithin(target, WORKTREE_TIMEOUT_MS, ...FLAGS, ...noHooksFlag(repoRoot), "checkout", "--detach", "--force", "HEAD")).exitCode !== 0) {
      return false;
    }
    if (!(await isCleanWithIgnored(target))) return false;
    const slotPath = path.join(repoRoot, ".sandcastle", "worktrees", `__pool-${++nextSlot}`);
    if (existsSync(slotPath)) await destroyWorktree(repoRoot, slotPath);
    const moved = await gitWithin(repoRoot, WORKTREE_TIMEOUT_MS, ...FLAGS, "worktree", "move", target, slotPath);
    if (moved.exitCode !== 0) return false;
    idle.push(slotPath);
    counters.returned += 1;
    counters.idle = idle.length;
    return true;
  }

  async function acquire({ branch, baseBranch, deleteBranchOnRelease = false }: AcquireWorktreeOptions): Promise<WorktreeLease> {
    return withLock(async () => {
      if (closed) throw new Error("worktree lease manager is closed");
      const target = await prepareWorktree(branch, baseBranch);
      const gitConfig = prepareSandboxGitConfig(repoRoot, target);
      try {
        const wt = await createWorktree({ cwd: repoRoot, branchStrategy: { type: "branch", branch, baseBranch } });
        const sandbox = await wt.createSandbox({ sandbox: noSandbox({ env: { GIT_CONFIG_GLOBAL: gitConfig } }) });
        const worktreePath = sandbox.worktreePath || target;
        let released = false;

        const release = async (): Promise<void> => {
          if (released) return;
          released = true;
          await withLock(async () => {
            try {
              await sandbox.close();
            } finally {
              await rm(gitConfig, { force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
            }
            const status = await gitWithin(worktreePath, WORKTREE_TIMEOUT_MS, ...FLAGS, "status", "--porcelain");
            const dirty = status.exitCode !== 0 || status.stdout.trim() !== "";
            if (dirty) return;
            let parked = false;
            if (poolEnabled && !closed && isPooledWorktreePath(repoRoot, worktreePath)) {
              try {
                parked = await parkWorktree(worktreePath);
              } catch {}
              if (!parked) counters.discarded += 1;
            }
            if (!parked) await destroyWorktree(repoRoot, worktreePath);
            if (deleteBranchOnRelease) {
              await gitWithin(repoRoot, WORKTREE_TIMEOUT_MS, "branch", "-D", branch);
            }
          });
        };

        return { branch, worktreePath, sandbox, release };
      } catch (e) {
        await destroyWorktree(repoRoot, target);
        throw e;
      }
    });
  }

  const stats = (): WorktreePoolStats => ({ ...counters, idle: idle.length });

  const close = async (): Promise<void> => {
    await withLock(async () => {
      if (closed) return;
      closed = true;
      const slots = idle.splice(0);
      counters.idle = 0;
      for (const slot of slots) await destroyWorktree(repoRoot, slot);
    });
  };

  return { acquire, stats, close };
}
