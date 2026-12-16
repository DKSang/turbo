import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentProvider } from "@ai-hero/sandcastle";
import type { Agents } from "../../src/agents.js";
import type { SafetyHookConfig } from "../../src/hooks.js";

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-agent-script.mjs");

const posixQuote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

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
  /** Files written straight to disk, by absolute path and without the hook: an agent that bypasses its tools. */
  rawWrites?: Record<string, string>;
  /** Extra text emitted before the completion signal (for example a Reviewer's findings block). */
  text?: string;
  /** After its other work: say nothing and never exit, with a child process left running. Writes [agent pid, child pid] to `pidsTo`. */
  hang?: { pidsTo: string };
  /** The agent's final reply instead of the completion signal (an Orchestrator prints its `<plan>` here). */
  say?: string;
  /**
   * Rendezvous: drop a marker file into `dir`, then keep printing until `count` markers are there (an agent
   * that is not running alongside the others waits here until it gives up after `timeoutMs` and fails).
   */
  barrier?: { dir: string; count: number; timeoutMs?: number };
  /** When it finishes: append one JSON line {cwd, start, end} (epoch ms) to this file, to show which runs overlapped. */
  windowTo?: string;
  /** After its other work: keep printing a line every 200 ms for this long (an agent that is busy, not silent). */
  busyMs?: number;
  /** Claude Code's `result` event fields: token usage, turn count and estimated cost. Without it the agent reports no usage. */
  usage?: FakeUsage;
}

interface FakeUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  turns: number;
  totalCostUsd: number;
}

/** Which invocation this is (0 for the first) and the prompt it was given. */
export interface FakeInvocation {
  index: number;
  prompt: string;
}

/**
 * A scripted agent behind Sandcastle's public AgentProvider interface (one simple command, prompt on stdin).
 * Give a function to script each invocation separately (for example: fail the first round, fix the second).
 */
export function fakeAgent(spec: FakeAgentSpec | ((call: FakeInvocation) => FakeAgentSpec) = {}, settings?: SafetyHookConfig["settings"]): AgentProvider {
  let index = 0;
  const specDir = typeof spec === "function" ? mkdtempSync(path.join(tmpdir(), "turbo-fake-spec-")) : undefined;
  return {
    name: "fake",
    env: { ...(typeof spec === "function" ? {} : { FAKE_AGENT_SPEC: JSON.stringify(spec) }), ...(settings ? { FAKE_AGENT_SETTINGS: JSON.stringify(settings) } : {}) },
    captureSessions: false,
    buildPrintCommand: ({ prompt }) => {
      const nodeBin = posixQuote(process.execPath);
      if (typeof spec !== "function") return { command: `${nodeBin} ${posixQuote(script)}`, stdin: prompt };
      const file = path.join(specDir!, `spec-${index}.json`);
      writeFileSync(file, JSON.stringify(spec({ index: index++, prompt })));
      return { command: `${nodeBin} ${posixQuote(script)} ${posixQuote(file)}`, stdin: prompt };
    },
    parseStreamLine(line) {
      try {
        const e = JSON.parse(line);
        if (e.type === "text") return [{ type: "text", text: e.text }];
        if (e.type === "result") return [{ type: "result", result: e.result }];
      } catch {}
      return [];
    },
  };
}

/** Like `fakeAgent`, but receives the session's safety settings the way Claude Code would, so its tool calls hit the real hook. */
export const fakeAgentUnderHooks = (spec: FakeAgentSpec | ((call: FakeInvocation) => FakeAgentSpec) = {}) => (session: SafetyHookConfig): AgentProvider => fakeAgent(spec, session.settings);

/** The agents of a run: the given Implementer provider plus a Reviewer (by default one that finds nothing and commits nothing). */
export const fakeAgents = (
  implementer: AgentProvider | ((session: SafetyHookConfig) => AgentProvider),
  reviewer: AgentProvider | ((session: SafetyHookConfig) => AgentProvider) = fakeAgent({}),
): Agents => ({
  implementer: { provider: implementer, name: "fake", model: "fake-model" },
  reviewer: { provider: reviewer, name: "fake-reviewer", model: "fake-reviewer-model" },
});
