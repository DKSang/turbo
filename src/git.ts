import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const SHA_RE = /^[0-9a-f]{40}$/i;

export interface GitResult {
  stdout: string;
  exitCode: number;
}

export interface GitPaths {
  gitDir: string;
  commonDir: string;
  isLinkedWorktree: boolean;
}

/** Resolve `.git` metadata paths (`gitDir`, `commonDir`, and linked-worktree flag) for `dir`, or `undefined` when absent. */
export function resolveGitPaths(dir: string): GitPaths | undefined {
  const dotGit = path.join(dir, ".git");
  try {
    const st = statSync(dotGit);
    if (st.isDirectory()) return { gitDir: dotGit, commonDir: dotGit, isLinkedWorktree: false };
    if (!st.isFile()) return undefined;
    const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
    if (!match) return undefined;
    const gitDir = path.resolve(dir, match[1]!.trim());
    const commonFile = path.join(gitDir, "commondir");
    const commonDir = existsSync(commonFile) ? path.resolve(gitDir, readFileSync(commonFile, "utf8").trim()) : gitDir;
    return { gitDir, commonDir, isLinkedWorktree: true };
  } catch {
    return undefined;
  }
}

function readPackedRef(commonDir: string, ref: string): string | undefined {
  const packed = path.join(commonDir, "packed-refs");
  if (!existsSync(packed)) return undefined;
  try {
    for (const line of readFileSync(packed, "utf8").split(/\r?\n/)) {
      if (!line || line.startsWith("#") || line.startsWith("^")) continue;
      const space = line.indexOf(" ");
      if (space !== -1 && line.slice(space + 1).trim() === ref) {
        const sha = line.slice(0, space).trim();
        return SHA_RE.test(sha) ? sha : undefined;
      }
    }
  } catch {}
  return undefined;
}

/** Read a 40-hex SHA for `ref` from loose ref files or `packed-refs` inside `commonDir`. */
export function readRefSha(commonDir: string, ref: string): string | undefined {
  const loosePath = path.join(commonDir, ...ref.split("/"));
  if (existsSync(loosePath)) {
    try {
      const sha = readFileSync(loosePath, "utf8").trim();
      return SHA_RE.test(sha) ? sha : undefined;
    } catch {
      return undefined;
    }
  }
  return readPackedRef(commonDir, ref);
}

/** Synchronously resolve the 40-hex `HEAD` commit SHA from `.git` metadata when stored in standard files format. */
export function readHeadShaSync(dir: string): string | undefined {
  const paths = resolveGitPaths(dir);
  if (!paths) return undefined;
  try {
    const head = readFileSync(path.join(paths.gitDir, "HEAD"), "utf8").trim();
    if (SHA_RE.test(head)) return head;
    const refMatch = /^ref:\s*(.+)$/.exec(head);
    if (!refMatch) return undefined;
    return readRefSha(paths.commonDir, refMatch[1]!.trim());
  } catch {
    return undefined;
  }
}

/** Resolve the `HEAD` commit SHA in `cwd`, falling back to `git rev-parse --verify -q HEAD`. */
export async function resolveHeadSha(cwd: string): Promise<string | undefined> {
  return readHeadShaSync(cwd) ?? ((await git(cwd, "rev-parse", "--verify", "-q", "HEAD")).stdout.trim() || undefined);
}

/** Check whether `ref` exists in `repoRoot`, using `.git` metadata when safe and falling back to `git show-ref`. */
export async function refExists(repoRoot: string, ref: string, timeoutMs = 0): Promise<boolean> {
  const paths = resolveGitPaths(repoRoot);
  if (!paths || existsSync(path.join(paths.commonDir, "reftable"))) {
    return (await gitWithin(repoRoot, timeoutMs, "show-ref", "--verify", "--quiet", ref)).exitCode === 0;
  }
  const loosePath = path.join(paths.commonDir, ...ref.split("/"));
  if (existsSync(loosePath)) {
    if (readRefSha(paths.commonDir, ref)) return true;
    return (await gitWithin(repoRoot, timeoutMs, "show-ref", "--verify", "--quiet", ref)).exitCode === 0;
  }
  return readPackedRef(paths.commonDir, ref) !== undefined;
}

/** Append missing ignore entries to `<commonDir>/info/exclude` without duplicating existing lines. */
export function ensureGitExclude(commonDir: string, entries: string[]): void {
  const infoDir = path.join(commonDir, "info");
  mkdirSync(infoDir, { recursive: true });
  const excludeFile = path.join(infoDir, "exclude");
  const existing = existsSync(excludeFile) ? readFileSync(excludeFile, "utf8") : "";
  const have = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
  const missing = entries.filter((e) => !have.has(e));
  if (missing.length === 0) return;
  const lead = existing === "" || existing.endsWith("\n") ? "" : "\n";
  appendFileSync(excludeFile, `${lead}${missing.join("\n")}\n`);
}

/** Check whether `GIT_CONFIG_GLOBAL` declares a non-empty `[user] email` entry. */
export function hasHostGitEmail(): boolean {
  const cfg = process.env.GIT_CONFIG_GLOBAL;
  if (!cfg || !existsSync(cfg)) return false;
  try {
    let inUserSection = false;
    let email = "";
    for (const rawLine of readFileSync(cfg, "utf8").split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
      if (line.startsWith("[")) {
        inUserSection = /^\[\s*user\s*\]$/i.test(line);
        continue;
      }
      if (!inUserSection) continue;
      const entry = /^email\s*=\s*(.*)$/i.exec(line);
      if (!entry) continue;
      email = entry[1]!.replace(/\s*[#;].*$/, "").trim().replace(/^"(.*)"$/, "$1").trim();
    }
    return email !== "";
  } catch {
    return false;
  }
}

/** Run git in `cwd`. Non-zero exit resolves with the exit code; only a failure to spawn rejects. */
export async function git(cwd: string, ...args: string[]): Promise<GitResult> {
  return gitWithin(cwd, 0, ...args);
}

/** Like `git`, but kills git and rejects when it runs longer than `timeoutMs` (0 means no limit). */
export async function gitWithin(cwd: string, timeoutMs: number, ...args: string[]): Promise<GitResult> {
  try {
    const { stdout } = await execFileAsync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs });
    return { stdout, exitCode: 0 };
  } catch (e) {
    const err = e as { code?: unknown; stdout?: string; killed?: boolean };
    if (err.killed) throw new Error(`git ${args.slice(0, 2).join(" ")} timed out after ${timeoutMs}ms`);
    if (typeof err.code === "number") return { stdout: err.stdout ?? "", exitCode: err.code };
    throw e;
  }
}
