import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  createRunFolder,
  fileSafe,
  handoffSummary,
  writeTaskRecord,
  type GateStage,
  type Outcome,
  type TaskRunRecord,
} from "./evidence.js";
import { git } from "./git.js";
import {
  baselineRecord,
  createGuardrailGate,
  describeGuardrails,
  pythonExe,
  turboRoot,
  type GuardrailBaseline,
} from "./guardrail.js";
import { cleanupAntigravityHooks, openSafetySession, readDenialLog } from "./hooks.js";
import { openReviewItems, parseReview } from "./review.js";
import { findStale } from "./stale.js";
import { ensureExcluded, inspectTarget, PreflightError } from "./target-repo.js";
import { commitSummary, MAX_FIX_ROUNDS, taskBranch } from "./task-runner.js";
import { appendComment, loadTasks, resolveBlockers, selectReady, setStatus } from "./task-source.js";
import { createPhaseTimer } from "./timing.js";
import type { IterationUsage } from "./usage.js";

const execFileAsync = promisify(execFile);

const SWARM_USAGE: IterationUsage = {
  input_tokens: null,
  output_tokens: null,
  cache_read_tokens: null,
  cache_write_tokens: null,
  turns: null,
  total_cost_usd: null,
  unavailable_reason: "usage is tracked in the Antigravity Swarm session",
};

interface SwarmPreparedTask {
  taskId: string;
  title: string;
  taskPath: string;
  relPath: string;
  branch: string;
  blockedBy: string[];
  resolvedBlockers: string[];
  selfCheckSpecPath: string;
  selfCheckCommand: string;
  policyPath: string;
  denialLog: string;
}

interface SwarmStaleTask {
  taskId: string;
  relPath: string;
  branch: string;
  branchExists: boolean;
  lastRun?: { id: string; pid: number };
}

interface SwarmManifest {
  schemaVersion: 1;
  runId: string | null;
  runDir: string | null;
  manifestPath: string | null;
  repoRoot: string;
  baseBranch: string;
  baseCommit: string;
  preparedAt: string;
  baselinePath: string | null;
  baselineCached: boolean;
  baselineSummary: ReturnType<typeof baselineRecord>[];
  stale: SwarmStaleTask[];
  tasks: SwarmPreparedTask[];
}

interface SwarmPrepareOptions {
  targetRepo: string;
  out?: (line: string) => void;
  python?: string;
}

interface SwarmStageHooksOptions {
  manifestPath: string;
  taskId: string;
  worktreePath: string;
  out?: (line: string) => void;
  python?: string;
}

interface SwarmStageHooksResult {
  schemaVersion: 1;
  runId: string;
  taskId: string;
  worktreePath: string;
  policyPath: string;
  denialLog: string;
  hooksPath: string;
  settingsPath: string;
}

interface SwarmHandoffOptions {
  manifestPath: string;
  taskId: string;
  worktreePath: string;
  reviewFile?: string;
  fixRounds?: number;
  out?: (line: string) => void;
  python?: string;
}

interface SwarmHandoffResult {
  schemaVersion: 1;
  runId: string;
  taskId: string;
  branch: string;
  outcome: Outcome;
  evidencePath: string;
  handoffCommit?: string;
  reason?: string;
  newErrors: number;
  hookDenials: number;
  fixRounds: number;
  validated: boolean;
}

const stagedHooksMarkerPath = (runDir: string, taskId: string): string =>
  path.join(runDir, "swarm", `${fileSafe(taskId)}.staged-hooks.json`);

function loadManifest(manifestPath: string): SwarmManifest {
  if (!existsSync(manifestPath)) throw new PreflightError(`Manifest not found: ${manifestPath}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (e) {
    throw new PreflightError(`Manifest is unreadable: ${(e as Error).message}`);
  }
  const m = parsed as Partial<SwarmManifest>;
  if (
    !m ||
    typeof m !== "object" ||
    m.schemaVersion !== 1 ||
    typeof m.runId !== "string" ||
    !m.runId ||
    typeof m.runDir !== "string" ||
    !m.runDir ||
    typeof m.repoRoot !== "string" ||
    !m.repoRoot ||
    typeof m.baseBranch !== "string" ||
    !m.baseBranch ||
    typeof m.baseCommit !== "string" ||
    !m.baseCommit ||
    typeof m.preparedAt !== "string" ||
    !m.preparedAt ||
    typeof m.baselinePath !== "string" ||
    !m.baselinePath ||
    !Array.isArray(m.tasks)
  ) {
    throw new PreflightError(`Invalid swarm manifest: ${manifestPath}`);
  }
  return m as SwarmManifest;
}

function loadStagedBaselines(baselinePath: string): GuardrailBaseline[] {
  if (!existsSync(baselinePath)) throw new PreflightError(`Staged baseline not found: ${baselinePath}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(baselinePath, "utf8"));
  } catch (e) {
    throw new PreflightError(`Staged baseline is unreadable: ${(e as Error).message}`);
  }
  const payload = parsed as { schemaVersion?: unknown; baselines?: unknown };
  if (!payload || typeof payload !== "object" || payload.schemaVersion !== 1 || !Array.isArray(payload.baselines)) {
    throw new PreflightError(`Invalid staged baseline: ${baselinePath}`);
  }
  return payload.baselines as GuardrailBaseline[];
}

