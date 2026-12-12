import { claudeCode, type AgentProvider } from "@ai-hero/sandcastle";
import type { SafetySession } from "./hooks.js";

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
}

export const COMPLETION_SIGNAL = "<promise>COMPLETE</promise>";

/** Default agents: Claude Code, always in auto permission mode, always with the session's safety hooks. */
export function defaultAgents(): Agents {
  const model = "claude-sonnet-5-5";
  return {
    implementer: {
      provider: (session) => claudeCode(model, { effort: "high", permissionMode: "auto", captureSessions: false, config: session.settings }),
      name: "claude-code",
      model,
    },
  };
}
