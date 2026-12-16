import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Sandbox } from "@ai-hero/sandcastle";
import { COMPLETION_SIGNAL, usesAntigravity, type Agents } from "./agents.js";
import { fileSafe, handoffSummary, writeTaskRecord, type GateStage, type Outcome, type Role, type RunFolder, type TaskRunRecord } from "./evidence.js";
import {
  baselineRecord,
  createGuardrailGate,
  type GatedRun,
  type GuardrailBaseline,
  type GuardrailGate,
} from "./guardrail.js";
import { openSafetySession, type SafetySession } from "./hooks.js";
import { git } from "./git.js";
import { runIteration } from "./iteration.js";
import type { WorktreeLeaseManager } from "./worktree.js";
import { createPhaseTimer, type PhaseTimer } from "./timing.js";
import { fixPrompt, implementerPrompt, reviewerPrompt } from "./prompts.js";
import { openReviewItems, parseReview } from "./review.js";
import { appendComment, setStatus, type Task } from "./task-source.js";

export interface TaskRunContext {
  repoRoot: string;
  baseBranch: string;
  run: RunFolder;
  agents: Agents;
  idleTimeoutSeconds: number;
  worktrees: WorktreeLeaseManager;
  guardrailGate?: GuardrailGate;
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
  gate: GuardrailGate;
  baselines: GuardrailBaseline[];
  baseCommit?: string;
  selfCheckCommand: string;
  timer: PhaseTimer;
}

async function iterate(
  b: Build,
  role: Role,
  prompt: (repoContext: string | undefined) => string,
  options: { fixRound?: number; includeDiff?: boolean } = {},
): Promise<{ problem?: string; commits: number; stdout: string; logFile: string }> {
  const { fixRound, includeDiff } = options;
  const logFile = path.join(b.ctx.run.dir, `${fileSafe(b.task.id)}.${role}${fixRound ? `.fix-${fixRound}` : ""}.log`);
  const out = await runIteration({
    role,
    ...(fixRound ? { fixRound } : {}),
    agents: b.ctx.agents,
    environment: { kind: "shared", sandbox: b.sandbox, session: b.session },
    repoContext: {
      branch: b.record.branch,
      baseBranch: b.ctx.baseBranch,
      ...(b.baseCommit ? { baseCommit: b.baseCommit } : {}),
      ...(includeDiff ? { includeDiff: true } : {}),
    },
    prompt,
    logFile,
    idleTimeoutSeconds: b.ctx.idleTimeoutSeconds,
    completionSignal: COMPLETION_SIGNAL,
    checkDirty: true,
    timer: b.timer,
  });
  b.record.iterations.push({
    role,
    ...(fixRound ? { fix_round: fixRound } : {}),
    agent: out.agent.name,
    model: out.agent.model,
    ...(out.agent.effort ? { effort: out.agent.effort } : {}),
    completion_signal: out.completionSignal,
    commits: out.commits,
    log_file: out.logFile,
    usage: out.usage,
  });
  return {
    ...(out.problem ? { problem: out.problem } : {}),
    commits: out.commits.length,
    stdout: out.stdout,
    logFile: out.logFile,
  };
}

async function review(b: Build): Promise<{ problem?: string; commits: number }> {
  const { stdout, logFile, ...outcome } = await iterate(
    b,
    "reviewer",
    (repoContext) => reviewerPrompt(b.task, b.ctx.baseBranch, b.selfCheckCommand, repoContext),
    { includeDiff: true },
  );
  b.record.review = parseReview(stdout);
  b.record.open_items.push(
    ...(b.record.review.parsed ? [] : [`The Reviewer's findings block was missing or unreadable (see ${logFile}).`]),
    ...openReviewItems(b.record.review),
  );
  return outcome;
}

async function implement(
  b: Build,
  prompt: (repoContext: string | undefined) => string,
  options?: { fixRound?: number; includeDiff?: boolean },
): Promise<{ problem?: string; commits: number }> {
  const { problem, commits } = await iterate(b, "implementer", prompt, options);
  return { problem, commits };
}

async function gateAndFix(b: Build, after: Role): Promise<string | undefined> {
  const gate = async (stage: GateStage) => {
    const outcome = await b.timer.measure({ phase: "gate", after: stage, ...(stage === "fix" ? { fix_round: b.record.fix_rounds } : {}) }, () =>
      b.gate.evaluate(b.sandbox.worktreePath, { baseCommit: b.baseCommit, baselines: b.baselines }),
    );
    for (const g of outcome.results) b.record.guardrail_runs.push({ ...g, after: stage, ...(stage === "fix" ? { fix_round: b.record.fix_rounds } : {}) });
    return outcome;
  };
  let outcome = await gate(after);
  while (!outcome.passed) {
    const engineErrored = outcome.results.some((g) => g.status === "error");
    if (engineErrored) return describeGuardrails(outcome.results);
    if (b.record.fix_rounds >= MAX_FIX_ROUNDS) return `still failing after ${MAX_FIX_ROUNDS} fix rounds: ${describeGuardrails(outcome.results)}`;
    const round = ++b.record.fix_rounds;
    const { problem } = await implement(
      b,
      (fixContext) => fixPrompt(b.task, outcome.results, round, MAX_FIX_ROUNDS, b.selfCheckCommand, fixContext),
      { fixRound: round, includeDiff: true },
    );
    if (problem) return problem;
    outcome = await gate("fix");
  }
  return undefined;
}

