import { writeFileSync } from "node:fs";
import path from "node:path";
import { createSandbox, type Sandbox } from "@ai-hero/sandcastle";
import { noSandbox } from "@ai-hero/sandcastle/sandboxes/no-sandbox";
import { COMPLETION_SIGNAL, providerFor, type Agents } from "./agents.js";
import { fileSafe, handoffSummary, writeTaskRecord, type GateStage, type Outcome, type Role, type RunFolder, type TaskRunRecord } from "./evidence.js";
import { baselineRecord, gateAgainstBaseline, guardrailsPassed, runBaseline, runGuardrails, type GatedRun, type GuardrailBaseline } from "./guardrail.js";
import { installSafetyHooks, readDenials, type SafetySession } from "./hooks.js";
import { git } from "./git.js";
import { withRepoLock } from "./lock.js";
import { prepareWorktree, removeWorktree, worktreePathFor } from "./worktree.js";
import { fixPrompt, implementerPrompt, reviewerPrompt } from "./prompts.js";
import { openReviewItems, parseReview } from "./review.js";
import { appendComment, setStatus, type Task } from "./task-source.js";

export interface TaskRunContext {
  repoRoot: string;
  baseBranch: string;
  run: RunFolder;
  agents: Agents;
  idleTimeoutSeconds: number;
}

export interface TaskResult {
  kind: "task";
  task: Task;
  outcome: Outcome;
  branch: string;
  /** Why the task is not handed off. */
  reason?: string;
  evidencePath: string;
}

/** `turbo/<feature>/<file name>`: unambiguous, and the worktree folder name is derived from it. */
export const taskBranch = (task: Task): string =>
  "turbo/" + task.id.split("/").map((s) => s.toLowerCase().replace(/[^a-z0-9._-]+/g, "-")).join("/");

/** Fix rounds a task gets in total, whichever agent's commit failed the guardrails. */
export const MAX_FIX_ROUNDS = 3;

const describeLayer = (g: GatedRun): string => {
  if (g.status === "error") return `${g.layer} layer error: ${g.error ?? "unknown"}`;
  const rules = [...new Set(g.new_findings.map((f) => f.rule_id))].slice(0, 5).join(", ");
  return `${g.layer} layer ${g.new_errors} new error(s)${rules ? ` (${rules})` : ""}`;
};

/** One line naming every layer that did not pass. */
const describeGuardrails = (results: GatedRun[]): string => {
  const bad = results.filter((g) => g.status === "error" || g.new_errors > 0);
  return `guardrail ${bad.every((g) => g.status === "error") ? "error" : "failed"}: ${bad.map(describeLayer).join("; ")}`;
};

/** What the gate-and-fix loop works on: one task's sandbox, its record and its safety session. */
interface Build {
  task: Task;
  ctx: TaskRunContext;
  sandbox: Sandbox;
  session: SafetySession;
  record: TaskRunRecord;
  /** Each layer's findings on the base commit; a gate run fails only on errors beyond these. */
  baselines: GuardrailBaseline[];
}

/**
 * Run one agent once in the task's worktree, as a fresh invocation, and record the iteration. Returns the agent's
 * output and why its work cannot go on, if so (no completion signal, or uncommitted changes).
 */
async function iterate(b: Build, role: Role, prompt: string, fixRound?: number): Promise<{ problem?: string; commits: number; stdout: string; logFile: string }> {
  const agent = b.ctx.agents[role];
  const logFile = path.join(b.ctx.run.dir, `${fileSafe(b.task.id)}.${role}${fixRound ? `.fix-${fixRound}` : ""}.log`);
  const result = await b.sandbox.run({
    agent: providerFor(agent, b.session),
    prompt,
    maxIterations: 1,
    completionSignal: COMPLETION_SIGNAL,
    idleTimeoutSeconds: b.ctx.idleTimeoutSeconds,
    logging: { type: "file", path: logFile },
  });
  b.record.iterations.push({
    role,
    ...(fixRound ? { fix_round: fixRound } : {}),
    agent: agent.name,
    model: agent.model,
    completion_signal: result.completionSignal !== undefined,
    commits: result.commits.map((c) => c.sha),
    log_file: logFile,
  });
  const dirty = (await b.sandbox.exec("git status --porcelain")).stdout.trim();
  const who = `the ${role === "implementer" ? "Implementer" : "Reviewer"}${fixRound ? ` in fix round ${fixRound}` : ""}`;
  const base = { commits: result.commits.length, stdout: result.stdout, logFile };
  if (result.completionSignal === undefined) return { ...base, problem: `${who} ended without the completion signal` };
  if (dirty) return { ...base, problem: `${who} left uncommitted changes` };
  return base;
}

