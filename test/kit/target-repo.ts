import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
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

export function taskText(t: TaskFixture): string {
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

function getBaseRepoTemplate(): string {
  if (baseRepoTemplate) return baseRepoTemplate;
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "turbo-template-")));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  writeFileSync(path.join(dir, "README.md"), "# Target\n");
  git("add", "-A");
  git("commit", "-q", "-m", "initial commit");
  writeFileSync(path.join(dir, ".git", "info", "exclude"), ".scratch/\n", { flag: "a" });
  baseRepoTemplate = dir;
  return dir;
}

/** Build a throwaway target repo in a temp dir: git init, one commit, `.scratch/` tasks (git-excluded). */
export function buildTargetRepo(tasks: TaskFixture[] = []): TargetRepo {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "turbo-target-")));
  cpSync(getBaseRepoTemplate(), root, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  for (const t of tasks) {
    const dir = path.join(root, ".scratch", t.feature, "issues");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, `${t.slug}.md`), taskText(t));
  }
  const taskPath = (feature: string, slug: string) => path.join(root, ".scratch", feature, "issues", `${slug}.md`);
  return { root, git, taskPath, readTask: (f, s) => readFileSync(taskPath(f, s), "utf8") };
}
