import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  CompiledRunner,
  CompiledWorker,
  HookEvent,
  HookSessionReport,
  HookVerdict,
  HookVerdictDecision,
  PreparedHookSession,
  RunnerLease,
} from "../../src/contracts/index.js";
import {
  AgyAdapter,
  ClaudeCodeAdapter,
  createHarnessRegistry,
} from "../../src/harnesses/index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeWorker(overrides: Partial<CompiledWorker> = {}): CompiledWorker {
  return {
    name: "implementer",
    workerRole: "implement",
    spawnableBy: ["foreman"],
    secrets: [],
    mcpServers: {},
    requiredRepos: [],
    hooks: [],
    prompt: "Implement requested changes.",
    skillPaths: ["skills/typescript/SKILL.md", "skills/testing/SKILL.md"],
    ...overrides,
  };
}

function makeLease(workDir: string): RunnerLease {
  const runner: CompiledRunner = {
    name: "local-dev",
    kind: "local-worktree",
    os: "windows",
    capabilities: { computerUse: false },
    setupCommands: [],
  };
  return {
    leaseId: "lease-test-1",
    runner,
    workDir,
    repos: [],
    async exec() {
      return {
        exitCode: 0,
        stdout: "",
        stderr: "",
        durationMs: 0,
        timedOut: false,
      };
    },
    async dispose() {
      return;
    },
  };
}

function makeMockHooks(
  evaluator?: (event: HookEvent) => HookVerdictDecision | Partial<HookVerdict>,
): {
  readonly session: PreparedHookSession;
  readonly events: HookEvent[];
} {
  const events: HookEvent[] = [];
  const denials: HookVerdict[] = [];
  const failures: HookVerdict[] = [];

  const session: PreparedHookSession = {
    sessionId: "sess-init",
    workItemId: "wi-1",
    sources: [],
    async evaluate(event: HookEvent): Promise<HookVerdict> {
      events.push(event);
      const custom = evaluator?.(event);
      const verdict: HookVerdict =
        typeof custom === "string"
          ? { decision: custom, strict: true, durationMs: 1 }
          : {
              decision: custom?.decision ?? "allow",
              reason: custom?.reason,
              strict: custom?.strict ?? true,
              durationMs: custom?.durationMs ?? 1,
              error: custom?.error,
            };
      if (verdict.decision === "deny") {
        denials.push(verdict);
      } else if (verdict.decision === "fail_run") {
        failures.push(verdict);
      }
      return verdict;
    },
    async loadDeferred() {
      return;
    },
    getReport(): HookSessionReport {
      return {
        sessionId: "sess-init",
        workItemId: "wi-1",
        loadedSources: [],
        totalInvocations: events.length,
        denials,
        failures,
      };
    },
    async dispose() {
      return;
    },
  };

  return { session, events };
}

