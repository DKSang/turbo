import { writeFileSync } from "node:fs";
import path from "node:path";
import type { Sandbox } from "@ai-hero/sandcastle";
import { COMPLETION_SIGNAL, providerFor, usesAntigravity, type Agents } from "./agents.js";
import { fileSafe, handoffSummary, writeTaskRecord, type GateStage, type Outcome, type Role, type RunFolder, type TaskRunRecord } from "./evidence.js";
import {
  baselineRecord,
  changeSummaryBetween,
  gateAgainstBaseline,
  guardrailsPassed,
  runCachedBaseline,
  runGuardrailsOnce,
  type GatedRun,
  type GuardrailBaseline,
} from "./guardrail.js";
import { openSafetySession, type SafetySession } from "./hooks.js";
import { git } from "./git.js";
import { withRepoLock } from "./lock.js";
import { createSandboxOnPreparedWorktree, removeWorktree } from "./worktree.js";
import { createPhaseTimer, type PhaseTimer } from "./timing.js";
import { tapUsage } from "./usage.js";
import { fixPrompt, implementerPrompt, reviewerPrompt } from "./prompts.js";
import { buildRepoContextSnapshot } from "./repo-context.js";
import { openReviewItems, parseReview } from "./review.js";
import { formatSelfCheckCommand, writeSelfCheckSpec } from "./self-check.js";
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

const SKIP_TARGET_GIT_HOOKS = "--no-verify";

const MAX_FIX_ROUNDS = 3;

const describeLayer = (g: GatedRun): string => {
  if (g.status === "error") return `${g.layer} layer error: ${g.error ?? "unknown"}`;
  const rules = [...new Set(g.new_findings.map((f) => f.rule_id))].slice(0, 5).join(", ");
  return `${g.layer} layer ${g.new_errors} new error(s)${rules ? ` (${rules})` : ""}`;
};

const describeGuardrails = (results: GatedRun[]): string => {
  const bad = results.filter((g) => g.status === "error" || g.new_errors > 0);
  return `guardrail ${bad.every((g) => g.status === "error") ? "error" : "failed"}: ${bad.map(describeLayer).join("; ")}`;
};

interface Build {
  task: Task;
  ctx: TaskRunContext;
  sandbox: Sandbox;
  session: SafetySession;
  record: TaskRunRecord;
  baselines: GuardrailBaseline[];
  baseCommit?: string;
  selfCheckCommand: string;
  timer: PhaseTimer;
}

async function iterate(
  b: Build,
  role: Role,
  promptSource: string | (() => Promise<string>),
  fixRound?: number,
): Promise<{ problem?: string; commits: number; stdout: string; logFile: string }> {
  const agent = fixRound && role === "implementer" ? (b.ctx.agents.fix ?? b.ctx.agents.implementer) : b.ctx.agents[role];
  const logFile = path.join(b.ctx.run.dir, `${fileSafe(b.task.id)}.${role}${fixRound ? `.fix-${fixRound}` : ""}.log`);
  return b.timer.measure({ phase: "iteration", role, ...(fixRound ? { fix_round: fixRound } : {}) }, async () => {
    const prompt = typeof promptSource === "function" ? await promptSource() : promptSource;
    const tap = tapUsage(providerFor(agent, b.session));
    const result = await b.sandbox.run({
      agent: tap.provider,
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
      ...(agent.effort ? { effort: agent.effort } : {}),
      completion_signal: result.completionSignal !== undefined,
      commits: result.commits.map((c) => c.sha),
      log_file: logFile,
      usage: tap.usage(),
    });
    const dirty = (await b.sandbox.exec("git status --porcelain")).stdout.trim();
    const who = `the ${role === "implementer" ? "Implementer" : "Reviewer"}${fixRound ? ` in fix round ${fixRound}` : ""}`;
    const base = { commits: result.commits.length, stdout: result.stdout, logFile };
    if (result.completionSignal === undefined) return { ...base, problem: `${who} ended without the completion signal` };
    if (dirty) return { ...base, problem: `${who} left uncommitted changes` };
    return base;
  });
}

