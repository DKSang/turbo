import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/** Status values Turbo itself writes. Only this module changes a task file. */
export type TurboStatus = "in-progress" | "handed-off" | "ready-for-human";

export const READY = "ready-for-agent";

export interface Task {
  /** `<feature>/<file name without .md>`, unique within a target repo. */
  id: string;
  feature: string;
  title: string;
  /** Absolute path of the task file. */
  path: string;
  /** Path relative to the target repo root, with forward slashes. */
  relPath: string;
  status: string | undefined;
  blockedBy: string[];
  /** Full file content as read from the host. */
  text: string;
}

const STATUS_LINE = /^(\*\*Status:\*\*[ \t]*)(.*?)[ \t]*$/m;
const BLOCKED_LINE = /^\*\*Blocked by:\*\*[ \t]*(.*?)[ \t]*$/m;
const TITLE_LINE = /^#[ \t]+(.+?)[ \t]*$/m;
const COMMENTS_HEADING = /^## Comments[ \t]*$/m;

export function parseTask(repoRoot: string, file: string, text: string): Task {
  const feature = path.basename(path.dirname(path.dirname(file)));
  const slug = path.basename(file, ".md");
  const blocked = BLOCKED_LINE.exec(text)?.[1] ?? "";
  return {
    id: `${feature}/${slug}`,
    feature,
    title: TITLE_LINE.exec(text)?.[1] ?? slug,
    path: file,
    relPath: path.relative(repoRoot, file).split(path.sep).join("/"),
    status: STATUS_LINE.exec(text)?.[2] || undefined,
    blockedBy: blocked.split(/[\s,]+/).filter((t) => t && !/^(none|-)$/i.test(t)),
    text,
  };
}

/** Every `.scratch/<feature>/issues/*.md` file in the target repo, in path order. */
export function loadTasks(repoRoot: string): Task[] {
  const scratch = path.join(repoRoot, ".scratch");
  if (!existsSync(scratch)) return [];
  const tasks: Task[] = [];
  for (const feature of readdirSync(scratch, { withFileTypes: true }).filter((d) => d.isDirectory())) {
    const issues = path.join(scratch, feature.name, "issues");
    if (!existsSync(issues)) continue;
    for (const f of readdirSync(issues).filter((n) => n.endsWith(".md")).sort()) {
      const file = path.join(issues, f);
      tasks.push(parseTask(repoRoot, file, readFileSync(file, "utf8")));
    }
  }
  return tasks;
}

export function selectReady(tasks: Task[]): Task[] {
  return tasks.filter((t) => t.status === READY);
}

/** Rewrite only the `**Status:**` line of the task file. Everything else stays byte for byte. */
export function setStatus(task: Task, status: TurboStatus): void {
  const text = readFileSync(task.path, "utf8");
  if (!STATUS_LINE.test(text)) throw new Error(`No **Status:** line in ${task.relPath}`);
  writeFileSync(task.path, text.replace(STATUS_LINE, (_m, head: string) => head + status));
}

/** Append `- YYYY-MM-DD: <note>` under the `## Comments` heading (created at the end if missing). */
export function appendComment(task: Task, note: string, date: Date = new Date()): void {
  const original = readFileSync(task.path, "utf8");
  const eol = original.includes("\r\n") ? "\r\n" : "\n";
  let text = original.replace(/\s+$/, "");
  if (!COMMENTS_HEADING.test(text)) text += `${eol}${eol}## Comments`;
  const lastLine = text.split(/\r?\n/).at(-1) ?? "";
  if (COMMENTS_HEADING.test(lastLine)) text += eol;
  text += `${eol}- ${date.toISOString().slice(0, 10)}: ${note.replace(/\s*\r?\n\s*/g, " ")}${eol}`;
  writeFileSync(task.path, text);
}
