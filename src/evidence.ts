import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Finding, GuardrailLayer, GuardrailResult } from "./guardrail.js";
import type { HookDenial } from "./hooks.js";
import type { EffortLevel } from "./model-config.js";
import type { ReviewRecord } from "./review.js";
import type { IterationUsage } from "./usage.js";

export type Outcome = "handed-off" | "ready-for-human";

/** The two agent roles that build and check a task's work. */
export type Role = "implementer" | "reviewer";

/** What a guardrail run followed: an agent's commit, or a fix round. */
export type GateStage = Role | "fix";

type PhaseName = "worktree" | "guardrail_baseline" | "safety_hooks" | "iteration" | "gate" | "handoff" | "cleanup";

/** One stretch of a task's cycle time. `role` and `fix_round` describe an iteration, `after` a gate run. */
export interface PhaseTiming {
  phase: PhaseName;
  started_at: string;
  duration_ms: number;
  role?: Role;
  fix_round?: number;
  after?: GateStage;
}

/** One task's evidence record. Validated by `evidence/schema/task-run-record.schema.json`: keep the two in step. */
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
    role: Role;
    /** Set on a fix iteration: which of the task's fix rounds it was (1-based). */
    fix_round?: number;
    agent: string;
    model: string;
    effort?: EffortLevel;
    completion_signal: boolean;
    commits: string[];
    log_file?: string;
    usage: IterationUsage;
  }[];
  /** The cycle time of the task and where it went. The phase durations sum to within a second of it. */
  timing: { cycle_time_ms: number; phases: PhaseTiming[] };
  /**
   * Each layer's run on the base commit before the Implementer started: the findings that were already there.
   * Absent on records written before baselines existed.
   */
  guardrail_baseline?: { layer: GuardrailLayer; status: GuardrailResult["status"]; errors: number; ran_at: string; error?: string }[];
  /** `new_errors` and `new_findings` are the unwaived errors not in the layer's baseline; a layer passes when there are none. */
  guardrail_runs: (GuardrailResult & { after: GateStage; fix_round?: number; new_errors?: number; new_findings?: Finding[] })[];
  /** Present once the Reviewer has run. */
  review?: ReviewRecord;
  hook_denials: HookDenial[];
  fix_rounds: number;
  open_items: string[];
  /** Turbo's final empty commit on a handed-off branch, and the message it carries. */
  handoff_commit?: string;
  summary?: string;
}

/**
 * The short evidence summary that is the final commit message of a handoff branch, ready to paste into a PR:
 * task, outcome, fix rounds used, the guardrail layers with no new findings on the last run (compared to the
 * base commit, with the count of findings that were already there), what is still open, and the cycle time and tokens
 * so far (the handoff commit and the worktree cleanup that follow are not in them).
 */
export function handoffSummary(record: TaskRunRecord, maxFixRounds: number, cycleTimeMs: number): string {
  const latest = new Map<string, TaskRunRecord["guardrail_runs"][number]>();
  for (const g of record.guardrail_runs) latest.set(g.layer, g);
  const passed = [...latest.values()].filter((g) => g.status !== "error" && (g.new_errors ?? (g.status === "pass" ? 0 : 1)) === 0).map((g) => g.layer);
  const preExisting = (record.guardrail_baseline ?? []).filter((b) => passed.includes(b.layer)).reduce((n, b) => n + b.errors, 0);
  const layers = passed.length ? `${passed.join(", ")} (no new findings vs base${preExisting ? `; ${preExisting} pre-existing` : ""})` : "none";
  return [
    `turbo: ${record.task.id} handed off`,
    "",
    `Task: ${record.task.id} - ${record.task.title}`,
    "Outcome: handed-off",
    `Fix rounds: ${record.fix_rounds} of ${maxFixRounds}`,
    `Guardrail layers passed: ${layers}`,
    ...(record.open_items.length ? ["Open items:", ...record.open_items.map((i) => `- ${i}`)] : ["Open items: none"]),
    `Cycle time: ${formatDuration(cycleTimeMs)}`,
    `Tokens: ${describeTokens(record.iterations.map((i) => i.usage))}`,
    `Run: ${record.run_id} (evidence record kept outside the branch)`,
  ].join("\n");
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

const count = (n: number): string => n.toLocaleString("en-US");

function describeTokens(usages: IterationUsage[]): string {
  const sum = (pick: (u: IterationUsage) => number | null): number | undefined => {
    const values = usages.map(pick);
    return values.every((v): v is number => v !== null) ? values.reduce((a, b) => a + b, 0) : undefined;
  };
  const input = sum((u) => u.input_tokens);
  const output = sum((u) => u.output_tokens);
  if (input === undefined || output === undefined) return "unavailable (an iteration reported no usage)";
  const cacheRead = sum((u) => u.cache_read_tokens);
  const cacheWrite = sum((u) => u.cache_write_tokens);
  const total = input + output + (cacheRead ?? 0) + (cacheWrite ?? 0);
  const parts = [`input ${count(input)}`, `output ${count(output)}`];
  if (cacheRead !== undefined) parts.push(`cache read ${count(cacheRead)}`);
  if (cacheWrite !== undefined) parts.push(`cache write ${count(cacheWrite)}`);
  return `${count(total)} total (${parts.join(", ")})`;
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

/** What the Orchestrator was asked and what it answered. Written whether or not its plan was usable. */
export interface OrchestratorRecord {
  schema_version: 1;
  run_id: string;
  /** Absent when only one task was ready and there was nothing to decide. */
  agent?: { name: string; model: string; effort?: EffortLevel };
  started_at: string;
  finished_at: string;
  /** Wall-clock duration of the Orchestrator invocation in milliseconds. Absent when no Orchestrator agent ran. */
  duration_ms?: number;
  /** Token usage, turns and cost reported by the Orchestrator iteration. Absent when no Orchestrator agent ran. */
  usage?: IterationUsage;
  tasks: string[];
  /** The validated plan: batches run one after another, the tasks of one batch in parallel. */
  plan?: { batches: { tasks: string[]; reason?: string }[] };
  /** The Orchestrator's final reply, as it printed it. */
  reply?: string;
  /** Why the plan could not be used. */
  error?: string;
  log_file?: string;
  /** Tasks Turbo did not start because a prerequisite failed. Filled in when the run ends. */
  held_back: { task: string; reason: string }[];
}

/** `<run>/orchestrator/plan.json`, in a sub-folder so `<run>/<task>.json` stay the only JSON files next to it. */
export function writeOrchestratorRecord(folder: RunFolder, record: OrchestratorRecord): string {
  const dir = path.join(folder.dir, "orchestrator");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "plan.json");
  writeFileSync(file, JSON.stringify(record, null, 2) + "\n");
  return file;
}

/** What `<run>/turbo/run.json` holds: the run duration of one Turbo run. */
export interface TurboRunRecord {
  schema_version: 1;
  run_id: string;
  started_at: string;
  finished_at: string;
  run_duration_ms: number;
  tasks: string[];
}

/** `<run>/turbo/run.json`, in a sub-folder so `<run>/<task>.json` stay the only JSON files next to it. */
export function writeTurboRunRecord(folder: RunFolder, record: TurboRunRecord): string {
  const dir = path.join(folder.dir, "turbo");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "run.json");
  writeFileSync(file, JSON.stringify(record, null, 2) + "\n");
  return file;
}