function fastReadHeadSha(cwd: string): string | undefined {
  try {
    const dotGit = path.join(cwd, ".git");
    let gitDir: string;
    let commonDir: string;
    if (statSync(dotGit).isDirectory()) {
      gitDir = dotGit;
      commonDir = dotGit;
    } else {
      const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
      if (!match) return undefined;
      gitDir = path.resolve(cwd, match[1]!.trim());
      const commonFile = path.join(gitDir, "commondir");
      commonDir = existsSync(commonFile) ? path.resolve(gitDir, readFileSync(commonFile, "utf8").trim()) : gitDir;
    }
    const head = readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
    if (/^[0-9a-f]{40}$/i.test(head)) return head;
    const refMatch = /^ref:\s*(.+)$/.exec(head);
    if (!refMatch) return undefined;
    const refPath = path.join(commonDir, ...refMatch[1]!.trim().split("/"));
    if (existsSync(refPath)) {
      const sha = readFileSync(refPath, "utf8").trim();
      if (/^[0-9a-f]{40}$/i.test(sha)) return sha;
    }
  } catch {}
  return undefined;
}

async function resolveHeadSha(cwd: string): Promise<string | undefined> {
  return fastReadHeadSha(cwd) ?? ((await git(cwd, "rev-parse", "--verify", "-q", "HEAD")).stdout.trim() || undefined);
}

function hasHostGitEmail(): boolean {
  const cfg = process.env.GIT_CONFIG_GLOBAL;
  if (!cfg || !existsSync(cfg)) return false;
  try {
    let inUserSection = false;
    let email = "";
    for (const rawLine of readFileSync(cfg, "utf8").split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
      if (line.startsWith("[")) {
        inUserSection = /^\[\s*user\s*\]$/i.test(line);
        continue;
      }
      if (!inUserSection) continue;
      const entry = /^email\s*=\s*(.*)$/i.exec(line);
      if (!entry) continue;
      email = entry[1]!.replace(/\s*[#;].*$/, "").trim().replace(/^"(.*)"$/, "$1").trim();
    }
    return email !== "";
  } catch {
    return false;
  }
}

async function commitSummary(b: Build, message: string): Promise<string | undefined> {
  const cwd = b.sandbox.worktreePath;
  const file = path.join(b.ctx.run.dir, `${fileSafe(b.task.id)}.handoff-message.txt`);
  writeFileSync(file, message + "\n");
  const hasIdentity = hasHostGitEmail() || (await git(cwd, "config", "user.email")).stdout.trim() !== "";
  const identity = hasIdentity ? [] : ["-c", "user.name=Turbo", "-c", "user.email=turbo@localhost"];
  const commit = await git(cwd, ...identity, "commit", "--allow-empty", SKIP_TARGET_GIT_HOOKS, "-q", "-F", file);
  if (commit.exitCode !== 0) return undefined;
  return resolveHeadSha(cwd);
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
    const lease = await timer.measure({ phase: "worktree" }, () =>
      ctx.worktrees.acquire({ branch, baseBranch: ctx.baseBranch }),
    );
    const { sandbox } = lease;
    try {
      const gate = ctx.guardrailGate ?? createGuardrailGate({ repoRoot: ctx.repoRoot });
      const baseCommit = await resolveHeadSha(sandbox.worktreePath);
      const { baselines } = await timer.measure({ phase: "guardrail_baseline" }, () =>
        gate.prepareBaseline(sandbox.worktreePath, { baseCommit }),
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
        const { command } = gate.stageSelfCheck(ctx.run.dir, task.id, {
          worktreePath: sandbox.worktreePath,
          ...(baseCommit ? { baseCommit } : {}),
          baselines,
        });
        return { installedSession: installed, selfCheckCommand: command };
      });
      session = installedSession;
      const build: Build = { task, ctx, sandbox, session, record, gate, baselines, baseCommit, selfCheckCommand, timer };
      const { problem, commits } = await implement(build, (implementerContext) =>
        implementerPrompt(task, selfCheckCommand, implementerContext),
      );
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
      await timer.measure({ phase: "cleanup" }, async () => {
        session?.close();
        await lease.release();
      });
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
