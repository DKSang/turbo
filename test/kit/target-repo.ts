import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export interface TaskFixture {
  feature: string;
  /** File name without extension, e.g. "01-add-greeting". */
  slug: string;
  status: string;
  title?: string;
  body?: string;
  blockedBy?: string;
  /** Use CRLF line endings. */
  crlf?: boolean;
}

export interface TargetRepo {
  root: string;
  git(...args: string[]): string;
  taskPath(feature: string, slug: string): string;
  readTask(feature: string, slug: string): string;
}

function taskText(t: TaskFixture): string {
  const lines = [
    `# ${t.title ?? t.slug}`,
    "",
    `**What to build:** ${t.body ?? "Add a greeting."}`,
    "",
    ...(t.blockedBy ? [`**Blocked by:** ${t.blockedBy}`, ""] : []),
    `**Status:** ${t.status}`,
    "",
    "- [ ] It works",
    "",
  ];
  return lines.join(t.crlf ? "\r\n" : "\n");
}

let baseRepoTemplate: string | undefined;
const trackedTempDirs = new Set<string>();
let exitHookRegistered = false;

function trackTempDir(dir: string): string {
  trackedTempDirs.add(dir);
  if (!exitHookRegistered) {
    exitHookRegistered = true;
    process.once("exit", () => {
      for (const d of trackedTempDirs) {
        try {
          rmSync(d, { recursive: true, force: true });
        } catch {}
      }
    });
  }
  return dir;
}

function getBaseRepoTemplate(): string {
  if (baseRepoTemplate) return baseRepoTemplate;
  const dir = trackTempDir(realpathSync.native(mkdtempSync(path.join(tmpdir(), "turbo-template-"))));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  writeFileSync(path.join(dir, "README.md"), "# Target\n");
  git("add", "-A");
  git("commit", "-q", "-m", "initial commit");
  writeFileSync(path.join(dir, ".git", "info", "exclude"), ".scratch/\n", { flag: "a" });
  baseRepoTemplate = dir;
  return dir;
}

function writeTasks(root: string, tasks: TaskFixture[]): void {
  for (const t of tasks) {
    const dir = path.join(root, ".scratch", t.feature, "issues");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, `${t.slug}.md`), taskText(t));
  }
}

/** Clone a pre-initialized template git repo into a fresh temp dir and write `.scratch/` tasks. */
export function cloneTargetRepo(templateRoot: string, tasks: TaskFixture[] = []): TargetRepo {
  const root = trackTempDir(realpathSync.native(mkdtempSync(path.join(tmpdir(), "turbo-target-"))));
  cpSync(templateRoot, root, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  writeTasks(root, tasks);
  const taskPath = (feature: string, slug: string) => path.join(root, ".scratch", feature, "issues", `${slug}.md`);
  return { root, git, taskPath, readTask: (f, s) => readFileSync(taskPath(f, s), "utf8") };
}

/** Build a throwaway target repo in a temp dir: git init, one commit, `.scratch/` tasks (git-excluded). */
export function buildTargetRepo(tasks: TaskFixture[] = []): TargetRepo {
  return cloneTargetRepo(getBaseRepoTemplate(), tasks);
}
