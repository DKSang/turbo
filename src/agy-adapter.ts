import type { AgentProvider } from "@ai-hero/sandcastle";
import type { Agents } from "./agents.js";
import type { SafetyHookConfig } from "./hooks.js";
import { loadTurboModelConfig, type EffortLevel } from "./model-config.js";

/** Reasoning effort levels supported by Antigravity CLI (`--effort`). */
export type AntigravityEffort = EffortLevel;

/** Options for creating a Sandcastle `AgentProvider` backed by Antigravity CLI (`agy`). */
export interface AntigravityCliOptions {
  /** Optional reasoning effort level passed as `--effort`. */
  effort?: AntigravityEffort;
  /** Path to the per-session `--settings` JSON file. */
  settingsPath?: string;
  /** Path or command name for the `agy` binary. Defaults to `$TURBO_AGY_BIN` or `"agy"`. */
  bin?: string;
  /** Extra environment variables injected into the `agy` process. */
  env?: Record<string, string>;
  /** Additional CLI flags appended after Turbo's managed flags. */
  extraArgs?: readonly string[];
  /** Disable slash command and skill expansion in print mode (default `true`). */
  disableSlashCommands?: boolean;
}

/** Options for configuring the Antigravity CLI agent roles used by Turbo. */
export interface AntigravityAgentsOptions {
  /** Optional path to a Turbo model config JSON file (defaults to `turbo.config.json`). */
  configPath?: string;
  /** Model slug for the Implementer role. */
  implementerModel?: string;
  /** Model slug for the Fix role (defaults to configured `fix` or Implementer). */
  fixModel?: string;
  /** Model slug for the Reviewer role. */
  reviewerModel?: string;
  /** Model slug for the Orchestrator role. */
  orchestratorModel?: string;
  /** Optional reasoning effort override for the Implementer role. */
  implementerEffort?: AntigravityEffort;
  /** Optional reasoning effort override for the Fix role. */
  fixEffort?: AntigravityEffort;
  /** Optional reasoning effort override for the Reviewer role. */
  reviewerEffort?: AntigravityEffort;
  /** Optional reasoning effort override for the Orchestrator role. */
  orchestratorEffort?: AntigravityEffort;
  /** Path or command name for the `agy` binary. Defaults to `$TURBO_AGY_BIN` or `"agy"`. */
  bin?: string;
  /** Extra environment variables injected into every `agy` process. */
  env?: Record<string, string>;
}

const configuredAgyRoles = loadTurboModelConfig().backends.agy;

/** Default Antigravity model slug for the Implementer role (loaded from `turbo.config.json`). */
export const DEFAULT_AGY_IMPLEMENTER_MODEL = configuredAgyRoles.implementer.model;

/** Default Antigravity model slug for the Reviewer role (loaded from `turbo.config.json`). */
export const DEFAULT_AGY_REVIEWER_MODEL = configuredAgyRoles.reviewer.model;

/** Default Antigravity model slug for the Orchestrator role (loaded from `turbo.config.json`). */
export const DEFAULT_AGY_ORCHESTRATOR_MODEL = configuredAgyRoles.orchestrator.model;

const posixQuote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;

const isNonNegNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

function resolveAgyBin(explicit?: string): string {
  const value = explicit?.trim() || process.env.TURBO_AGY_BIN?.trim() || "agy";
  return value;
}

type StreamEvent = ReturnType<AgentProvider["parseStreamLine"]>[number];

