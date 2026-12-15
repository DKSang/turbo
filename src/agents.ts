import { claudeCode, type AgentProvider } from "@ai-hero/sandcastle";
import { antigravityAgents, antigravityCli, type AntigravityAgentsOptions } from "./agy-adapter.js";
import type { SafetySession } from "./hooks.js";

/** Supported agent backends selectable from the Turbo CLI. */
export type AgentBackend = "claude" | "agy";

export { antigravityAgents, antigravityCli };

/**
 * An agent provider plus the labels recorded in the evidence record. A provider that needs the session's safety
 * hooks (every real agent) is given as a function of the session; Turbo calls it once per agent invocation.
 */
export interface AgentConfig {
  provider: AgentProvider | ((session: SafetySession) => AgentProvider);
  name: string;
  model: string;
}

export const providerFor = (agent: AgentConfig, session: SafetySession): AgentProvider =>
  typeof agent.provider === "function" ? agent.provider(session) : agent.provider;

export interface Agents {
  implementer: AgentConfig;
  reviewer: AgentConfig;
  /** Needed when more than one task is ready. */
  orchestrator?: AgentConfig;
}

export const COMPLETION_SIGNAL = "<promise>COMPLETE</promise>";

/** Select Turbo's agent set for the chosen backend (`claude` or `agy`). */
export function agentsFor(backend: AgentBackend, agyOptions?: AntigravityAgentsOptions): Agents {
  return backend === "agy" ? antigravityAgents(agyOptions) : defaultAgents();
}

/**
 * Default agents: Claude Code (Sonnet 5.5 builds, Opus 5.5 reviews and orchestrates), always in auto permission mode,
 * always with the session's safety hooks. No role captures or resumes a session, so every invocation (the Reviewer's
 * included) starts in a fresh context.
 */
export function defaultAgents(): Agents {
  const implementerModel = "claude-sonnet-5-5";
  const reviewerModel = "claude-opus-5-5";
  const orchestratorModel = "claude-opus-5-5";
  return {
    implementer: {
      provider: (session) => claudeCode(implementerModel, { effort: "high", permissionMode: "auto", captureSessions: false, config: session.settings }),
      name: "claude-code",
      model: implementerModel,
    },
    reviewer: {
      provider: (session) => claudeCode(reviewerModel, { effort: "medium", permissionMode: "auto", captureSessions: false, config: session.settings }),
      name: "claude-code",
      model: reviewerModel,
    },
    orchestrator: {
      provider: (session) => claudeCode(orchestratorModel, { effort: "medium", permissionMode: "auto", captureSessions: false, config: session.settings }),
      name: "claude-code",
      model: orchestratorModel,
    },
  };
}
