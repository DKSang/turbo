import { appendFileSync, existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { git } from "./git.js";

export class PreflightError extends Error {}

export interface TargetRepo {
  /** Real, long-form path of the repository root. */
  root: string;
  /** The branch checked out at start (or the commit when detached): where task branches fork from. */
  baseBranch: string;
}

export async function inspectTarget(targetPath: string): Promise<TargetRepo> {
  if (!existsSync(targetPath)) throw new PreflightError(`Target path does not exist: ${targetPath}`);
  const top = await git(realpathSync.native(targetPath), "rev-parse", "--show-toplevel");
  if (top.exitCode !== 0) throw new PreflightError(`Not a git repository: ${targetPath}`);
  const root = realpathSync.native(top.stdout.trim());
  if ((await git(root, "rev-parse", "--verify", "-q", "HEAD")).exitCode !== 0) {
    throw new PreflightError(`Target repository has no commits: ${root}`);
  }
  const branch = await git(root, "symbolic-ref", "--short", "-q", "HEAD");
  const baseBranch = branch.exitCode === 0 ? branch.stdout.trim() : (await git(root, "rev-parse", "HEAD")).stdout.trim();
  return { root, baseBranch };
}

/** Add entries to the repo's `.git/info/exclude` so Turbo's folders never show up in the user's working tree. */
export async function ensureExcluded(root: string, entries: string[]): Promise<void> {
  const rel = (await git(root, "rev-parse", "--git-path", "info/exclude")).stdout.trim();
  const file = path.resolve(root, rel);
  const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
  const have = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
  const missing = entries.filter((e) => !have.has(e));
  if (missing.length === 0) return;
  const lead = existing === "" || existing.endsWith("\n") ? "" : "\n";
  appendFileSync(file, `${lead}${missing.join("\n")}\n`);
}