function parseAgyStreamLine(line: string): StreamEvent[] {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return [];
  let obj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    obj = parsed as Record<string, unknown>;
  } catch {
    return [];
  }

  const events: StreamEvent[] = [];
  if (obj.event === "init") {
    if (typeof obj.conversation_id === "string" && obj.conversation_id) {
      events.push({ type: "session_id", sessionId: obj.conversation_id });
    }
    return events;
  }

  if (obj.event === "step_update" && typeof obj.step_update === "object" && obj.step_update !== null) {
    const step = obj.step_update as Record<string, unknown>;
    if (typeof step.text_delta === "string" && step.text_delta.length > 0) {
      events.push({ type: "text", text: step.text_delta });
    }
    if (step.step_type === "tool" && step.state === "DONE") {
      const info = typeof step.tool_info === "object" && step.tool_info !== null ? (step.tool_info as Record<string, unknown>) : undefined;
      const name = typeof info?.name === "string" ? info.name : typeof step.tool_name === "string" ? step.tool_name : undefined;
      if (name) {
        events.push({ type: "tool_call", name, args: JSON.stringify(info?.parameters ?? {}) });
      }
    }
    return events;
  }

  if (obj.event === "result" && typeof obj.result === "object" && obj.result !== null) {
    const res = obj.result as Record<string, unknown>;
    if (typeof res.conversation_id === "string" && res.conversation_id) {
      events.push({ type: "session_id", sessionId: res.conversation_id });
    }
    if (typeof res.status === "string" && res.status !== "SUCCESS") {
      const detail = typeof res.error === "string" && res.error.trim() ? res.error.trim() : `Antigravity CLI ended with status ${res.status}`;
      events.push({ type: "error", message: detail });
    }
    if (typeof res.response === "string") {
      events.push({ type: "result", result: res.response });
    }
    if (typeof res.usage === "object" && res.usage !== null) {
      const u = res.usage as Record<string, unknown>;
      if (isNonNegNumber(u.input_tokens) && isNonNegNumber(u.output_tokens)) {
        events.push({
          type: "usage",
          usage: {
            inputTokens: u.input_tokens,
            outputTokens: u.output_tokens,
            cacheReadInputTokens: isNonNegNumber(u.cache_read_tokens) ? u.cache_read_tokens : 0,
            cacheCreationInputTokens: isNonNegNumber(u.cache_write_tokens) ? u.cache_write_tokens : 0,
          },
        });
      }
    }
    return events;
  }

  return events;
}

/**
 * Create a Sandcastle `AgentProvider` backed by Antigravity CLI (`agy`) in headless NDJSON streaming mode.
 * Always pins `--mode auto` (never skip-permissions), passes the prompt on `stdin` as a single NDJSON user event,
 * and parses `agy`'s `init`, `step_update`, and `result` events.
 */
export function antigravityCli(model: string, options: AntigravityCliOptions = {}): AgentProvider {
  const bin = resolveAgyBin(options.bin);
  return {
    name: "antigravity",
    env: options.env ?? {},
    captureSessions: false,
    buildPrintCommand({ prompt }) {
      const argv: string[] = [
        bin,
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--mode",
        "auto",
        "--model",
        model,
      ];
      if (options.effort) argv.push("--effort", options.effort);
      if (options.disableSlashCommands !== false) argv.push("--disable-slash-commands");
      if (options.settingsPath) argv.push("--settings", options.settingsPath);
      if (options.extraArgs) argv.push(...options.extraArgs);
      return {
        command: argv.map(posixQuote).join(" "),
        stdin: JSON.stringify({ event: "user", message: { content: prompt } }) + "\n",
      };
    },
    parseStreamLine: parseAgyStreamLine,
  };
}

/**
 * Antigravity CLI agents for Turbo (Implementer, Fix, Reviewer, Orchestrator). Provider construction is pure and
 * reads the pre-staged `--settings` path from the active `SafetySession`.
 */
export function antigravityAgents(options: AntigravityAgentsOptions = {}): Agents {
  const roles = loadTurboModelConfig(options.configPath).backends.agy;
  const implementerModel = options.implementerModel ?? roles.implementer.model;
  const implementerEffort = options.implementerEffort ?? roles.implementer.effort;
  const fixModel = options.fixModel ?? roles.fix?.model ?? implementerModel;
  const fixEffort = options.fixEffort ?? roles.fix?.effort ?? implementerEffort;
  const reviewerModel = options.reviewerModel ?? roles.reviewer.model;
  const reviewerEffort = options.reviewerEffort ?? roles.reviewer.effort;
  const orchestratorModel = options.orchestratorModel ?? roles.orchestrator.model;
  const orchestratorEffort = options.orchestratorEffort ?? roles.orchestrator.effort;

  const makeRole = (model: string, effort?: AntigravityEffort) => ({
    provider: (session: SafetyHookConfig) => {
      if (!session.antigravity) {
        throw new Error("Antigravity safety session is not staged; open the safety session with antigravity enabled");
      }
      return antigravityCli(model, {
        ...(effort ? { effort } : {}),
        ...(options.bin ? { bin: options.bin } : {}),
        ...(options.env ? { env: options.env } : {}),
        settingsPath: session.antigravity.settingsPath,
      });
    },
    name: "antigravity",
    model,
    ...(effort ? { effort } : {}),
  });

  return {
    implementer: makeRole(implementerModel, implementerEffort),
    fix: makeRole(fixModel, fixEffort),
    reviewer: makeRole(reviewerModel, reviewerEffort),
    orchestrator: makeRole(orchestratorModel, orchestratorEffort),
  };
}