async function review(b: Build): Promise<{ problem?: string; commits: number }> {
  const { stdout, logFile, ...outcome } = await iterate(b, "reviewer", async () => {
    const repoContext = await buildRepoContextSnapshot({
      worktreePath: b.sandbox.worktreePath,
      branch: b.record.branch,
      baseBranch: b.ctx.baseBranch,
      baseCommit: b.baseCommit,
      includeDiff: true,
    });
    return reviewerPrompt(b.task, b.ctx.baseBranch, b.selfCheckCommand, repoContext);
  });
  b.record.review = parseReview(stdout);
  b.record.open_items.push(
    ...(b.record.review.parsed ? [] : [`The Reviewer's findings block was missing or unreadable (see ${logFile}).`]),
    ...openReviewItems(b.record.review),
  );
  return outcome;
}

async function implement(b: Build, promptSource: string | (() => Promise<string>), fixRound?: number): Promise<{ problem?: string; commits: number }> {
  const { problem, commits } = await iterate(b, "implementer", promptSource, fixRound);
  return { problem, commits };
}

async function gateAndFix(b: Build, after: Role): Promise<string | undefined> {
  const gate = async (stage: GateStage) => {
    const results = await b.timer.measure({ phase: "gate", after: stage, ...(stage === "fix" ? { fix_round: b.record.fix_rounds } : {}) }, async () => {
      const changeSummary = b.baseCommit ? await changeSummaryBetween(b.sandbox.worktreePath, b.baseCommit, "HEAD") : undefined;
      return gateAgainstBaseline(await runGuardrailsOnce(b.sandbox.worktreePath, { repoRoot: b.ctx.repoRoot, changeSummary }), b.baselines);
    });
    for (const g of results) b.record.guardrail_runs.push({ ...g, after: stage, ...(stage === "fix" ? { fix_round: b.record.fix_rounds } : {}) });
    return results;
  };
  let results = await gate(after);
  while (!guardrailsPassed(results, b.baselines)) {
    const engineErrored = results.some((g) => g.status === "error");
    if (engineErrored) return describeGuardrails(results);
    if (b.record.fix_rounds >= MAX_FIX_ROUNDS) return `still failing after ${MAX_FIX_ROUNDS} fix rounds: ${describeGuardrails(results)}`;
    const round = ++b.record.fix_rounds;
    const { problem } = await implement(
      b,
      async () => {
        const fixContext = await buildRepoContextSnapshot({
          worktreePath: b.sandbox.worktreePath,
          branch: b.record.branch,
          baseBranch: b.ctx.baseBranch,
          baseCommit: b.baseCommit,
          includeDiff: true,
        });
        return fixPrompt(b.task, results, round, MAX_FIX_ROUNDS, b.selfCheckCommand, fixContext);
      },
      round,
    );
    if (problem) return problem;
    results = await gate("fix");
  }
  return undefined;
}

async function commitSummary(b: Build, message: string): Promise<string | undefined> {
  const cwd = b.sandbox.worktreePath;
  const file = path.join(b.ctx.run.dir, `${fileSafe(b.task.id)}.handoff-message.txt`);
  writeFileSync(file, message + "\n");
  const hasIdentity = (await git(cwd, "config", "user.email")).stdout.trim() !== "";
  const identity = hasIdentity ? [] : ["-c", "user.name=Turbo", "-c", "user.email=turbo@localhost"];
  const commit = await git(cwd, ...identity, "commit", "--allow-empty", SKIP_TARGET_GIT_HOOKS, "-q", "-F", file);
  if (commit.exitCode !== 0) return undefined;
  return (await git(cwd, "rev-parse", "HEAD")).stdout.trim();
}

