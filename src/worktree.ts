import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { createSandbox, type Sandbox } from "@ai-hero/sandcastle";
import { noSandbox } from "@ai-hero/sandcastle/sandboxes/no-sandbox";
import { gitWithin } from "./git.js";
import { withRepoLock } from "./lock.js";

/**
 * Sandcastle creates a task worktree inside a fixed 30 s cap, and `git worktree add` on a large repo (tens of thousands of
 * tracked files, Windows) takes longer. So Turbo creates the worktree itself, with a generous cap, at the path Sandcastle
 * would use; `createSandbox` then finds it and reuses it. Sandcastle's own removal has no cap, but it swallows failures,
 * so Turbo checks afterwards that nothing is left behind.
 */
export const WORKTREE_TIMEOUT_MS = 15 * 60 * 1000;

const LONG_PATHS = ["-c", "core.longpaths=true"];
const NO_UPSTREAM_TRACKING = ["-c", "branch.autoSetupMerge=false", "-c", "push.autoSetupRemote=false"];
const FLAGS = [...LONG_PATHS, ...NO_UPSTREAM_TRACKING];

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

/**
 * Create the worktree of `branch` where Sandcastle will look for it: on the existing local branch, or on a new branch from
 * `baseBranch`. Call inside the repo lock. Throws when git fails or takes longer than WORKTREE_TIMEOUT_MS.
 */
export async function prepareWorktree(repoRoot: string, branch: string, baseBranch: string): Promise<string> {
  const target = worktreePathFor(repoRoot, branch);
  const registered = (await gitWithin(repoRoot, WORKTREE_TIMEOUT_MS, "worktree", "list", "--porcelain")).stdout;
  const alreadyRegistered = registered.split("\n").some((l) => l.trim() === `branch refs/heads/${branch}`);
  if (alreadyRegistered) return target;
  const args = (await exists(repoRoot, `refs/heads/${branch}`)) ? [target, branch] : ["-b", branch, target, baseBranch];
  const add = await gitWithin(repoRoot, WORKTREE_TIMEOUT_MS, ...FLAGS, "worktree", "add", ...args);
  if (add.exitCode !== 0) {
    await removeWorktree(repoRoot, target);
    throw new Error(`could not create the worktree for branch ${branch}`);
  }
  return target;
}

/** Create the worktree with Turbo's own generous cap, then hand it to Sandcastle's `createSandbox`, which reuses it. Removes the worktree again when the sandbox cannot be created. */
export function createSandboxOnPreparedWorktree(repoRoot: string, branch: string, baseBranch: string): Promise<Sandbox> {
  return withRepoLock(repoRoot, async () => {
    const target = await prepareWorktree(repoRoot, branch, baseBranch);
    const gitConfig = prepareSandboxGitConfig(repoRoot, target);
    try {
      return await createSandbox({ branch, baseBranch, sandbox: noSandbox({ env: { GIT_CONFIG_GLOBAL: gitConfig } }), cwd: repoRoot });
    } catch (e) {
      await removeWorktree(repoRoot, target);
      throw e;
    }
  });
}

/**
 * Make sure the worktree at `target` is gone: unregistered, folder deleted, not locked. A no-op when Sandcastle already
 * removed it. Call inside the repo lock. Never throws; the branch is left alone.
 */
export async function removeWorktree(repoRoot: string, target: string): Promise<void> {
  try {
    await gitWithin(repoRoot, WORKTREE_TIMEOUT_MS, ...FLAGS, "worktree", "remove", "--force", "--force", target);
    await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    await rm(sandboxGitConfigPath(repoRoot, target), { force: true, maxRetries: 5, retryDelay: 200 });
    await gitWithin(repoRoot, WORKTREE_TIMEOUT_MS, "worktree", "prune");
  } catch {}
}