/** Run the Reviewer once and record its findings. Returns why the review cannot be accepted, if so, and whether the Reviewer committed anything. */
async function review(b: Build): Promise<{ problem?: string; commits: number }> {
  const { stdout, logFile, ...outcome } = await iterate(b, "reviewer", reviewerPrompt(b.task, b.ctx.baseBranch));
  b.record.review = parseReview(stdout);
  b.record.open_items.push(
    ...(b.record.review.parsed ? [] : [`The Reviewer's findings block was missing or unreadable (see ${logFile}).`]),
    ...openReviewItems(b.record.review),
  );
  return outcome;
}

/** Run the Implementer once. Returns why the work cannot be gated, if so. */
async function implement(b: Build, prompt: string, fixRound?: number): Promise<{ problem?: string; commits: number }> {
  const { problem, commits } = await iterate(b, "implementer", prompt, fixRound);
  return { problem, commits };
}

/**
 * Gate the worktree with every guardrail layer; a layer fails only on unwaived errors that its baseline (the base
 * commit's own findings) does not have. While a layer fails, send its new findings back to the Implementer as a
 * fresh fix iteration, up to MAX_FIX_ROUNDS fix rounds per task (counted in `record.fix_rounds`, so a later caller,
 * such as one gating a Reviewer's commit, shares the same budget). Returns why the task cannot be handed off, or
 * undefined when every layer passes.
 */
async function gateAndFix(b: Build, after: Role): Promise<string | undefined> {
  const gate = async (stage: GateStage) => {
    const results = gateAgainstBaseline(await runGuardrails(b.sandbox.worktreePath, { repoRoot: b.ctx.repoRoot }), b.baselines);
    for (const g of results) b.record.guardrail_runs.push({ ...g, after: stage, ...(stage === "fix" ? { fix_round: b.record.fix_rounds } : {}) });
    return results;
  };
  let results = await gate(after);
  while (!guardrailsPassed(results, b.baselines)) {
    // An engine error has no findings to hand back: a fix round cannot help.
    if (results.some((g) => g.status === "error")) return describeGuardrails(results);
    if (b.record.fix_rounds >= MAX_FIX_ROUNDS) return `still failing after ${MAX_FIX_ROUNDS} fix rounds: ${describeGuardrails(results)}`;
    const round = ++b.record.fix_rounds;
    const { problem } = await implement(b, fixPrompt(b.task, results, round, MAX_FIX_ROUNDS), round);
    if (problem) return problem;
    results = await gate("fix");
  }
  return undefined;
}

/**
 * The final commit of a handoff branch: an empty commit by Turbo whose message is the evidence summary. Agents keep
 * committing their own work; Turbo adds this one last. It skips the target's git hooks (`--no-verify`): it changes no
 * files, and a commit-message hook written for humans must not turn a passed task into a failure. Returns the commit sha, or undefined when git refused.
 */
async function commitSummary(b: Build, message: string): Promise<string | undefined> {
  const cwd = b.sandbox.worktreePath;
  const file = path.join(b.ctx.run.dir, `${fileSafe(b.task.id)}.handoff-message.txt`);
  writeFileSync(file, message + "\n");
  // Use the developer's git identity when there is one; fall back to a Turbo identity so the commit cannot fail on it.
  const hasIdentity = (await git(cwd, "config", "user.email")).stdout.trim() !== "";
  const identity = hasIdentity ? [] : ["-c", "user.name=Turbo", "-c", "user.email=turbo@localhost"];
  const commit = await git(cwd, ...identity, "commit", "--allow-empty", "--no-verify", "-q", "-F", file);
  if (commit.exitCode !== 0) return undefined;
  return (await git(cwd, "rev-parse", "HEAD")).stdout.trim();
}