afterEach(async () => {
  delete process.env.CLAUDE_BIN;
  delete process.env.TURBO_AGY_BIN;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe("ClaudeCodeAdapter and AgyAdapter NDJSON drivers", () => {
  it("streams NDJSON, captures warm session_id, extracts TokenUsage, and parses XML transition/gate directives", async () => {
    const workDir = await makeTempDir("of-harness-claude-");
    const standinPath = join(workDir, "claude-standin.mjs");

    await writeFile(
      standinPath,
      `
let stdinText = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { stdinText += c; });
process.stdin.on("end", () => {
  const args = process.argv.slice(2);
  const resumeIdx = args.indexOf("--resume");
  const resumedId = resumeIdx >= 0 ? args[resumeIdx + 1] : null;
  const sysIdx = args.indexOf("--append-system-prompt");
  const sysPrompt = sysIdx >= 0 ? args[sysIdx + 1] : "";
  const sessionId = resumedId ?? "warm-claude-sess-42";

  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: sessionId }) + "\\n");
  process.stdout.write(JSON.stringify({
    type: "assistant",
    message: {
      content: [
        { type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } }
      ]
    }
  }) + "\\n");
  process.stdout.write(JSON.stringify({
    type: "user",
    message: {
      content: [
        { type: "tool_result", tool_use_id: "t1", content: "all passed" }
      ]
    }
  }) + "\\n");

  const transitionTag = '<factory-transition>{"toStage":"review","summary":"tests green","outputs":{"tests":12}}</factory-transition>';
  process.stdout.write(JSON.stringify({
    type: "assistant",
    message: {
      content: [
        { type: "text", text: "Resumed=" + String(resumedId) + " Skills=" + String(sysPrompt.includes("skills/typescript/SKILL.md")) + "\\n" + transitionTag }
      ]
    }
  }) + "\\n");
  process.stdout.write(JSON.stringify({
    type: "result",
    subtype: "success",
    session_id: sessionId,
    usage: {
      input_tokens: 120,
      output_tokens: 45,
      cache_read_input_tokens: 30,
      cache_creation_input_tokens: 10
    },
    total_cost_usd: 0.0125
  }) + "\\n");
});
`,
      "utf8",
    );

    process.env.CLAUDE_BIN = standinPath;
    const registry = createHarnessRegistry();
    const claude = registry.get("claude-code");
    const hooks = makeMockHooks();

    const firstTurn = await claude.runTurn({
      sessionId: "initial-sess",
      workItemId: "wi-100",
      stageName: "implement",
      worker: makeWorker(),
      prompt: "Run tests and move to review.",
      systemPrompt: "You are an engineer.",
      lease: makeLease(workDir),
      hooks: hooks.session,
      model: "claude-sonnet-4-5",
      resumeSession: false,
    });

    expect(firstTurn.success).toBe(true);
    expect(firstTurn.sessionId).toBe("warm-claude-sess-42");
    expect(firstTurn.outputText).toContain("Resumed=null");
    expect(firstTurn.outputText).toContain("Skills=true");
    expect(firstTurn.transition).toEqual({
      toStage: "review",
      summary: "tests green",
      outputs: { tests: 12 },
    });
    expect(firstTurn.usage).toEqual({
      inputTokens: 120,
      outputTokens: 45,
      cacheReadTokens: 30,
      cacheWriteTokens: 10,
      totalCostUsd: 0.0125,
    });
    expect(hooks.events.map((e) => e.event)).toEqual([
      "SessionStart",
      "PreToolUse",
      "PostToolUse",
      "Stop",
      "SessionEnd",
    ]);
    expect(hooks.events[0]?.cwd).toBe(workDir);
    expect(hooks.events[1]?.command).toBe("npm test");

    const secondTurn = await claude.runTurn({
      sessionId: firstTurn.sessionId,
      workItemId: "wi-100",
      stageName: "review",
      worker: makeWorker(),
      prompt: "Continue in warm session.",
      systemPrompt: "You are an engineer.",
      lease: makeLease(workDir),
      hooks: hooks.session,
      resumeSession: true,
    });

    expect(secondTurn.success).toBe(true);
    expect(secondTurn.sessionId).toBe("warm-claude-sess-42");
    expect(secondTurn.outputText).toContain("Resumed=warm-claude-sess-42");
  });

  it("supports AgyAdapter warm resume, structured tool-call gate opening, and TURBO_AGY_BIN", async () => {
    const workDir = await makeTempDir("of-harness-agy-");
    const agyStandinPath = join(workDir, "agy-standin.mjs");

    await writeFile(
      agyStandinPath,
      `
let payloadRaw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { payloadRaw += c; });
process.stdin.on("end", () => {
  const args = process.argv.slice(2);
  const resumeIdx = args.indexOf("--resume");
  const resumeArg = resumeIdx >= 0 ? args[resumeIdx + 1] : null;
  const payload = JSON.parse(payloadRaw);
  const sessionId = resumeArg ?? "agy-warm-99";

  process.stdout.write(JSON.stringify({ type: "session", sessionId }) + "\\n");
  process.stdout.write(JSON.stringify({
    type: "tool_call",
    id: "g1",
    name: "factory_gate",
    input: {
      gateName: "deploy-approval",
      prompt: "Approve production deploy?",
      outputs: "approved or rejected",
      context: { env: "prod" }
    }
  }) + "\\n");
  process.stdout.write(JSON.stringify({
    type: "result",
    sessionId,
    result: "Awaiting human gate with resume=" + String(payload.resumeSession),
    usage: { inputTokens: 80, outputTokens: 20, totalCostUsd: 0.004 }
  }) + "\\n");
});
`,
      "utf8",
    );

    process.env.TURBO_AGY_BIN = agyStandinPath;
    const agy = new AgyAdapter();
    const hooks = makeMockHooks();

    const res = await agy.runTurn({
      sessionId: "agy-sess-1",
      workItemId: "wi-200",
      worker: makeWorker({
        harness: { type: "agy", model: "gemini-2.5-pro", reasoningLevel: "high" },
      }),
      prompt: "Prepare release.",
      systemPrompt: "Release worker",
      lease: makeLease(workDir),
      hooks: hooks.session,
      resumeSession: true,
    });

    expect(res.success).toBe(true);
    expect(res.sessionId).toBe("agy-sess-1");
    expect(res.outputText).toBe("Awaiting human gate with resume=true");
    expect(res.gateOpen).toEqual({
      gateName: "deploy-approval",
      prompt: "Approve production deploy?",
      outputs: "approved or rejected",
      context: { env: "prod" },
    });
    expect(res.usage).toEqual({
      inputTokens: 80,
      outputTokens: 20,
      totalCostUsd: 0.004,
    });
  });

  it("aborts before spawn on SessionStart deny/fail_run and fails on Stop hook denial", async () => {
    const workDir = await makeTempDir("of-harness-hooks-");
    const markerFile = join(workDir, "should-not-exist.txt");
    const standinPath = join(workDir, "claude-hook-test.mjs");

    await writeFile(
      standinPath,
      `
import { writeFileSync } from "node:fs";
process.stdin.resume();
process.stdin.on("end", () => {
  writeFileSync(${JSON.stringify(markerFile)}, "spawned");
  process.stdout.write(JSON.stringify({ type: "result", session_id: "s1", result: "done" }) + "\\n");
});
`,
      "utf8",
    );

    const claude = new ClaudeCodeAdapter({ binaryPath: standinPath });
    const startBlockHooks = makeMockHooks((evt) =>
      evt.event === "SessionStart"
        ? { decision: "deny", reason: "policy blocked session" }
        : "allow",
    );

    const blockedStart = await claude.runTurn({
      sessionId: "s-deny",
      workItemId: "wi-hook-1",
      worker: makeWorker(),
      prompt: "hello",
      systemPrompt: "sys",
      lease: makeLease(workDir),
      hooks: startBlockHooks.session,
    });

    expect(blockedStart.success).toBe(false);
    expect(blockedStart.error).toContain("SessionStart");
    expect(blockedStart.error).toContain("policy blocked session");
    expect(existsSync(markerFile)).toBe(false);
    expect(startBlockHooks.events.map((e) => e.event)).toEqual(["SessionStart"]);

    const stopBlockHooks = makeMockHooks((evt) =>
      evt.event === "Stop"
        ? { decision: "fail_run", reason: "missing verification artifact" }
        : "allow",
    );

    const blockedStop = await claude.runTurn({
      sessionId: "s-stop-block",
      workItemId: "wi-hook-2",
      worker: makeWorker(),
      prompt: "hello",
      systemPrompt: "sys",
      lease: makeLease(workDir),
      hooks: stopBlockHooks.session,
    });

    expect(blockedStop.success).toBe(false);
    expect(blockedStop.error).toContain("Stop");
    expect(blockedStop.error).toContain("missing verification artifact");
    expect(stopBlockHooks.events.map((e) => e.event)).toEqual([
      "SessionStart",
      "Stop",
      "SessionEnd",
    ]);

    const preToolStandin = join(workDir, "pre-tool-block.mjs");
    await writeFile(
      preToolStandin,
      `
process.stdin.resume();
process.stdout.write(JSON.stringify({
  type: "tool_use",
  id: "tu-9",
  name: "Bash",
  input: { command: "rm -rf /" }
}) + "\\n");
setTimeout(() => {
  process.stdout.write(JSON.stringify({ type: "result", result: "should be killed" }) + "\\n");
}, 10000);
`,
      "utf8",
    );
    const preToolAdapter = new ClaudeCodeAdapter({ binaryPath: preToolStandin });
    const preToolHooks = makeMockHooks((evt) =>
      evt.event === "PreToolUse"
        ? { decision: "deny", reason: "dangerous shell command" }
        : "allow",
    );
    const blockedTool = await preToolAdapter.runTurn({
      sessionId: "s-pretool",
      workItemId: "wi-hook-3",
      worker: makeWorker(),
      prompt: "run tool",
      systemPrompt: "sys",
      lease: makeLease(workDir),
      hooks: preToolHooks.session,
    });
    expect(blockedTool.success).toBe(false);
    expect(blockedTool.error).toContain("PreToolUse");
    expect(blockedTool.error).toContain("dangerous shell command");
  });

  it("reaps process tree on timeout and fails closed on malformed directive JSON or unknown driver", async () => {
    const workDir = await makeTempDir("of-harness-timeout-");
    const hangStandin = join(workDir, "hang.mjs");
    const badTagStandin = join(workDir, "bad-tag.mjs");

    await writeFile(
      hangStandin,
      `
process.stdin.resume();
setTimeout(() => {
  process.stdout.write(JSON.stringify({ type: "result", result: "too late" }) + "\\n");
}, 15000);
`,
      "utf8",
    );

    await writeFile(
      badTagStandin,
      `
process.stdin.resume();
process.stdin.on("end", () => {
  process.stdout.write(JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "text", text: "<factory-transition>{not-json</factory-transition>" }] }
  }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", session_id: "s-bad" }) + "\\n");
});
`,
      "utf8",
    );

    const hooks = makeMockHooks();
    const hangAdapter = new ClaudeCodeAdapter({ binaryPath: hangStandin });
    const timedOutResult = await hangAdapter.runTurn({
      sessionId: "s-timeout",
      workItemId: "wi-timeout",
      worker: makeWorker(),
      prompt: "hang",
      systemPrompt: "sys",
      lease: makeLease(workDir),
      hooks: hooks.session,
      timeoutMs: 120,
    });

    expect(timedOutResult.success).toBe(false);
    expect(timedOutResult.error).toContain("timed out");
    expect(hooks.events.some((e) => e.event === "SessionEnd")).toBe(true);

    const badTagAdapter = new ClaudeCodeAdapter({ binaryPath: badTagStandin });
    const badTagResult = await badTagAdapter.runTurn({
      sessionId: "s-bad",
      workItemId: "wi-bad",
      worker: makeWorker(),
      prompt: "emit bad tag",
      systemPrompt: "sys",
      lease: makeLease(workDir),
      hooks: makeMockHooks().session,
    });

    expect(badTagResult.success).toBe(false);
    expect(badTagResult.error).toContain("Malformed <factory-transition>");

    const registry = createHarnessRegistry();
    expect(() => registry.get("unknown" as "agy")).toThrow(
      /Unsupported harness driver/i,
    );
  });
});
