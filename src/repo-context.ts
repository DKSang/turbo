import { existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { git } from "./git.js";
import { changedFilesBetween } from "./guardrail.js";

const DEFAULT_MAX_BYTES = 2048;
const MAX_COMMIT_LINE_CHARS = 100;
const INITIAL_TOP_LIMIT = 60;
const INITIAL_COMMIT_LIMIT = 25;
const INITIAL_FILE_LIMIT = 80;

const EXCLUDED_TOP_LEVEL = new Set([".git", ".agents", ".sandcastle", ".turbo", ".scratch"]);

const INSTRUCTION_CANDIDATES = [
  "AGENTS.md",
  "CLAUDE.md",
  ".claude/CLAUDE.md",
  "README.md",
  "GLOSSARY.md",
  "docs/adr/",
] as const;

/** Options for building a compact host-side repository context snapshot. */
export interface RepoContextOptions {
  worktreePath: string;
  branch: string;
  baseBranch: string;
  baseCommit?: string;
  includeDiff?: boolean;
  maxBytes?: number;
}

function isExcludedTopLevel(name: string): boolean {
  if (EXCLUDED_TOP_LEVEL.has(name)) return true;
  return /^\.env(\.|$)/i.test(name);
}

function readTopLevelEntries(worktreePath: string): string[] {
  try {
    return readdirSync(worktreePath, { withFileTypes: true })
      .filter((entry) => !isExcludedTopLevel(entry.name))
      .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

function detectInstructionFiles(worktreePath: string): { present: string[]; absent: string[] } {
  const present: string[] = [];
  const absent: string[] = [];
  for (const rel of INSTRUCTION_CANDIDATES) {
    const cleanRel = rel.endsWith("/") ? rel.slice(0, -1) : rel;
    if (existsSync(path.join(worktreePath, cleanRel))) present.push(rel);
    else absent.push(rel);
  }
  return { present, absent };
}

function isExistingExecutable(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch (e) {
    if (process.platform === "win32" && (e as NodeJS.ErrnoException).code === "EACCES") {
      try {
        return lstatSync(filePath).isSymbolicLink();
      } catch {
        return false;
      }
    }
    return false;
  }
}

function candidateFilenames(names: readonly string[]): string[] {
  if (process.platform !== "win32") return [...names];
  const exts = [".exe", ".cmd", ".bat", ""];
  const out: string[] = [];
  for (const name of names) {
    for (const ext of exts) out.push(`${name}${ext}`);
  }
  return out;
}

function detectTool(worktreePath: string, names: readonly string[], fallbackPath?: string): string {
  const localDirs =
    process.platform === "win32"
      ? [path.join(".venv", "Scripts"), path.join(".venv", "bin")]
      : [path.join(".venv", "bin"), path.join(".venv", "Scripts")];
  const candidates = candidateFilenames(names);
  for (const relDir of localDirs) {
    for (const file of candidates) {
      const rel = path.join(relDir, file);
      if (isExistingExecutable(path.join(worktreePath, rel))) return rel.replaceAll("\\", "/");
    }
  }
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    for (const file of candidates) {
      const full = path.join(dir, file);
      if (isExistingExecutable(full)) return full.replaceAll("\\", "/");
    }
  }
  if (fallbackPath && isExistingExecutable(fallbackPath)) return fallbackPath.replaceAll("\\", "/");
  return "not found";
}

function formatInlineList(items: readonly string[], limit: number): string {
  if (items.length === 0) return "none";
  if (limit <= 0) return `... (+${items.length} more)`;
  if (items.length <= limit) return items.join(", ");
  return `${items.slice(0, limit).join(", ")}, ... (+${items.length - limit} more)`;
}

function formatCommitSection(commits: readonly string[], limit: number): string[] {
  if (commits.length === 0) return ["Commits since base: none"];
  if (limit <= 0) return [`Commits since base: ... (+${commits.length} more)`];
  const shown = commits.slice(0, limit).map((line) => `  - ${line}`);
  if (commits.length > limit) shown.push(`  - ... (+${commits.length - limit} more)`);
  return ["Commits since base:", ...shown];
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  if (maxBytes <= 3) return ".".repeat(Math.max(0, maxBytes));
  const target = maxBytes - 3;
  let end = 0;
  let bytes = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > target) break;
    bytes += chBytes;
    end += ch.length;
  }
  return `${text.slice(0, end)}...`;
}

function clipCommitLine(line: string): string {
  return line.length > MAX_COMMIT_LINE_CHARS ? `${line.slice(0, MAX_COMMIT_LINE_CHARS - 3)}...` : line;
}

async function readCommitsSinceBase(worktreePath: string, baseCommit: string): Promise<string[]> {
  try {
    const log = await git(worktreePath, "log", "--format=%h %s", `${baseCommit}..HEAD`);
    if (log.exitCode !== 0) return [];
    return log.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map(clipCommitLine);
  } catch {
    return [];
  }
}

/**
 * Build a compact, read-only repository context snapshot on the host (strictly capped at `maxBytes`, default 2048
 * UTF-8 bytes) so agents skip repetitive initial discovery commands.
 */
export async function buildRepoContextSnapshot(options: RepoContextOptions): Promise<string> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const topEntries = readTopLevelEntries(options.worktreePath);
  const { present, absent } = detectInstructionFiles(options.worktreePath);
  const tools = [
    `python=${detectTool(options.worktreePath, ["python", "python3"])}`,
    `node=${detectTool(options.worktreePath, ["node"], process.execPath)}`,
    `ruff=${detectTool(options.worktreePath, ["ruff"])}`,
  ].join(", ");

  const includeDiff = Boolean(options.includeDiff && options.baseCommit);
  const commits = includeDiff ? await readCommitsSinceBase(options.worktreePath, options.baseCommit!) : [];
  const changedFiles = includeDiff ? ((await changedFilesBetween(options.worktreePath, options.baseCommit!, "HEAD")) ?? []) : [];

  const limits = {
    top: Math.min(topEntries.length, INITIAL_TOP_LIMIT),
    commits: Math.min(commits.length, INITIAL_COMMIT_LIMIT),
    files: Math.min(changedFiles.length, INITIAL_FILE_LIMIT),
  };

  const render = (): string => {
    const lines = [
      `Branch: ${options.branch}`,
      `Base: ${options.baseBranch}${options.baseCommit ? ` @ ${options.baseCommit.slice(0, 12)}` : ""}`,
      `Top-level: ${formatInlineList(topEntries, limits.top)}`,
      `Instruction files present: ${present.length > 0 ? present.join(", ") : "none"}`,
      `Instruction files absent: ${absent.length > 0 ? absent.join(", ") : "none"}`,
      `Tools: ${tools}`,
    ];
    if (includeDiff) {
      lines.push(...formatCommitSection(commits, limits.commits));
      lines.push(`Changed files: ${formatInlineList(changedFiles, limits.files)}`);
    }
    return lines.join("\n");
  };

  let snapshot = render();
  while (Buffer.byteLength(snapshot, "utf8") > maxBytes) {
    if (limits.files > 0) limits.files--;
    else if (limits.commits > 0) limits.commits--;
    else if (limits.top > 0) limits.top--;
    else break;
    snapshot = render();
  }
  return truncateUtf8(snapshot, maxBytes);
}