/** Run one task: Implementer in its own worktree, both guardrail layers, then the Reviewer and the guardrails again. Never throws for a task failure. */
export async function runTask(task: Task, ctx: TaskRunContext): Promise<TaskResult> {
  const branch = taskBranch(task);
  const startedAt = new Date();
  const record: TaskRunRecord = {
    schema_version: 1,
    run_id: ctx.run.id,
    task: { id: task.id, title: task.title, path: task.relPath },
    branch,
    base_branch: ctx.baseBranch,
    started_at: startedAt.toISOString(),
    finished_at: "",
    outcome: "ready-for-human",
    iterations: [],
    guardrail_runs: [],
    hook_denials: [],
    fix_rounds: 0,
    open_items: [],
  };

  setStatus(task, "in-progress");
  let reason: string | undefined;
  let session: SafetySession | undefined;
  try {
    // Parallel tasks share the target's .git: worktrees are created and removed one at a time. Turbo creates the worktree
    // (Sandcastle caps creation at 30 s, too short for a big repo); createSandbox then reuses it.
    const sandbox = await withRepoLock(ctx.repoRoot, async () => {
      await prepareWorktree(ctx.repoRoot, branch, ctx.baseBranch);
      try {
        return await createSandbox({ branch, baseBranch: ctx.baseBranch, sandbox: noSandbox(), cwd: ctx.repoRoot });
      } catch (e) {
        await removeWorktree(ctx.repoRoot, worktreePathFor(ctx.repoRoot, branch));
        throw e;
      }
    });
    try {
      // The base commit's own findings, before any agent has touched the worktree.
      const baselines = await runBaseline(sandbox.worktreePath, { repoRoot: ctx.repoRoot });
      record.guardrail_baseline = baselines.map(baselineRecord);
      // No agent starts without the safety hooks: if the policy cannot be compiled, the task fails here.
      session = await installSafetyHooks({ repoRoot: ctx.repoRoot, worktreePath: sandbox.worktreePath, runDir: ctx.run.dir, taskId: task.id });
      const build: Build = { task, ctx, sandbox, session, record, baselines };
      const { problem, commits } = await implement(build, implementerPrompt(task));
      if (problem) reason = problem;
      else if (commits === 0) reason = "the Implementer made no commits";
      else reason = await gateAndFix(build, "implementer");
      if (reason === undefined) {
        const reviewed = await review(build);
        if (reviewed.problem) reason = reviewed.problem;
        // The Reviewer's own commit is gated too; a failure goes back to the Implementer on the same fix budget.
        else if (reviewed.commits > 0) reason = await gateAndFix(build, "reviewer");
      }
      if (reason === undefined) {
        // The record carries the same text as the commit, so the commit is made before the record is written.
        const summary = handoffSummary(record, MAX_FIX_ROUNDS);
        const sha = await commitSummary(build, summary);
        if (sha) {
          record.summary = summary;
          record.handoff_commit = sha;
        } else reason = "Turbo could not write the handoff summary commit";
      }
    } finally {
      // Sandcastle swallows a failed removal, so make sure no worktree is left behind (unless it preserved one for uncommitted changes).
      await withRepoLock(ctx.repoRoot, async () => {
        const { preservedWorktreePath } = await sandbox.close();
        if (!preservedWorktreePath) await removeWorktree(ctx.repoRoot, sandbox.worktreePath);
      });
    }
  } catch (e) {
    const message = (e as Error).message.split(/\r?\n/)[0]!;
    reason = message.startsWith("safety hooks") ? message : `agent run failed: ${message}`;
  }

  if (session) record.hook_denials = readDenials(session);

  const outcome: Outcome = reason === undefined ? "handed-off" : "ready-for-human";
  record.outcome = outcome;
  if (reason !== undefined) {
    record.reason = reason;
    record.open_items.push(reason);
  }
  record.finished_at = new Date().toISOString();
  const evidencePath = writeTaskRecord(ctx.run, record);

  setStatus(task, outcome);
  const rounds = record.fix_rounds === 0 ? "" : ` after ${record.fix_rounds} fix round${record.fix_rounds === 1 ? "" : "s"}`;
  appendComment(task, reason === undefined ? `handed-off on branch ${branch}; no new guardrail findings${rounds}.` : `ready-for-human: ${reason}. Branch ${branch} kept.`);
  return { kind: "task", task, outcome, branch, reason, evidencePath };
}
