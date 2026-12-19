import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  CompiledFactory,
  CompiledRunner,
  CompiledWorker,
  HarnessAdapter,
  HookEvent,
  HookSessionReport,
  HookVerdict,
  HookVerdictDecision,
  PreparedHookSession,
  RunnerLease,
  SpawnStreamHandle,
  SpawnStreamRequest,
} from "../../src/contracts/index.js";
import {
  AgyAdapter,
  ClaudeCodeAdapter,
  CodexAdapter,
  CustomHarnessAdapter,
  DefaultHarnessRegistry,
  createHarnessRegistry,
  resolveClaudeBinaryPath,
} from "../../src/harnesses/index.js";
import { assembleSystemPrompt } from "../../src/harnesses/prompt.js";
import { createHookEngine } from "../../src/hooks/index.js";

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
  delete process.env.CODEX_BIN;
  delete process.env.HOST_LEAK_SECRET;
  delete process.env.HOST_LEAK_TOKEN;
  delete process.env.HOST_LEAK_KEY;
  delete process.env.HOST_LEAK_PASSWORD;
  delete process.env.HOST_LEAK_PAT;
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

  it("delegates execution to lease.spawnStream when present and scrubs host secrets on local fallback spawn", async () => {
    const workDir = await makeTempDir("of-harness-stream-");
    const spawnCalls: SpawnStreamRequest[] = [];

    const streamStandin = join(workDir, "stream-standin.mjs");
    await writeFile(
      streamStandin,
      `
let stdinText = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { stdinText += c; });
process.stdin.on("end", () => {
  process.stdout.write(JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "text", text: "via-spawnStream:" + stdinText + "|hostLeak=" + String(process.env.HOST_LEAK_SECRET ?? null) }] }
  }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", session_id: "stream-sess-1" }) + "\\n");
});
`,
      "utf8",
    );

    process.env.HOST_LEAK_SECRET = "never-pass-to-spawn-stream";
    process.env.HOST_LEAK_TOKEN = "never-leak-token";
    process.env.HOST_LEAK_KEY = "never-leak-key";
    process.env.HOST_LEAK_PASSWORD = "never-leak-password";
    process.env.HOST_LEAK_PAT = "never-leak-pat";

    const leaseWithSpawnStream: RunnerLease = {
      ...makeLease(workDir),
      async spawnStream(req: SpawnStreamRequest): Promise<SpawnStreamHandle> {
        spawnCalls.push(req);
        const child = spawn(req.command, [...req.args], {
          cwd: req.cwd,
          env: { PATH: process.env.PATH, ...req.env },
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
        });
        if (req.stdinPayload !== undefined) {
          child.stdin.end(req.stdinPayload, "utf8");
        }
        return {
          pid: child.pid,
          stdin: child.stdin,
          stdout: child.stdout,
          stderr: child.stderr,
          kill() {
            child.kill();
          },
          wait() {
            return new Promise((resolveWait) => {
              child.on("close", (code, signal) => {
                resolveWait({ exitCode: code ?? 1, signal });
              });
            });
          },
        };
      },
    };

    const claude = new ClaudeCodeAdapter({ binaryPath: streamStandin });
    const streamRes = await claude.runTurn({
      sessionId: "s-stream",
      workItemId: "wi-stream",
      worker: makeWorker(),
      prompt: "hello-stream",
      systemPrompt: "sys",
      lease: leaseWithSpawnStream,
      hooks: makeMockHooks().session,
      env: { DECLARED_TOKEN: "ok-token" },
    });

    expect(streamRes.success).toBe(true);
    expect(streamRes.outputText).toBe("via-spawnStream:hello-stream|hostLeak=null");
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]?.env).toEqual({ DECLARED_TOKEN: "ok-token" });
    expect(spawnCalls[0]?.stdinPayload).toBe("hello-stream");

    const envProbeStandin = join(workDir, "env-probe.mjs");
    await writeFile(
      envProbeStandin,
      `
process.stdin.resume();
process.stdin.on("end", () => {
  const snapshot = {
    secret: process.env.HOST_LEAK_SECRET ?? null,
    token: process.env.HOST_LEAK_TOKEN ?? null,
    key: process.env.HOST_LEAK_KEY ?? null,
    password: process.env.HOST_LEAK_PASSWORD ?? null,
    pat: process.env.HOST_LEAK_PAT ?? null,
    declared: process.env.DECLARED_TOKEN ?? null,
  };
  process.stdout.write(JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "text", text: JSON.stringify(snapshot) }] }
  }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", session_id: "scrub-sess" }) + "\\n");
});
`,
      "utf8",
    );

    const fallbackAdapter = new ClaudeCodeAdapter({ binaryPath: envProbeStandin });
    const fallbackRes = await fallbackAdapter.runTurn({
      sessionId: "s-fallback",
      workItemId: "wi-fallback",
      worker: makeWorker(),
      prompt: "probe",
      systemPrompt: "sys",
      lease: makeLease(workDir),
      hooks: makeMockHooks().session,
      env: { DECLARED_TOKEN: "declared-ok" },
    });

    expect(fallbackRes.success).toBe(true);
    const parsedEnv = JSON.parse(fallbackRes.outputText) as Record<string, string | null>;
    expect(parsedEnv).toEqual({
      secret: null,
      token: null,
      key: null,
      password: null,
      pat: null,
      declared: "declared-ok",
    });
  });

  it("wires --permission-mode auto, staged --settings, --mcp-config, --effort for ClaudeCodeAdapter and NDJSON user line for AgyAdapter", async () => {
    const workDir = await makeTempDir("of-harness-flags-");
    const claudeStandin = join(workDir, "claude-flags.mjs");
    const agyStandin = join(workDir, "agy-flags.mjs");

    await writeFile(
      claudeStandin,
      `
import { readFileSync } from "node:fs";
process.stdin.resume();
process.stdin.on("end", () => {
  const rawArgs = process.argv.slice(2);
  const sysIdx = rawArgs.indexOf("--append-system-prompt");
  const args = sysIdx >= 0 ? rawArgs.slice(0, sysIdx) : rawArgs;
  const mcpIdx = args.indexOf("--mcp-config");
  const mcpJson = mcpIdx >= 0 ? JSON.parse(readFileSync(args[mcpIdx + 1], "utf8")) : null;
  process.stdout.write(JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "text", text: JSON.stringify({ args, mcpJson }) }] }
  }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", session_id: "sess-claude-flags" }) + "\\n");
});
`,
      "utf8",
    );

    await writeFile(
      agyStandin,
      `
import { readFileSync } from "node:fs";
let stdinText = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { stdinText += c; });
process.stdin.on("end", () => {
  const rawArgs = process.argv.slice(2);
  const sysIdx = rawArgs.indexOf("--system-prompt");
  const args = sysIdx >= 0 ? rawArgs.slice(0, sysIdx) : rawArgs;
  const mcpIdx = args.indexOf("--mcp-config");
  const mcpJson = mcpIdx >= 0 ? JSON.parse(readFileSync(args[mcpIdx + 1], "utf8")) : null;
  const stdinParsed = JSON.parse(stdinText.trim());
  const sanitizedStdin = {
    type: stdinParsed.type,
    sessionId: stdinParsed.sessionId,
    resumeSession: stdinParsed.resumeSession,
    prompt: stdinParsed.prompt,
  };
  process.stdout.write(JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "text", text: JSON.stringify({ args, endsWithNewline: stdinText.endsWith("\\n"), stdinJson: sanitizedStdin, mcpJson }) }] }
  }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", sessionId: "sess-agy-flags" }) + "\\n");
});
`,
      "utf8",
    );

    const worker = makeWorker({
      harness: { type: "claude-code", model: "claude-sonnet-4-5", reasoningLevel: "high" },
      mcpServers: {
        linear: { transport: "http", url: "https://mcp.linear.app/mcp" },
        localTools: { transport: "stdio", command: "node", args: ["tool.mjs"] },
      },
    });
    const factory: CompiledFactory = {
      rootDir: workDir,
      schemaVersion: "0.2.0",
      name: "flags-factory",
      codeForges: ["github"],
      repositories: [],
      secrets: [],
      mcpServers: {},
      hooks: [],
      foremanWorker: "foreman",
      workers: { implementer: worker },
      runners: {},
      automations: {},
      webhooks: {},
      scorers: {},
      benchmarks: {},
      sharedSkillPaths: [],
      diagnostics: [],
    };

    const hookEngine = createHookEngine();
    const preparedHooks = await hookEngine.prepare({
      factory,
      worker,
      workItemId: "wi-flags",
      sessionId: "sess-claude-flags",
      workspaceDir: workDir,
    });

    try {
      const claude = new ClaudeCodeAdapter({ binaryPath: claudeStandin });
      const claudeRes = await claude.runTurn({
        sessionId: "sess-claude-flags",
        workItemId: "wi-flags",
        worker,
        prompt: "run with flags",
        systemPrompt: "sys",
        lease: makeLease(workDir),
        hooks: preparedHooks,
        reasoningLevel: "max",
      });

      expect(claudeRes.error).toBeUndefined();
      expect(claudeRes.success).toBe(true);
      const claudeParsed = JSON.parse(claudeRes.outputText) as {
        readonly args: string[];
        readonly mcpJson: { readonly mcpServers: Record<string, unknown> };
      };
      expect(claudeParsed.args).toContain("--permission-mode");
      expect(claudeParsed.args[claudeParsed.args.indexOf("--permission-mode") + 1]).toBe("auto");
      expect(claudeParsed.args).toContain("--effort");
      expect(claudeParsed.args[claudeParsed.args.indexOf("--effort") + 1]).toBe("max");
      expect(claudeParsed.args).toContain("--settings");
      expect(claudeParsed.args[claudeParsed.args.indexOf("--settings") + 1]).toBe(
        join(workDir, ".factory-hooks", "claude-settings-sess-claude-flags.json"),
      );
      expect(claudeParsed.args).toContain("--mcp-config");
      expect(Object.keys(claudeParsed.mcpJson.mcpServers)).toEqual(["linear", "localTools"]);
      expect(
        existsSync(join(workDir, ".factory-hooks", "mcp-config-sess-claude-flags.json")),
      ).toBe(false);
    } finally {
      await preparedHooks.dispose();
    }

    const agy = new AgyAdapter({ binaryPath: agyStandin });
    const agyRes = await agy.runTurn({
      sessionId: "sess-agy-flags",
      workItemId: "wi-agy-flags",
      worker: makeWorker({
        harness: { type: "agy", model: "gemini-2.5-pro", reasoningLevel: "medium" },
        mcpServers: { github: { transport: "http", url: "https://api.githubcopilot.com/mcp" } },
      }),
      prompt: "run agy",
      systemPrompt: "sys-agy",
      lease: makeLease(workDir),
      hooks: makeMockHooks().session,
    });

    expect(agyRes.error).toBeUndefined();
    expect(agyRes.success).toBe(true);
    const agyParsed = JSON.parse(agyRes.outputText) as {
      readonly args: string[];
      readonly endsWithNewline: boolean;
      readonly stdinJson: Record<string, unknown>;
      readonly mcpJson: { readonly mcpServers: Record<string, unknown> };
    };
    expect(agyParsed.args.slice(0, 7)).toEqual([
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--mode",
      "auto",
      "--disable-slash-commands",
    ]);
    expect(agyParsed.args).toContain("--mcp-config");
    expect(Object.keys(agyParsed.mcpJson.mcpServers)).toEqual(["github"]);
    expect(agyParsed.endsWithNewline).toBe(true);
    expect(agyParsed.stdinJson.type).toBe("user");
    expect(agyParsed.stdinJson.prompt).toBe("run agy");
    expect(existsSync(join(workDir, ".factory-hooks"))).toBe(false);
  });

  it("supports CodexAdapter JSONL execution, thread resumption, token usage, and directives", async () => {
    const workDir = await makeTempDir("of-harness-codex-");
    const codexStandin = join(workDir, "codex-standin.mjs");

    await writeFile(
      codexStandin,
      `
let stdinText = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { stdinText += c; });
process.stdin.on("end", () => {
  const args = process.argv.slice(2);
  const resumeIdx = args.indexOf("resume");
  const threadId = resumeIdx >= 0 ? args[resumeIdx + 1] : "codex-thread-77";

  process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: threadId }) + "\\n");
  process.stdout.write(JSON.stringify({
    type: "item.started",
    item: { id: "cmd_1", type: "command_execution", command: "npm test", status: "in_progress" }
  }) + "\\n");
  process.stdout.write(JSON.stringify({
    type: "item.completed",
    item: { id: "cmd_1", type: "command_execution", command: "npm test", status: "completed", exit_code: 0 }
  }) + "\\n");
  process.stdout.write(JSON.stringify({
    type: "item.completed",
    item: {
      id: "msg_1",
      type: "agent_message",
      text: "Args=" + JSON.stringify(args) + "\\n" +
        '<factory-spawn>[{"title":"Fix lint","prompt":"Run lint fix","entryStage":"implement"}]</factory-spawn>' +
        '<factory-transition>{"toStage":"end","summary":"Codex done"}</factory-transition>'
    }
  }) + "\\n");
  process.stdout.write(JSON.stringify({
    type: "turn.completed",
    usage: { input_tokens: 1500, cached_input_tokens: 400, output_tokens: 220 }
  }) + "\\n");
});
`,
      "utf8",
    );

    process.env.CODEX_BIN = codexStandin;
    const registry = new DefaultHarnessRegistry();
    expect(registry.has("codex")).toBe(true);
    const codex = registry.get("codex");
    const hooks = makeMockHooks();

    const first = await codex.runTurn({
      sessionId: "init-codex",
      workItemId: "wi-codex",
      worker: makeWorker({
        harness: { type: "codex", model: "gpt-5.3-codex", reasoningLevel: "high" },
      }),
      prompt: "Implement feature",
      systemPrompt: "Codex worker",
      lease: makeLease(workDir),
      hooks: hooks.session,
      resumeSession: false,
    });

    expect(first.success).toBe(true);
    expect(first.sessionId).toBe("codex-thread-77");
    expect(first.outputText).toContain('["exec","--json","--full-auto","--model","gpt-5.3-codex","-c","model_reasoning_effort=high","-"]');
    expect(first.usage).toEqual({
      inputTokens: 1500,
      cacheReadTokens: 400,
      outputTokens: 220,
    });
    expect(first.transition).toEqual({
      toStage: "end",
      summary: "Codex done",
    });
    expect(first.spawns).toEqual([
      { title: "Fix lint", prompt: "Run lint fix", entryStage: "implement" },
    ]);
    expect(hooks.events.map((e) => e.event)).toEqual([
      "SessionStart",
      "PreToolUse",
      "PostToolUse",
      "Stop",
      "SessionEnd",
    ]);

    const second = await codex.runTurn({
      sessionId: first.sessionId,
      workItemId: "wi-codex",
      worker: makeWorker({
        harness: { type: "codex", model: "gpt-5.3-codex" },
      }),
      prompt: "Follow up",
      systemPrompt: "Codex worker",
      lease: makeLease(workDir),
      hooks: makeMockHooks().session,
      resumeSession: true,
    });
    expect(second.success).toBe(true);
    expect(second.outputText).toContain('"resume","codex-thread-77"');
  });

  it("supports CustomHarnessAdapter raw stdout and NDJSON, fails closed without command, and supports DefaultHarnessRegistry.register()", async () => {
    const workDir = await makeTempDir("of-harness-custom-");
    const customScript = join(workDir, "custom-agent.mjs");
    await writeFile(
      customScript,
      `
let stdinText = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { stdinText += c; });
process.stdin.on("end", () => {
  process.stdout.write("Custom echo: " + stdinText + " args=" + JSON.stringify(process.argv.slice(2)) + "\\n");
  process.stdout.write('<factory-transition>{"toStage":"review","summary":"Custom raw ok"}</factory-transition>\\n');
});
`,
      "utf8",
    );

    const registry = new DefaultHarnessRegistry();
    expect(registry.has("custom")).toBe(true);
    const custom = registry.get("custom");

    const missingCmd = await custom.runTurn({
      sessionId: "s-missing-cmd",
      workItemId: "wi-custom-1",
      worker: makeWorker({ harness: { type: "custom", model: "local-qwen" } }),
      prompt: "hello",
      systemPrompt: "sys",
      lease: makeLease(workDir),
      hooks: makeMockHooks().session,
    });
    expect(missingCmd.success).toBe(false);
    expect(missingCmd.error).toContain("requires worker.harness.command");

    const customRes = await custom.runTurn({
      sessionId: "s-custom-ok",
      workItemId: "wi-custom-2",
      worker: makeWorker({
        harness: {
          type: "custom",
          model: "qwen-coder",
          command: customScript,
          args: ["--temperature", "0"],
        },
      }),
      prompt: "do custom work",
      systemPrompt: "custom system",
      lease: makeLease(workDir),
      hooks: makeMockHooks().session,
    });

    expect(customRes.success).toBe(true);
    expect(customRes.outputText).toContain('Custom echo: do custom work args=["--temperature","0"]');
    expect(customRes.transition).toEqual({
      toStage: "review",
      summary: "Custom raw ok",
    });

    const dynamicAdapter: HarnessAdapter = new CustomHarnessAdapter();
    const customPluginAdapter: HarnessAdapter = {
      driver: "vllm-custom",
      runTurn: (input) => dynamicAdapter.runTurn(input),
    };
    registry.register(customPluginAdapter);
    expect(registry.has("vllm-custom")).toBe(true);
    expect(registry.get("vllm-custom")).toBe(customPluginAdapter);
  });

  it("enforces auth.source secret fail-closed and maps provider API keys alongside open-weight baseUrl", async () => {
    const workDir = await makeTempDir("of-harness-auth-");
    const envScript = join(workDir, "auth-env.mjs");
    await writeFile(
      envScript,
      `
process.stdin.resume();
process.stdin.on("end", () => {
  process.stdout.write(JSON.stringify({
    type: "assistant",
    message: {
      content: [{
        type: "text",
        text: JSON.stringify({
          anthropicKey: process.env.ANTHROPIC_API_KEY ?? null,
          openaiKey: process.env.OPENAI_API_KEY ?? null,
          codexKey: process.env.CODEX_API_KEY ?? null,
          geminiKey: process.env.GEMINI_API_KEY ?? null,
          anthropicBase: process.env.ANTHROPIC_BASE_URL ?? null,
          openaiBase: process.env.OPENAI_BASE_URL ?? null,
          ollamaHost: process.env.OLLAMA_HOST ?? null,
        })
      }]
    }
  }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", session_id: "s-auth" }) + "\\n");
});
`,
      "utf8",
    );

    const claude = new ClaudeCodeAdapter({ binaryPath: envScript });
    const missingSecret = await claude.runTurn({
      sessionId: "s-auth-miss",
      workItemId: "wi-auth-miss",
      worker: makeWorker({
        harness: {
          type: "claude-code",
          model: "claude-sonnet-4-5",
          auth: { source: "secret", secretName: "MY_ANTHROPIC_SECRET" },
        },
      }),
      prompt: "hi",
      systemPrompt: "sys",
      lease: makeLease(workDir),
      hooks: makeMockHooks().session,
      env: {},
    });
    expect(missingSecret.success).toBe(false);
    expect(missingSecret.error).toContain("MY_ANTHROPIC_SECRET");

    const claudeOk = await claude.runTurn({
      sessionId: "s-auth-claude",
      workItemId: "wi-auth-claude",
      worker: makeWorker({
        harness: {
          type: "claude-code",
          model: "claude-sonnet-4-5",
          auth: { source: "secret", secretName: "MY_ANTHROPIC_SECRET" },
          baseUrl: "http://127.0.0.1:4000/anthropic",
        },
      }),
      prompt: "hi",
      systemPrompt: "sys",
      lease: makeLease(workDir),
      hooks: makeMockHooks().session,
      env: { MY_ANTHROPIC_SECRET: "sk-ant-test-123" },
    });
    expect(claudeOk.success).toBe(true);
    const claudeEnv = JSON.parse(claudeOk.outputText) as Record<string, string | null>;
    expect(claudeEnv.anthropicKey).toBe("sk-ant-test-123");
    expect(claudeEnv.anthropicBase).toBe("http://127.0.0.1:4000/anthropic");
    expect(claudeEnv.openaiBase).toBe("http://127.0.0.1:4000/anthropic");
    expect(claudeEnv.ollamaHost).toBe("http://127.0.0.1:4000/anthropic");

    const codex = new CodexAdapter({ binaryPath: envScript });
    const codexOk = await codex.runTurn({
      sessionId: "s-auth-codex",
      workItemId: "wi-auth-codex",
      worker: makeWorker({
        harness: {
          type: "codex",
          model: "qwen2.5-coder",
          auth: { source: "secret", secretName: "VLLM_KEY" },
          baseUrl: "http://localhost:11434/v1",
        },
      }),
      prompt: "hi",
      systemPrompt: "sys",
      lease: makeLease(workDir),
      hooks: makeMockHooks().session,
      env: { VLLM_KEY: "sk-vllm-456" },
    });
    expect(codexOk.success).toBe(true);
    const codexEnv = JSON.parse(codexOk.outputText) as Record<string, string | null>;
    expect(codexEnv.openaiKey).toBe("sk-vllm-456");
    expect(codexEnv.codexKey).toBe("sk-vllm-456");
    expect(codexEnv.openaiBase).toBe("http://localhost:11434/v1");
    expect(codexEnv.ollamaHost).toBe("http://localhost:11434/v1");

    const agy = new AgyAdapter({ binaryPath: envScript });
    const agyOk = await agy.runTurn({
      sessionId: "s-auth-agy",
      workItemId: "wi-auth-agy",
      worker: makeWorker({
        harness: {
          type: "agy",
          model: "gemini-2.5-pro",
          auth: { source: "secret", secretName: "MY_GEMINI_KEY" },
        },
      }),
      prompt: "hi",
      systemPrompt: "sys",
      lease: makeLease(workDir),
      hooks: makeMockHooks().session,
      env: { MY_GEMINI_KEY: "gm-test-789" },
    });
    expect(agyOk.success).toBe(true);
    const agyEnv = JSON.parse(agyOk.outputText) as Record<string, string | null>;
    expect(agyEnv.geminiKey).toBe("gm-test-789");
  });

  it("injects Attached Repositories table into assembleSystemPrompt and parses <factory-spawn> / factory_spawn directives", async () => {
    const workDir = await makeTempDir("of-harness-prompt-");
    mkdirSync(join(workDir, "backend"), { recursive: true });
    mkdirSync(join(workDir, "frontend"), { recursive: true });
    const lease: RunnerLease = {
      ...makeLease(workDir),
      repos: [
        {
          attachment: {
            codeForge: "github",
            owner: "acme",
            name: "backend",
            deferred: false,
          },
          checkoutPath: join(workDir, "backend"),
          branch: "feat/fanout",
          commitSha: "0123456789abcdef0123456789abcdef01234567",
        },
        {
          attachment: {
            codeForge: "azure-devops",
            owner: "acme",
            name: "frontend",
            deferred: false,
          },
          checkoutPath: join(workDir, "frontend"),
          branch: "main",
          commitSha: "fedcba9876543210fedcba9876543210fedcba98",
        },
      ],
    };

    const promptText = assembleSystemPrompt({
      sessionId: "s-repo",
      workItemId: "wi-repo",
      worker: makeWorker(),
      prompt: "Update both repos",
      systemPrompt: "Base worker prompt",
      lease,
      hooks: makeMockHooks().session,
    });

    expect(promptText).toContain("## Attached Repositories");
    expect(promptText).toContain("acme/backend");
    expect(promptText).toContain("github");
    expect(promptText).toContain(join(workDir, "backend"));
    expect(promptText).toContain("feat/fanout");
    expect(promptText).toContain("acme/frontend");
    expect(promptText).toContain("azure-devops");
    expect(promptText).toContain(join(workDir, "frontend"));
    expect(promptText).toContain("main");

    const spawnStandin = join(workDir, "spawn-standin.mjs");
    await writeFile(
      spawnStandin,
      `
process.stdin.resume();
process.stdin.on("end", () => {
  process.stdout.write(JSON.stringify({
    type: "tool_call",
    id: "sp-tool",
    name: "factory_spawn",
    input: { title: "Tool Spawn", prompt: "From tool", entryStage: "implement", context: { idx: 1 } }
  }) + "\\n");
  process.stdout.write(JSON.stringify({
    type: "assistant",
    message: {
      content: [{
        type: "text",
        text: '<factory-spawn>{"title":"Single XML","prompt":"From single XML","entryWorker":"task-worker"}</factory-spawn>' +
          '<factory-spawn>[{"title":"Batch 1","prompt":"Batch p1"},{"title":"Batch 2","prompt":"Batch p2"}]</factory-spawn>'
      }]
    }
  }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", session_id: "s-spawn" }) + "\\n");
});
`,
      "utf8",
    );

    const claude = new ClaudeCodeAdapter({ binaryPath: spawnStandin });
    const spawnRes = await claude.runTurn({
      sessionId: "s-spawn",
      workItemId: "wi-spawn",
      worker: makeWorker(),
      prompt: "spawn tasks",
      systemPrompt: "sys",
      lease,
      hooks: makeMockHooks().session,
    });
    expect(spawnRes.success).toBe(true);
    expect(spawnRes.spawns).toEqual([
      {
        title: "Tool Spawn",
        prompt: "From tool",
        entryStage: "implement",
        context: { idx: 1 },
      },
      {
        title: "Single XML",
        prompt: "From single XML",
        entryWorker: "task-worker",
      },
      {
        title: "Batch 1",
        prompt: "Batch p1",
      },
      {
        title: "Batch 2",
        prompt: "Batch p2",
      },
    ]);

    const badSpawnStandin = join(workDir, "bad-spawn.mjs");
    await writeFile(
      badSpawnStandin,
      `
process.stdin.resume();
process.stdin.on("end", () => {
  process.stdout.write(JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "text", text: "<factory-spawn>{bad-json</factory-spawn>" }] }
  }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", session_id: "s-bad-spawn" }) + "\\n");
});
`,
      "utf8",
    );
    const badSpawnRes = await new ClaudeCodeAdapter({ binaryPath: badSpawnStandin }).runTurn({
      sessionId: "s-bad-spawn",
      workItemId: "wi-bad-spawn",
      worker: makeWorker(),
      prompt: "bad spawn",
      systemPrompt: "sys",
      lease,
      hooks: makeMockHooks().session,
    });
    expect(badSpawnRes.success).toBe(false);
    expect(badSpawnRes.error).toContain("Malformed <factory-spawn>");
  });

  it("resolves claude binary preferring override, CLAUDE_BIN, PATH, and ~/.local/bin fallback", async () => {
    const tempHome = await makeTempDir("of-claude-home-");
    const pathDir = join(tempHome, "path-bin");
    const localBinDir = join(tempHome, ".local", "bin");
    mkdirSync(pathDir, { recursive: true });
    mkdirSync(localBinDir, { recursive: true });

    const localExeName = process.platform === "win32" ? "claude.exe" : "claude";
    const localBinPath = join(localBinDir, localExeName);
    await writeFile(localBinPath, "stub", "utf8");

    const origEnv = {
      CLAUDE_BIN: process.env.CLAUDE_BIN,
      PATH: process.env.PATH,
      Path: process.env.Path,
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
    };

    try {
      delete process.env.CLAUDE_BIN;
      process.env.HOME = tempHome;
      process.env.USERPROFILE = tempHome;
      delete process.env.Path;
      process.env.PATH = join(tempHome, "empty-path");

      expect(resolveClaudeBinaryPath("/explicit/claude")).toBe("/explicit/claude");
      expect(resolveClaudeBinaryPath()).toBe(localBinPath);

      const pathExeName = process.platform === "win32" ? "claude.cmd" : "claude";
      await writeFile(join(pathDir, pathExeName), "stub", "utf8");
      process.env.PATH = `${pathDir}${delimiter}${join(tempHome, "empty-path")}`;
      expect(resolveClaudeBinaryPath()).toBe("claude");

      process.env.CLAUDE_BIN = "/env/claude";
      expect(resolveClaudeBinaryPath()).toBe("/env/claude");
    } finally {
      if (origEnv.CLAUDE_BIN !== undefined) {
        process.env.CLAUDE_BIN = origEnv.CLAUDE_BIN;
      } else {
        delete process.env.CLAUDE_BIN;
      }
      if (origEnv.PATH !== undefined) {
        process.env.PATH = origEnv.PATH;
      } else {
        delete process.env.PATH;
      }
      if (origEnv.Path !== undefined) {
        process.env.Path = origEnv.Path;
      } else {
        delete process.env.Path;
      }
      if (origEnv.HOME !== undefined) {
        process.env.HOME = origEnv.HOME;
      } else {
        delete process.env.HOME;
      }
      if (origEnv.USERPROFILE !== undefined) {
        process.env.USERPROFILE = origEnv.USERPROFILE;
      } else {
        delete process.env.USERPROFILE;
      }
    }
  });
});