/** Run one task: Implementer in its own worktree, both guardrail layers, then the Reviewer and the guardrails again. Never throws for a task failure. */
export async function runTask(task: Task, ctx: TaskRunContext): Promise<TaskResult> {
  const branch = taskBranch(task);
  const timer = createPhaseTimer();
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
    timing: { cycle_time_ms: 0, phases: timer.phases },
    guardrail_runs: [],
    hook_denials: [],
    fix_rounds: 0,
    open_items: [],
  };

  setStatus(task, "in-progress");
  let reason: string | undefined;
  let session: SafetySession | undefined;
  try {
    const sandbox = await timer.measure({ phase: "worktree" }, () => createSandboxOnPreparedWorktree(ctx.repoRoot, branch, ctx.baseBranch));
    try {
      const baseCommit = (await git(sandbox.worktreePath, "rev-parse", "--verify", "-q", "HEAD")).stdout.trim() || undefined;
      const baselines = await timer.measure({ phase: "guardrail_baseline" }, () =>
        runCachedBaseline(sandbox.worktreePath, { repoRoot: ctx.repoRoot, baseCommit }),
      );
      record.guardrail_baseline = baselines.map(baselineRecord);
      const { installedSession, selfCheckCommand } = await timer.measure({ phase: "safety_hooks" }, async () => {
        const installed = await openSafetySession({
          repoRoot: ctx.repoRoot,
          worktreePath: sandbox.worktreePath,
          runDir: ctx.run.dir,
          taskId: task.id,
          antigravity: usesAntigravity(ctx.agents.implementer, ctx.agents.fix, ctx.agents.reviewer),
        });
        const specPath = writeSelfCheckSpec(ctx.run.dir, task.id, {
          schema_version: 1,
          repoRoot: ctx.repoRoot,
          worktreePath: sandbox.worktreePath,
          ...(baseCommit ? { baseCommit } : {}),
          baselines,
        });
        return { installedSession: installed, selfCheckCommand: formatSelfCheckCommand(specPath) };
      });
      session = installedSession;
      const build: Build = { task, ctx, sandbox, session, record, baselines, baseCommit, selfCheckCommand, timer };
      const { problem, commits } = await implement(build, async () => {
        const implementerContext = await buildRepoContextSnapshot({
          worktreePath: sandbox.worktreePath,
          branch,
          baseBranch: ctx.baseBranch,
          baseCommit,
        });
        return implementerPrompt(task, selfCheckCommand, implementerContext);
      });
      if (problem) reason = problem;
      else if (commits === 0) reason = "the Implementer made no commits";
      else reason = await gateAndFix(build, "implementer");
      if (reason === undefined) {
        const reviewed = await review(build);
        if (reviewed.problem) reason = reviewed.problem;
        else if (reviewed.commits > 0) reason = await gateAndFix(build, "reviewer");
      }
      if (reason === undefined) {
        await timer.measure({ phase: "handoff" }, async () => {
          const summary = handoffSummary(record, MAX_FIX_ROUNDS, timer.elapsedMs());
          const sha = await commitSummary(build, summary);
          if (sha) {
            record.summary = summary;
            record.handoff_commit = sha;
          } else reason = "Turbo could not write the handoff summary commit";
        });
      }
    } finally {
      await timer.measure({ phase: "cleanup" }, () =>
        withRepoLock(ctx.repoRoot, async () => {
          session?.close();
          const { preservedWorktreePath } = await sandbox.close();
          if (!preservedWorktreePath) await removeWorktree(ctx.repoRoot, sandbox.worktreePath);
        }),
      );
    }
  } catch (e) {
    const message = (e as Error).message.split(/\r?\n/)[0]!;
    reason = message.startsWith("safety hooks") ? message : `agent run failed: ${message}`;
  }

  if (session) record.hook_denials = session.readDenials();

  const outcome: Outcome = reason === undefined ? "handed-off" : "ready-for-human";
  record.outcome = outcome;
  if (reason !== undefined) {
    record.reason = reason;
    record.open_items.push(reason);
  }
  record.timing.cycle_time_ms = timer.elapsedMs();
  record.finished_at = new Date().toISOString();
  const evidencePath = writeTaskRecord(ctx.run, record);

  setStatus(task, outcome);
  const rounds = record.fix_rounds === 0 ? "" : ` after ${record.fix_rounds} fix round${record.fix_rounds === 1 ? "" : "s"}`;
  appendComment(task, reason === undefined ? `handed-off on branch ${branch}; no new guardrail findings${rounds}.` : `ready-for-human: ${reason}. Branch ${branch} kept.`);
  return { kind: "task", task, outcome, branch, reason, evidencePath };
}