async function resolveWorktreeRoot(worktreePath: string): Promise<string> {
  if (!existsSync(worktreePath)) throw new PreflightError(`Worktree path does not exist: ${worktreePath}`);
  const top = await git(realpathSync.native(worktreePath), "rev-parse", "--show-toplevel");
  if (top.exitCode !== 0 || !top.stdout.trim()) {
    throw new PreflightError(`Worktree is not a git repository: ${worktreePath}`);
  }
  return realpathSync.native(top.stdout.trim());
}

async function syncBranchToTargetRepo(repoRoot: string, worktreeRoot: string, branch: string, commitSha: string): Promise<boolean> {
  const existing = await git(repoRoot, "rev-parse", "--verify", "-q", `refs/heads/${branch}`);
  if (existing.exitCode === 0 && existing.stdout.trim() === commitSha) return true;
  const hasCommit = (await git(repoRoot, "cat-file", "-e", `${commitSha}^{commit}`)).exitCode === 0;
  if (hasCommit) {
    const moved = await git(repoRoot, "branch", "-f", branch, commitSha);
    return moved.exitCode === 0;
  }
  const fetched = await git(repoRoot, "fetch", "--no-tags", worktreeRoot, `+HEAD:refs/heads/${branch}`);
  return fetched.exitCode === 0;
}

async function validateRunRecord(recordPath: string, python?: string, repoRoot?: string): Promise<void> {
  const script = path.join(turboRoot(), "harness", "validate_run_record.py");
  try {
    await execFileAsync(pythonExe(python, repoRoot), [script, recordPath], {
      encoding: "utf8",
      env: { ...process.env, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" },
    });
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; message: string };
    const detail = [err.stdout, err.stderr].filter(Boolean).join("\n").trim() || err.message;
    throw new Error(`Task run record failed schema validation: ${detail}`);
  }
}

