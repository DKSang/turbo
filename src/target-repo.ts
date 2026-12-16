import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { git } from "./git.js";

export class PreflightError extends Error {}

export interface TargetRepo {
  /** Real, long-form path of the repository root. */
  root: string;
  /** The branch checked out at start (or the commit when detached): where task branches fork from. */
  baseBranch: string;
}

function fastInspectGitRoot(realTarget: string): TargetRepo | undefined {
  const dotGit = path.join(realTarget, ".git");
  try {
    if (!statSync(dotGit).isDirectory()) return undefined;
    const head = readFileSync(path.join(dotGit, "HEAD"), "utf8").trim();
    const refMatch = /^ref:\s*(refs\/heads\/(.+))$/.exec(head);
    if (!refMatch) return undefined;
    const refRel = refMatch[1]!;
    const branch = refMatch[2]!;
    if (existsSync(path.join(dotGit, ...refRel.split("/")))) return { root: realTarget, baseBranch: branch };
    const packed = path.join(dotGit, "packed-refs");
    if (existsSync(packed)) {
      for (const line of readFileSync(packed, "utf8").split(/\r?\n/)) {
        if (!line || line.startsWith("#") || line.startsWith("^")) continue;
        const space = line.indexOf(" ");
        if (space !== -1 && line.slice(space + 1).trim() === refRel) return { root: realTarget, baseBranch: branch };
      }
    }
  } catch {}
  return undefined;
}

export async function inspectTarget(targetPath: string): Promise<TargetRepo> {
  if (!existsSync(targetPath)) throw new PreflightError(`Target path does not exist: ${targetPath}`);
  const realTarget = realpathSync.native(targetPath);
  const fast = fastInspectGitRoot(realTarget);
  if (fast) return fast;
  const top = await git(realTarget, "rev-parse", "--show-toplevel");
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
  let file: string | undefined;
  const dotGit = path.join(root, ".git");
  try {
    if (statSync(dotGit).isDirectory()) {
      const infoDir = path.join(dotGit, "info");
      mkdirSync(infoDir, { recursive: true });
      file = path.join(infoDir, "exclude");
    }
  } catch {}
  if (!file) {
    const rel = (await git(root, "rev-parse", "--git-path", "info/exclude")).stdout.trim();
    file = path.resolve(root, rel);
  }
  const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
  const have = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
  const missing = entries.filter((e) => !have.has(e));
  if (missing.length === 0) return;
  const lead = existing === "" || existing.endsWith("\n") ? "" : "\n";
  appendFileSync(file, `${lead}${missing.join("\n")}\n`);
}
