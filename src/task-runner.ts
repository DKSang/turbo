import { writeFileSync } from "node:fs";
import path from "node:path";
import { createSandbox, type Sandbox } from "@ai-hero/sandcastle";
import { noSandbox } from "@ai-hero/sandcastle/sandboxes/no-sandbox";
import { COMPLETION_SIGNAL, providerFor, type Agents } from "./agents.js";
import { fileSafe, handoffSummary, writeTaskRecord, type Outcome, type RunFolder, type TaskRunRecord } from "./evidence.js";
import { guardrailsPassed, runGuardrails, type GuardrailResult } from "./guardrail.js";
import { installSafetyHooks, readDenials, type SafetySession } from "./hooks.js";
import { git } from "./git.js";
import { withRepoLock } from "./lock.js";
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

const describeLayer = (g: GuardrailResult): string => {
  if (g.status === "error") return `${g.layer} layer error: ${g.error ?? "unknown"}`;
  const rules = [...new Set(g.findings.filter((f) => !f.waived_by).map((f) => f.rule_id))].slice(0, 5).join(", ");
  return `${g.layer} layer ${g.summary?.errors ?? 0} error(s)${rules ? ` (${rules})` : ""}`;
};

/** One line naming every layer that did not pass. */
const describeGuardrails = (results: GuardrailResult[]): string => {
  const bad = results.filter((g) => g.status !== "pass");
  return `guardrail ${bad.every((g) => g.status === "error") ? "error" : "failed"}: ${bad.map(describeLayer).join("; ")}`;
};

/** What the gate-and-fix loop works on: one task's sandbox, its record and its safety session. */
interface Build {
  task: Task;
  ctx: TaskRunContext;
  sandbox: Sandbox;
  session: SafetySession;
  record: TaskRunRecord;
}

/**
 * Run the Reviewer once in the task's worktree, as a fresh invocation of its own, and record the iteration and its
 * findings. Returns why the review cannot be accepted, if so, and whether the Reviewer committed anything.
 */
async function review(b: Build): Promise<{ problem?: string; commits: number }> {
  const agent = b.ctx.agents.reviewer;
  const logFile = path.join(b.ctx.run.dir, `${fileSafe(b.task.id)}.reviewer.log`);
  const result = await b.sandbox.run({
    agent: providerFor(agent, b.session),
    prompt: reviewerPrompt(b.task, b.ctx.baseBranch),
    maxIterations: 1,
    completionSignal: COMPLETION_SIGNAL,
    idleTimeoutSeconds: b.ctx.idleTimeoutSeconds,
    logging: { type: "file", path: logFile },
  });
  b.record.iterations.push({
    role: "reviewer",
    agent: agent.name,
    model: agent.model,
    completion_signal: result.completionSignal !== undefined,
    commits: result.commits.map((c) => c.sha),
    log_file: logFile,
  });
  b.record.review = parseReview(result.stdout);
  b.record.open_items.push(
    ...(b.record.review.parsed ? [] : [`The Reviewer's findings block was missing or unreadable (see ${logFile}).`]),
    ...openReviewItems(b.record.review),
  );
  const dirty = (await b.sandbox.exec("git status --porcelain")).stdout.trim();
  if (result.completionSignal === undefined) return { problem: "the Reviewer ended without the completion signal", commits: result.commits.length };
  if (dirty) return { problem: "the Reviewer left uncommitted changes", commits: result.commits.length };
  return { commits: result.commits.length };
}

/** Run the Implementer once in the task's worktree and record the iteration. Returns why the work cannot be gated, if so. */
async function implement(b: Build, prompt: string, fixRound?: number): Promise<{ problem?: string; commits: number }> {
  const agent = b.ctx.agents.implementer;
  const logFile = path.join(b.ctx.run.dir, `${fileSafe(b.task.id)}.implementer${fixRound ? `.fix-${fixRound}` : ""}.log`);
  const result = await b.sandbox.run({
    agent: providerFor(agent, b.session),
    prompt,
    maxIterations: 1,
    completionSignal: COMPLETION_SIGNAL,
    idleTimeoutSeconds: b.ctx.idleTimeoutSeconds,
    logging: { type: "file", path: logFile },
  });
  b.record.iterations.push({
    role: "implementer",
    ...(fixRound ? { fix_round: fixRound } : {}),
    agent: agent.name,
    model: agent.model,
    completion_signal: result.completionSignal !== undefined,
    commits: result.commits.map((c) => c.sha),
    log_file: logFile,
  });
  const dirty = (await b.sandbox.exec("git status --porcelain")).stdout.trim();
  const who = fixRound ? `the Implementer in fix round ${fixRound}` : "the Implementer";
  if (result.completionSignal === undefined) return { problem: `${who} ended without the completion signal`, commits: result.commits.length };
  if (dirty) return { problem: `${who} left uncommitted changes`, commits: result.commits.length };
  return { commits: result.commits.length };
}

/**
 * Gate the worktree with every guardrail layer; while a layer fails, send its findings back to the Implementer as a
 * fresh fix iteration, up to MAX_FIX_ROUNDS fix rounds per task (counted in `record.fix_rounds`, so a later caller,
 * such as one gating a Reviewer's commit, shares the same budget). Returns why the task cannot be handed off, or
 * undefined when every layer passes.
 */
async function gateAndFix(b: Build, after: "implementer" | "reviewer"): Promise<string | undefined> {
  const gate = async (stage: "implementer" | "reviewer" | "fix") => {
    const results = await runGuardrails(b.sandbox.worktreePath, { repoRoot: b.ctx.repoRoot });
    for (const g of results) b.record.guardrail_runs.push({ ...g, after: stage, ...(stage === "fix" ? { fix_round: b.record.fix_rounds } : {}) });
    return results;
  };
  let results = await gate(after);
  while (!guardrailsPassed(results)) {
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
    // Parallel tasks share the target's .git: worktrees are created and removed one at a time.
    const sandbox = await withRepoLock(ctx.repoRoot, () => createSandbox({ branch, baseBranch: ctx.baseBranch, sandbox: noSandbox(), cwd: ctx.repoRoot }));
    try {
      // No agent starts without the safety hooks: if the policy cannot be compiled, the task fails here.
      session = await installSafetyHooks({ repoRoot: ctx.repoRoot, worktreePath: sandbox.worktreePath, runDir: ctx.run.dir, taskId: task.id });
      const build: Build = { task, ctx, sandbox, session, record };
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
      await withRepoLock(ctx.repoRoot, () => sandbox.close());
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
  appendComment(task, reason === undefined ? `handed-off on branch ${branch}; guardrails passed${rounds}.` : `ready-for-human: ${reason}. Branch ${branch} kept.`);
  return { kind: "task", task, outcome, branch, reason, evidencePath };
}