/** Prepare a protected Swarm run folder, compute or load the Guardrail baseline, stage per-task self-check specs and hook policies, mark ready tasks `in-progress`, and emit the JSON manifest. */
export async function swarmPrepare(options: SwarmPrepareOptions): Promise<{ exitCode: 0 | 1; manifest?: SwarmManifest }> {
  const out = options.out ?? ((l: string) => console.log(l));
  try {
    const target = await inspectTarget(options.targetRepo);
    const allTasks = loadTasks(target.root);
    if (allTasks.length === 0) {
      throw new PreflightError(`No tasks found: expected .scratch/<feature>/issues/*.md in ${target.root}`);
    }
    const baseCommit = (await git(target.root, "rev-parse", "--verify", "HEAD")).stdout.trim();
    const staleFound = await findStale(target.root, allTasks);
    const stale: SwarmStaleTask[] = staleFound.map((s) => ({
      taskId: s.task.id,
      relPath: s.task.relPath,
      branch: s.branch,
      branchExists: s.branchExists,
      ...(s.lastRun ? { lastRun: s.lastRun } : {}),
    }));
    const ready = selectReady(allTasks);
    const preparedAt = new Date().toISOString();

    if (ready.length === 0) {
      const manifest: SwarmManifest = {
        schemaVersion: 1,
        runId: null,
        runDir: null,
        manifestPath: null,
        repoRoot: target.root,
        baseBranch: target.baseBranch,
        baseCommit,
        preparedAt,
        baselinePath: null,
        baselineCached: false,
        baselineSummary: [],
        stale,
        tasks: [],
      };
      out(JSON.stringify(manifest, null, 2));
      return { exitCode: 0, manifest };
    }

    await ensureExcluded(target.root, [".sandcastle/", ".turbo/"]);
    const run = createRunFolder(target.root);
    const gate = createGuardrailGate({
      repoRoot: target.root,
      ...(options.python ? { python: options.python } : {}),
    });
    const baselineOutcome = await gate.prepareBaseline(target.root, { baseCommit });
    const errored = baselineOutcome.baselines.filter((b) => b.result.status === "error");
    if (errored.length > 0) {
      const detail = errored.map((b) => `${b.result.layer}: ${b.result.error ?? "unknown error"}`).join("; ");
      throw new PreflightError(`Guardrail baseline failed: ${detail}`);
    }

    const swarmDir = path.join(run.dir, "swarm");
    mkdirSync(swarmDir, { recursive: true });
    const baselinePath = path.join(swarmDir, "baseline.json");
    writeFileSync(baselinePath, JSON.stringify({ schemaVersion: 1, baseCommit, baselines: baselineOutcome.baselines }, null, 2) + "\n", "utf8");

    const preparedTasks: SwarmPreparedTask[] = [];
    for (const task of ready) {
      const session = await openSafetySession({
        repoRoot: target.root,
        worktreePath: target.root,
        runDir: run.dir,
        taskId: task.id,
        antigravity: false,
        ...(options.python ? { python: options.python } : {}),
      });
      const staged = gate.stageSelfCheck(run.dir, task.id, {
        worktreePath: target.root,
        baseCommit,
        baselines: baselineOutcome.baselines,
      });
      preparedTasks.push({
        taskId: task.id,
        title: task.title,
        taskPath: task.path,
        relPath: task.relPath,
        branch: taskBranch(task),
        blockedBy: task.blockedBy,
        resolvedBlockers: resolveBlockers(task, allTasks).map((b) => b.id),
        selfCheckSpecPath: staged.specPath,
        selfCheckCommand: `${staged.command} --worktree .`,
        policyPath: session.policyPath,
        denialLog: session.denialLog,
      });
    }

    const manifestPath = path.join(swarmDir, "manifest.json");
    const manifest: SwarmManifest = {
      schemaVersion: 1,
      runId: run.id,
      runDir: run.dir,
      manifestPath,
      repoRoot: target.root,
      baseBranch: target.baseBranch,
      baseCommit,
      preparedAt,
      baselinePath,
      baselineCached: baselineOutcome.cached,
      baselineSummary: baselineOutcome.baselines.map(baselineRecord),
      stale,
      tasks: preparedTasks,
    };
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");

    for (const task of ready) setStatus(task, "in-progress");

    out(JSON.stringify(manifest, null, 2));
    return { exitCode: 0, manifest };
  } catch (e) {
    if (e instanceof PreflightError || (e instanceof Error && e.message.startsWith("safety hooks"))) {
      out(`turbo swarm prepare: ${e.message}`);
      return { exitCode: 1 };
    }
    throw e;
  }
}

