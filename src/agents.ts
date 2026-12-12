import { claudeCode, type AgentProvider } from "@ai-hero/sandcastle";

/** An agent provider plus the labels recorded in the evidence record. */
export interface AgentConfig {
  provider: AgentProvider;
  name: string;
  model: string;
}

export interface Agents {
  implementer: AgentConfig;
}

export const COMPLETION_SIGNAL = "<promise>COMPLETE</promise>";

/** Default agents: Claude Code, always in auto permission mode (never skip-permissions). */
export function defaultAgents(): Agents {
  const model = "claude-sonnet-5-5";
  return {
    implementer: {
      provider: claudeCode(model, { effort: "high", permissionMode: "auto", captureSessions: false }),
      name: "claude-code",
      model,
    },
  };
}
