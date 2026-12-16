import { claudeCode, type AgentProvider } from "@ai-hero/sandcastle";
import { antigravityAgents, antigravityCli, type AntigravityAgentsOptions } from "./agy-adapter.js";
import type { SafetyHookConfig } from "./hooks.js";
import { loadTurboModelConfig, type EffortLevel, type RoleModelConfig } from "./model-config.js";

/** Supported agent backends selectable from the Turbo CLI. */
export type AgentBackend = "claude" | "agy";

export { antigravityAgents, antigravityCli };

/**
 * An agent provider plus the labels recorded in the evidence record. A provider that needs the session's safety
 * hooks (every real agent) is given as a function of the session; Turbo calls it once per agent invocation.
 */
export interface AgentConfig {
  provider: AgentProvider | ((session: SafetyHookConfig) => AgentProvider);
  name: string;
  model: string;
  effort?: EffortLevel;
}

export const providerFor = (agent: AgentConfig, session: SafetyHookConfig): AgentProvider =>
  typeof agent.provider === "function" ? agent.provider(session) : agent.provider;

/** Whether any of the given role configurations runs on the Antigravity CLI backend. */
export const usesAntigravity = (...configs: (AgentConfig | undefined)[]): boolean =>
  configs.some((c) => c?.name === "antigravity");

export interface Agents {
  implementer: AgentConfig;
  /** Optional role used for guardrail fix rounds; defaults to `implementer` when omitted. */
  fix?: AgentConfig;
  reviewer: AgentConfig;
  /** Needed when more than one task is ready. */
  orchestrator?: AgentConfig;
}

export const COMPLETION_SIGNAL = "<promise>COMPLETE</promise>";

function claudeRole(role: RoleModelConfig): AgentConfig {
  const effort = role.effort;
  return {
    provider: (session) =>
      claudeCode(role.model, {
        ...(effort ? { effort: effort as "low" | "medium" | "high" | "max" } : {}),
        permissionMode: "auto",
        captureSessions: false,
        config: session.settings,
      }),
    name: "claude-code",
    model: role.model,
    ...(effort ? { effort } : {}),
  };
}

/** Select Turbo's agent set for the chosen backend (`claude` or `agy`), loading role models from config. */
export function agentsFor(backend: AgentBackend, options?: AntigravityAgentsOptions): Agents {
  return backend === "agy" ? antigravityAgents(options) : defaultAgents(options?.configPath);
}

/**
 * Default Claude Code agents loaded from `turbo.config.json` (or `configPath`), always in auto permission mode,
 * always with the session's safety hooks. No role captures or resumes a session, so every invocation starts fresh.
 */
export function defaultAgents(configPath?: string): Agents {
  const roles = loadTurboModelConfig(configPath).backends.claude;
  return {
    implementer: claudeRole(roles.implementer),
    fix: claudeRole(roles.fix ?? roles.implementer),
    reviewer: claudeRole(roles.reviewer),
    orchestrator: claudeRole(roles.orchestrator),
  };
}