/** Compile a task's safety policy pinned to `options.worktreePath` and stage git-excluded `.agents/hooks.json` for an Implementer worktree. */
export async function swarmStageHooks(options: SwarmStageHooksOptions): Promise<{ exitCode: 0 | 1; result?: SwarmStageHooksResult }> {
  const out = options.out ?? ((l: string) => console.log(l));
  try {
    const manifest = loadManifest(options.manifestPath);
    const prepared = manifest.tasks.find((t) => t.taskId === options.taskId);
    if (!prepared) {
      throw new PreflightError(`Task ${options.taskId} is not listed in manifest ${options.manifestPath}`);
    }
    const worktreeRoot = await resolveWorktreeRoot(options.worktreePath);
    const priorDenials = existsSync(prepared.denialLog) ? readFileSync(prepared.denialLog, "utf8") : "";
    const session = await openSafetySession({
      repoRoot: manifest.repoRoot,
      worktreePath: worktreeRoot,
      runDir: manifest.runDir!,
      taskId: prepared.taskId,
      antigravity: true,
      ...(options.python ? { python: options.python } : {}),
    });
    if (priorDenials.trim() !== "") {
      writeFileSync(session.denialLog, priorDenials, "utf8");
    }
    const staged = session.antigravity!;
    const markerPath = stagedHooksMarkerPath(manifest.runDir!, prepared.taskId);
    mkdirSync(path.dirname(markerPath), { recursive: true });
    writeFileSync(
      markerPath,
      JSON.stringify(
        {
          worktreePath: worktreeRoot,
          hooksPath: staged.hooksPath,
          settingsPath: staged.settingsPath,
          policyPath: session.policyPath,
          denialLog: session.denialLog,
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    const result: SwarmStageHooksResult = {
      schemaVersion: 1,
      runId: manifest.runId!,
      taskId: prepared.taskId,
      worktreePath: worktreeRoot,
      policyPath: session.policyPath,
      denialLog: session.denialLog,
      hooksPath: staged.hooksPath,
      settingsPath: staged.settingsPath,
    };
    out(JSON.stringify(result, null, 2));
    return { exitCode: 0, result };
  } catch (e) {
    if (e instanceof PreflightError || (e instanceof Error && e.message.startsWith("safety hooks"))) {
      out(`turbo swarm stage-hooks: ${e.message}`);
      return { exitCode: 1 };
    }
    throw e;
  }
}

/** Verify an Implementer's branch unconditionally through Turbo's two-layer differential Guardrail gate, emit a schema-valid ADR-0002 Task run record, update Task status, and create the Handoff branch summary commit on pass. */
export async function swarmHandoff(options: SwarmHandoffOptions): Promise<{ exitCode: 0 | 1 | 2; result?: SwarmHandoffResult }> {
  const out = options.out ?? ((l: string) => console.log(l));
  try {
    const fixRounds = options.fixRounds ?? 0;
    if (!Number.isInteger(fixRounds) || fixRounds < 0) {
      throw new PreflightError(`Invalid fix rounds count: ${String(options.fixRounds)}`);
    }
    const manifest = loadManifest(options.manifestPath);
    const prepared = manifest.tasks.find((t) => t.taskId === options.taskId);
    if (!prepared) {
      throw new PreflightError(`Task ${options.taskId} is not listed in manifest ${options.manifestPath}`);
    }
    const baselines = loadStagedBaselines(manifest.baselinePath!);
    const worktreeRoot = await resolveWorktreeRoot(options.worktreePath);
    const hostTask = loadTasks(manifest.repoRoot).find((t) => t.id === options.taskId);
    if (!hostTask) {
      throw new PreflightError(`Task file for ${options.taskId} not found in ${manifest.repoRoot}`);
    }

    let reviewText: string | undefined;
    if (options.reviewFile !== undefined) {
      if (!existsSync(options.reviewFile)) {
        throw new PreflightError(`Review file not found: ${options.reviewFile}`);
      }
      reviewText = readFileSync(options.reviewFile, "utf8");
    }

    const markerPath = stagedHooksMarkerPath(manifest.runDir!, prepared.taskId);
    if (existsSync(markerPath)) {
      try {
        const marker = JSON.parse(readFileSync(markerPath, "utf8")) as { worktreePath?: string };
        if (marker.worktreePath && marker.worktreePath !== worktreeRoot) {
          cleanupAntigravityHooks(marker.worktreePath);
        }
      } catch {}
      rmSync(markerPath, { force: true });
    }
    cleanupAntigravityHooks(worktreeRoot);

    const handoffStartedAt = new Date();
    const preparedMs = Date.parse(manifest.preparedAt);
    const swarmMs = Number.isFinite(preparedMs) ? Math.max(0, handoffStartedAt.getTime() - preparedMs) : 0;
    const timer = createPhaseTimer();
    timer.phases.push({
      phase: "iteration",
      role: "implementer",
      started_at: manifest.preparedAt,
      duration_ms: swarmMs,
    });

    const denials = readDenialLog(prepared.denialLog);
    const record: TaskRunRecord = {
      schema_version: 1,
      run_id: manifest.runId!,
      task: { id: hostTask.id, title: hostTask.title, path: hostTask.relPath },
      branch: prepared.branch,
      base_branch: manifest.baseBranch,
      started_at: manifest.preparedAt,
      finished_at: "",
      outcome: "ready-for-human",
      iterations: [],
      timing: { cycle_time_ms: 0, phases: timer.phases },
      guardrail_baseline: baselines.map(baselineRecord),
      guardrail_runs: [],
      hook_denials: denials,
      fix_rounds: fixRounds,
      open_items: [],
    };

    if (reviewText !== undefined) {
      const review = parseReview(reviewText);
      record.review = review;
      if (!review.parsed) {
        record.open_items.push(`The Reviewer's findings block was missing or unreadable (see ${options.reviewFile}).`);
      }
      record.open_items.push(...openReviewItems(review));
    }

    const verification = await timer.measure({ phase: "worktree" }, async () => {
      const status = await git(worktreeRoot, "status", "--porcelain");
      const dirty = status.exitCode !== 0 || status.stdout.trim() !== "";
      const headRes = await git(worktreeRoot, "rev-parse", "--verify", "-q", "HEAD");
      const headSha = headRes.exitCode === 0 ? headRes.stdout.trim() : "";
      const ancestor = headSha
        ? (await git(worktreeRoot, "merge-base", "--is-ancestor", manifest.baseCommit, "HEAD")).exitCode === 0
        : false;
      const revList = ancestor ? await git(worktreeRoot, "rev-list", "--reverse", `${manifest.baseCommit}..HEAD`) : undefined;
      const commits = revList && revList.exitCode === 0 ? revList.stdout.trim().split(/\r?\n/).filter(Boolean) : [];
      return { dirty, headSha, ancestor, commits };
    });

    record.iterations.push({
      role: "implementer",
      agent: "swarm",
      model: "swarm",
      completion_signal: verification.commits.length > 0 && !verification.dirty,
      commits: verification.commits,
      usage: SWARM_USAGE,
    });
    if (record.review) {
      record.iterations.push({
        role: "reviewer",
        agent: "swarm",
        model: "swarm",
        completion_signal: record.review.parsed,
        commits: [],
        usage: SWARM_USAGE,
      });
    }

    let reason: string | undefined;
    if (verification.dirty) {
      reason = "working tree has uncommitted changes";
    } else if (!verification.ancestor) {
      reason = `branch HEAD does not descend from base commit ${manifest.baseCommit.slice(0, 12)}`;
    } else if (verification.commits.length === 0) {
      reason = "no commits were made beyond base commit";
    }

    let newErrors = 0;
    if (reason === undefined) {
      const gateStage: GateStage = record.review ? "reviewer" : "implementer";
      const gate = createGuardrailGate({
        repoRoot: manifest.repoRoot,
        ...(options.python ? { python: options.python } : {}),
      });
      const evaluation = await timer.measure({ phase: "gate", after: gateStage }, () =>
        gate.evaluate(worktreeRoot, { baseCommit: manifest.baseCommit, baselines }),
      );
      for (const g of evaluation.results) {
        record.guardrail_runs.push({ ...g, after: gateStage });
        newErrors += g.new_errors;
      }
      if (!evaluation.passed) {
        reason = describeGuardrails(evaluation.results);
      }
    }

    if (reason === undefined) {
      await timer.measure({ phase: "handoff" }, async () => {
        const summary = handoffSummary(record, MAX_FIX_ROUNDS, swarmMs + timer.elapsedMs());
        const sha = await commitSummary(worktreeRoot, manifest.runDir!, hostTask.id, summary);
        if (!sha) {
          reason = "Turbo could not write the handoff summary commit";
          return;
        }
        const synced = await syncBranchToTargetRepo(manifest.repoRoot, worktreeRoot, prepared.branch, sha);
        if (!synced) {
          reason = `Turbo could not update handoff branch ${prepared.branch} in target repo`;
          return;
        }
        record.summary = summary;
        record.handoff_commit = sha;
      });
    } else if (verification.commits.length > 0 && verification.headSha) {
      await timer.measure({ phase: "handoff" }, async () => {
        await syncBranchToTargetRepo(manifest.repoRoot, worktreeRoot, prepared.branch, verification.headSha);
      });
    }

    const outcome: Outcome = reason === undefined ? "handed-off" : "ready-for-human";
    record.outcome = outcome;
    if (reason !== undefined) {
      record.reason = reason;
      record.open_items.push(reason);
    }
    record.timing.cycle_time_ms = swarmMs + timer.elapsedMs();
    record.finished_at = new Date().toISOString();

    const evidencePath = writeTaskRecord({ id: manifest.runId!, dir: manifest.runDir! }, record);
    await validateRunRecord(evidencePath, options.python, manifest.repoRoot);

    setStatus(hostTask, outcome);
    const rounds = fixRounds === 0 ? "" : ` after ${fixRounds} fix round${fixRounds === 1 ? "" : "s"}`;
    appendComment(
      hostTask,
      outcome === "handed-off"
        ? `handed-off on branch ${prepared.branch}; no new guardrail findings${rounds}.`
        : `ready-for-human: ${reason}. Branch ${prepared.branch} kept.`,
    );

    const result: SwarmHandoffResult = {
      schemaVersion: 1,
      runId: manifest.runId!,
      taskId: hostTask.id,
      branch: prepared.branch,
      outcome,
      evidencePath,
      ...(record.handoff_commit ? { handoffCommit: record.handoff_commit } : {}),
      ...(reason ? { reason } : {}),
      newErrors,
      hookDenials: denials.length,
      fixRounds,
      validated: true,
    };
    out(JSON.stringify(result, null, 2));
    return { exitCode: outcome === "handed-off" ? 0 : 2, result };
  } catch (e) {
    if (e instanceof PreflightError) {
      out(`turbo swarm handoff: ${e.message}`);
      return { exitCode: 1 };
    }
    throw e;
  }
}
