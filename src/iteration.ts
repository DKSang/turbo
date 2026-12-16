import type { Sandbox } from "@ai-hero/sandcastle";
import { providerFor, usesAntigravity, type AgentConfig, type Agents } from "./agents.js";
import type { Role } from "./evidence.js";
import { git } from "./git.js";
import { openSafetySession, type HookDenial, type SafetySession } from "./hooks.js";
import type { EffortLevel } from "./model-config.js";
import { reapAgentProcesses } from "./process-tree.js";
import { buildRepoContextSnapshot } from "./repo-context.js";
import type { PhaseTimer } from "./timing.js";
import { tapUsage, type IterationUsage } from "./usage.js";
import type { WorktreeLeaseManager } from "./worktree.js";

type IterationRole = Role | "orchestrator";
type ResolvableRole = IterationRole | "fix";

interface SharedIterationEnvironment {
  kind: "shared";
  sandbox: Sandbox;
  session: SafetySession;
}

interface ManagedIterationEnvironment {
  kind: "managed";
  worktrees: WorktreeLeaseManager;
  repoRoot: string;
  runDir: string;
  taskId: string;
  branch: string;
  baseBranch: string;
  deleteBranchOnRelease?: boolean;
}

interface IterationRepoContext {
  branch: string;
  baseBranch: string;
  baseCommit?: string;
  includeDiff?: boolean;
}

interface RunIterationOptions {
  role: IterationRole;
  fixRound?: number;
  agents: Agents;
  environment: SharedIterationEnvironment | ManagedIterationEnvironment;
  prompt: string | ((repoContext: string | undefined) => string | Promise<string>);
  repoContext?: IterationRepoContext;
  logFile: string;
  idleTimeoutSeconds: number;
  completionSignal?: string;
  checkDirty?: boolean;
  timer?: PhaseTimer;
}

interface IterationResult {
  agent: { name: string; model: string; effort?: EffortLevel };
  stdout: string;
  logFile: string;
  commits: string[];
  completionSignal: boolean;
  dirty: boolean;
  problem?: string;
  usage: IterationUsage;
  durationMs: number;
  hookDenials: HookDenial[];
}

function roleLabel(role: IterationRole, fixRound?: number): string {
  const name = role === "implementer" ? "Implementer" : role === "reviewer" ? "Reviewer" : "Orchestrator";
  return `the ${name}${fixRound ? ` in fix round ${fixRound}` : ""}`;
}

function describeProblem(role: IterationRole, fixRound: number | undefined, missingSignal: boolean, dirty: boolean): string | undefined {
  const who = roleLabel(role, fixRound);
  if (missingSignal) return `${who} ended without the completion signal`;
  if (dirty) return `${who} left uncommitted changes`;
  return undefined;
}

/** Resolve the configured agent for a role, falling back from `fix` to `implementer` when omitted. */
export function resolveRoleAgent(agents: Agents, role: ResolvableRole, fixRound?: number): AgentConfig | undefined {
  if (role === "fix" || (role === "implementer" && fixRound !== undefined && fixRound > 0)) {
    return agents.fix ?? agents.implementer;
  }
  return agents[role];
}

/**
 * Execute one Agent Iteration across either a caller-owned worktree lease and safety session (Build loop)
 * or a managed single-shot lease and safety session (Orchestrator). Handles role resolution, optional
 * Target repo context snapshot injection, usage tapping, process-tree reaping, dirty-tree checking, and timing.
 */
export async function runIteration(options: RunIterationOptions): Promise<IterationResult> {
  const agent = resolveRoleAgent(options.agents, options.role, options.fixRound);
  if (!agent) throw new Error(`no agent configured for role "${options.role}"`);
  const agentMeta = { name: agent.name, model: agent.model, ...(agent.effort ? { effort: agent.effort } : {}) };

  const execute = async (): Promise<IterationResult> => {
    const startedAt = performance.now();
    const runWith = async (sandbox: Sandbox, session: SafetySession): Promise<IterationResult> => {
      const snapshot = options.repoContext
        ? await buildRepoContextSnapshot({
            worktreePath: sandbox.worktreePath,
            branch: options.repoContext.branch,
            baseBranch: options.repoContext.baseBranch,
            ...(options.repoContext.baseCommit ? { baseCommit: options.repoContext.baseCommit } : {}),
            ...(options.repoContext.includeDiff ? { includeDiff: true } : {}),
          })
        : undefined;
      const prompt = typeof options.prompt === "function" ? await options.prompt(snapshot) : options.prompt;
      const tap = tapUsage(providerFor(agent, session));
      const result = await reapAgentProcesses(() =>
        sandbox.run({
          agent: tap.provider,
          prompt,
          maxIterations: 1,
          ...(options.completionSignal ? { completionSignal: options.completionSignal } : {}),
          idleTimeoutSeconds: options.idleTimeoutSeconds,
          logging: { type: "file", path: options.logFile },
        }),
      );
      const dirty = options.checkDirty ? (await git(sandbox.worktreePath, "status", "--porcelain")).stdout.trim() !== "" : false;
      const completionSignal = result.completionSignal !== undefined;
      const problem = describeProblem(options.role, options.fixRound, options.completionSignal !== undefined && !completionSignal, dirty);
      return {
        agent: agentMeta,
        stdout: result.stdout,
        logFile: options.logFile,
        commits: result.commits.map((c) => c.sha),
        completionSignal,
        dirty,
        ...(problem ? { problem } : {}),
        usage: tap.usage(),
        durationMs: Math.round(performance.now() - startedAt),
        hookDenials: session.readDenials(),
      };
    };

    if (options.environment.kind === "shared") {
      return runWith(options.environment.sandbox, options.environment.session);
    }

    const env = options.environment;
    const lease = await env.worktrees.acquire({
      branch: env.branch,
      baseBranch: env.baseBranch,
      ...(env.deleteBranchOnRelease ? { deleteBranchOnRelease: true } : {}),
    });
    let session: SafetySession | undefined;
    let outcome: IterationResult;
    try {
      session = await openSafetySession({
        repoRoot: env.repoRoot,
        worktreePath: lease.worktreePath,
        runDir: env.runDir,
        taskId: env.taskId,
        antigravity: usesAntigravity(agent),
      });
      outcome = await runWith(lease.sandbox, session);
    } finally {
      session?.close();
      await lease.release();
    }
    return {
      ...outcome,
      durationMs: Math.round(performance.now() - startedAt),
      hookDenials: session ? session.readDenials() : outcome.hookDenials,
    };
  };

  if (options.timer && options.role !== "orchestrator") {
    return options.timer.measure(
      { phase: "iteration", role: options.role, ...(options.fixRound ? { fix_round: options.fixRound } : {}) },
      execute,
    );
  }
  return execute();
}
