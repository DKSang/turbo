import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { ensureGitExclude, git, readRefSha, resolveGitPaths } from "./git.js";

export class PreflightError extends Error {}

export interface TargetRepo {
  /** Real, long-form path of the repository root. */
  root: string;
  /** The branch checked out at start (or the commit when detached): where task branches fork from. */
  baseBranch: string;
}

function fastInspectGitRoot(realTarget: string): TargetRepo | undefined {
  const paths = resolveGitPaths(realTarget);
  if (!paths || paths.isLinkedWorktree) return undefined;
  if (existsSync(path.join(paths.commonDir, "reftable"))) return undefined;
  try {
    const head = readFileSync(path.join(paths.gitDir, "HEAD"), "utf8").trim();
    const refMatch = /^ref:\s*(refs\/heads\/(.+))$/.exec(head);
    if (!refMatch) return undefined;
    const sha = readRefSha(paths.commonDir, refMatch[1]!);
    if (!sha) return undefined;
    const looseObject = path.join(paths.commonDir, "objects", sha.slice(0, 2), sha.slice(2));
    if (!existsSync(looseObject)) return undefined;
    return { root: realTarget, baseBranch: refMatch[2]! };
  } catch {
    return undefined;
  }
}

export async function inspectTarget(targetPath: string): Promise<TargetRepo> {
  if (!existsSync(targetPath)) throw new PreflightError(`Target path does not exist: ${targetPath}`);
  const realTarget = realpathSync.native(targetPath);
  const fast = fastInspectGitRoot(realTarget);
  if (fast) return fast;
  const top = await git(realTarget, "rev-parse", "--show-toplevel");
  if (top.exitCode !== 0) throw new PreflightError(`Not a git repository: ${targetPath}`);
  const root = realpathSync.native(top.stdout.trim());
  if ((await git(root, "rev-parse", "--verify", "-q", "HEAD^{commit}")).exitCode !== 0) {
    throw new PreflightError(`Target repository has no commits: ${root}`);
  }
  const branch = await git(root, "symbolic-ref", "--short", "-q", "HEAD");
  const baseBranch = branch.exitCode === 0 ? branch.stdout.trim() : (await git(root, "rev-parse", "HEAD")).stdout.trim();
  return { root, baseBranch };
}

/** Add entries to the repo's `.git/info/exclude` so Turbo's folders never show up in the user's working tree. */
export async function ensureExcluded(root: string, entries: string[]): Promise<void> {
  const paths = resolveGitPaths(root);
  if (paths) {
    ensureGitExclude(paths.commonDir, entries);
    return;
  }
  const rel = (await git(root, "rev-parse", "--git-common-dir")).stdout.trim();
  if (rel) ensureGitExclude(path.resolve(root, rel), entries);
}
