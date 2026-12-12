import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentProvider } from "@ai-hero/sandcastle";
import type { SafetySession } from "../../src/hooks.js";

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-agent-script.mjs");

// POSIX quoting; Sandcastle's noSandbox re-parses a simple command like this into argv on win32.
const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

export interface FakeAgentSpec {
  /** Files to write (relative to the worktree) and commit. */
  writes?: Record<string, string>;
  commit?: boolean;
  commitMessage?: string;
  /** Emit the completion signal (default true). */
  signal?: boolean;
  /** Exit with this non-zero code (stderr text in `stderr`). */
  exitCode?: number;
  stderr?: string;
  /** Append one JSON line {prompt, cwd, scratchExists} per invocation to this file. */
  recordTo?: string;
  /**
   * Tool calls the agent attempts. Each is first sent to the session's PreToolUse hook command exactly as Claude
   * Code would (JSON on stdin, no shell); only if the hook exits 0 is a `Write` performed. Needs `fakeAgentUnderHooks`.
   */
  toolCalls?: { tool_name: string; tool_input: Record<string, unknown> }[];
  /** Append one JSON line {tool_name, decision} per tool call to this file. */
  toolLogTo?: string;
  /** After its other work: say nothing and never exit, with a child process left running. Writes [agent pid, child pid] to `pidsTo`. */
  hang?: { pidsTo: string };
}

/** A scripted agent behind Sandcastle's public AgentProvider interface (one simple command, prompt on stdin). */
export function fakeAgent(spec: FakeAgentSpec = {}, settings?: SafetySession["settings"]): AgentProvider {
  return {
    name: "fake",
    env: { FAKE_AGENT_SPEC: JSON.stringify(spec), ...(settings ? { FAKE_AGENT_SETTINGS: JSON.stringify(settings) } : {}) },
    captureSessions: false,
    buildPrintCommand: ({ prompt }) => ({ command: `node ${q(script)}`, stdin: prompt }),
    parseStreamLine(line) {
      try {
        const e = JSON.parse(line);
        if (e.type === "text") return [{ type: "text", text: e.text }];
        if (e.type === "result") return [{ type: "result", result: e.result }];
      } catch {
        // not JSON: ignore
      }
      return [];
    },
  };
}

/** Like `fakeAgent`, but receives the session's safety settings the way Claude Code would, so its tool calls hit the real hook. */
export const fakeAgentUnderHooks = (spec: FakeAgentSpec = {}) => (session: SafetySession): AgentProvider => fakeAgent(spec, session.settings);
