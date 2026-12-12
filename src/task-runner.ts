import path from "node:path";
import { createSandbox } from "@ai-hero/sandcastle";
import { noSandbox } from "@ai-hero/sandcastle/sandboxes/no-sandbox";
import { COMPLETION_SIGNAL, providerFor, type Agents } from "./agents.js";
import { fileSafe, writeTaskRecord, type Outcome, type RunFolder, type TaskRunRecord } from "./evidence.js";
import { guardrailsPassed, runGuardrails, type GuardrailResult } from "./guardrail.js";
import { installSafetyHooks, readDenials, type SafetySession } from "./hooks.js";
import { implementerPrompt } from "./prompts.js";
import { appendComment, setStatus, type Task } from "./task-source.js";

export interface TaskRunContext {
  repoRoot: string;
  baseBranch: string;
  run: RunFolder;
  agents: Agents;
  idleTimeoutSeconds: number;
}

export interface TaskResult {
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

/** Run one task: Implementer in its own worktree, then the Turbo guardrail and the repo guardrail. Never throws for a task failure. */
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
    const sandbox = await createSandbox({ branch, baseBranch: ctx.baseBranch, sandbox: noSandbox(), cwd: ctx.repoRoot });
    try {
      // No agent starts without the safety hooks: if the policy cannot be compiled, the task fails here.
      session = await installSafetyHooks({ repoRoot: ctx.repoRoot, worktreePath: sandbox.worktreePath, runDir: ctx.run.dir, taskId: task.id });
      const agent = ctx.agents.implementer;
      const logFile = path.join(ctx.run.dir, `${fileSafe(task.id)}.implementer.log`);
      const result = await sandbox.run({
        agent: providerFor(agent, session),
        prompt: implementerPrompt(task),
        maxIterations: 1,
        completionSignal: COMPLETION_SIGNAL,
        idleTimeoutSeconds: ctx.idleTimeoutSeconds,
        logging: { type: "file", path: logFile },
      });
      record.iterations.push({
        role: "implementer",
        agent: agent.name,
        model: agent.model,
        completion_signal: result.completionSignal !== undefined,
        commits: result.commits.map((c) => c.sha),
        log_file: logFile,
      });

      const dirty = (await sandbox.exec("git status --porcelain")).stdout.trim();
      if (result.completionSignal === undefined) reason = "the Implementer ended without the completion signal";
      else if (dirty) reason = "the Implementer left uncommitted changes";
      else if (result.commits.length === 0) reason = "the Implementer made no commits";
      else {
        const guardrails = await runGuardrails(sandbox.worktreePath, { repoRoot: ctx.repoRoot });
        record.guardrail_runs.push(...guardrails.map((g) => ({ ...g, after: "implementer" as const })));
        if (!guardrailsPassed(guardrails)) reason = describeGuardrails(guardrails);
      }
    } finally {
      await sandbox.close();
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
  appendComment(task, reason === undefined ? `handed-off on branch ${branch}; guardrail passed.` : `ready-for-human: ${reason}. Branch ${branch} kept.`);
  return { task, outcome, branch, reason, evidencePath };
}
