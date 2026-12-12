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

/**
 * What Turbo last read or wrote for each task file. Turbo rewrites from this copy, never from the disk, so an agent
 * that edits the task file behind Turbo's back cannot change the status or damage the task: its edit is replaced
 * by Turbo's next write.
 */
const known = new WeakMap<Task, string>();

const knownText = (task: Task): string => known.get(task) ?? readFileSync(task.path, "utf8");

function write(task: Task, text: string): void {
  writeFileSync(task.path, text);
  known.set(task, text);
}

export function parseTask(repoRoot: string, file: string, text: string): Task {
  const feature = path.basename(path.dirname(path.dirname(file)));
  const slug = path.basename(file, ".md");
  const blocked = BLOCKED_LINE.exec(text)?.[1] ?? "";
  const task: Task = {
    id: `${feature}/${slug}`,
    feature,
    title: TITLE_LINE.exec(text)?.[1] ?? slug,
    path: file,
    relPath: path.relative(repoRoot, file).split(path.sep).join("/"),
    status: STATUS_LINE.exec(text)?.[2] || undefined,
    blockedBy: blocked.split(/[\s,]+/).filter((t) => t && !/^(none|-)$/i.test(t)),
    text,
  };
  known.set(task, text);
  return task;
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

/** Rewrite only the `**Status:**` line of the task file. Everything else stays byte for byte (as Turbo last saw it). */
export function setStatus(task: Task, status: TurboStatus): void {
  const text = knownText(task);
  if (!STATUS_LINE.test(text)) throw new Error(`No **Status:** line in ${task.relPath}`);
  write(task, text.replace(STATUS_LINE, (_m, head: string) => head + status));
}

/** Append `- YYYY-MM-DD: <note>` under the `## Comments` heading (created at the end if missing). */
export function appendComment(task: Task, note: string, date: Date = new Date()): void {
  const original = knownText(task);
  const eol = original.includes("\r\n") ? "\r\n" : "\n";
  let text = original.replace(/\s+$/, "");
  if (!COMMENTS_HEADING.test(text)) text += `${eol}${eol}## Comments`;
  const lastLine = text.split(/\r?\n/).at(-1) ?? "";
  if (COMMENTS_HEADING.test(lastLine)) text += eol;
  text += `${eol}- ${date.toISOString().slice(0, 10)}: ${note.replace(/\s*\r?\n\s*/g, " ")}${eol}`;
  write(task, text);
}

/**
 * The tasks a task's `Blocked by:` line names. An entry matches a task id (`feature/01-name`), a file name (`01-name`,
 * with or without `.md`) or its number prefix (`01`, `#01`), among the tasks of the same feature. Entries that match
 * nothing are ignored here; the Orchestrator still reads the raw line.
 */
export function resolveBlockers(task: Task, all: Task[]): Task[] {
  const found = new Set<Task>();
  for (const raw of task.blockedBy) {
    const entry = raw.replace(/^#/, "").replace(/\.md$/, "");
    for (const other of all) {
      if (other === task) continue;
      const slug = other.id.slice(other.feature.length + 1);
      const sameFeature = other.feature === task.feature;
      if (other.id === entry || (sameFeature && (slug === entry || slug.startsWith(`${entry}-`)))) found.add(other);
    }
  }
  return [...found];
}
