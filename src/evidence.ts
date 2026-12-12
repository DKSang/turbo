import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { GuardrailResult } from "./guardrail.js";
import type { HookDenial } from "./hooks.js";
import type { ReviewRecord } from "./review.js";

export type Outcome = "handed-off" | "ready-for-human";

/** Minimal task-run record. Ticket 09 finalises the schema; field names already follow its shape. */
export interface TaskRunRecord {
  schema_version: 1;
  run_id: string;
  task: { id: string; title: string; path: string };
  branch: string;
  base_branch: string;
  started_at: string;
  finished_at: string;
  outcome: Outcome;
  reason?: string;
  iterations: {
    role: "implementer" | "reviewer";
    /** Set on a fix iteration: which of the task's fix rounds it was (1-based). */
    fix_round?: number;
    agent: string;
    model: string;
    completion_signal: boolean;
    commits: string[];
    log_file?: string;
  }[];
  guardrail_runs: (GuardrailResult & { after: "implementer" | "reviewer" | "fix"; fix_round?: number })[];
  /** Present once the Reviewer has run. */
  review?: ReviewRecord;
  hook_denials: HookDenial[];
  fix_rounds: number;
  open_items: string[];
}

export interface RunFolder {
  id: string;
  dir: string;
}

/** Create `<target>/.turbo/runs/<run id>/`. The folder is git-excluded by the caller. */
export function createRunFolder(repoRoot: string, now: Date = new Date()): RunFolder {
  const id = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const dir = path.join(repoRoot, ".turbo", "runs", id);
  mkdirSync(dir, { recursive: true });
  return { id, dir };
}

export const fileSafe = (taskId: string): string => taskId.replaceAll("/", "__");

/** Write one task's record; returns the file path. */
export function writeTaskRecord(folder: RunFolder, record: TaskRunRecord): string {
  const file = path.join(folder.dir, `${fileSafe(record.task.id)}.json`);
  writeFileSync(file, JSON.stringify(record, null, 2) + "\n");
  return file;
}
