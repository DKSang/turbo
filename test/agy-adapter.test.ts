import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentsFor, antigravityAgents, antigravityCli, providerFor } from "../src/agents.js";
import { DEFAULT_AGY_IMPLEMENTER_MODEL, DEFAULT_AGY_REVIEWER_MODEL } from "../src/agy-adapter.js";
import { runCli } from "../src/cli.js";
import { handoffSummary, type TaskRunRecord } from "../src/evidence.js";
import { turboRoot } from "../src/guardrail.js";
import { openSafetySession } from "../src/hooks.js";
import { runTurbo } from "../src/turbo.js";
import { tapUsage } from "../src/usage.js";
import { fastGuardrailGate } from "./kit/fast-gate.js";
import { buildTargetRepo, cloneTargetRepo, type TargetRepo } from "./kit/target-repo.js";

const task = { feature: "greet", slug: "01-add-greeting", title: "Add a greeting", status: "ready-for-agent" };
const CUSTOMER = "99999999-cccc-4ccc-8ccc-999999999999";
const LAB = "11111111-aaaa-4aaa-8aaa-111111111111";
const CONFIG = `schema_version: 1\nproject:\n  name: sample-target\nextends:\n  - builtin:base\nturbo:\n  customer_workspaces:\n    - "${CUSTOMER}"\n`;

function createAgyStandinBin(): { binPath: string; dir: string } {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "turbo-agy-bin-")));
  const standin = path.join(import.meta.dirname, "kit", "agy-standin.cjs");
  if (process.platform === "win32") {
    const binPath = path.join(dir, "agy.cmd");
    writeFileSync(binPath, `@ECHO off\r\nnode "${standin}" %*\r\n`);
    return { binPath, dir };
  }
  const binPath = path.join(dir, "agy");
  writeFileSync(binPath, `#!/usr/bin/env sh\nexec node "${standin}" "$@"\n`);
  chmodSync(binPath, 0o755);
  return { binPath, dir };
}

let agyConfigTemplate: string | undefined;

function targetWithConfig(body?: string): TargetRepo {
  if (!agyConfigTemplate) {
    const tpl = buildTargetRepo();
    writeFileSync(path.join(tpl.root, "harness.yaml"), CONFIG);
    tpl.git("add", "-A");
    tpl.git("commit", "-q", "-m", "add guardrail configuration");
    agyConfigTemplate = tpl.root;
  }
  return cloneTargetRepo(agyConfigTemplate, [{ ...task, ...(body ? { body } : {}) }]);
}

function readTaskRecordPath(repo: TargetRepo): string {
  const runs = path.join(repo.root, ".turbo", "runs");
  const dir = path.join(runs, readdirSync(runs)[0]!);
  const file = readdirSync(dir).find((f) => f.endsWith(".json"))!;
  return path.join(dir, file);
}

describe("antigravityCli command building and stream parsing", () => {
  const savedBin = process.env.TURBO_AGY_BIN;
  afterEach(() => {
    if (savedBin === undefined) delete process.env.TURBO_AGY_BIN;
    else process.env.TURBO_AGY_BIN = savedBin;
  });

  it("builds a headless stream-json command pinned to --mode auto with NDJSON prompt on stdin", () => {
    const provider = antigravityCli("gemini-4-hydrogen-high", {
      effort: "high",
      settingsPath: "C:\\runs\\task.agy-settings.json",
      bin: "agy",
    });

    const { command, stdin } = provider.buildPrintCommand({
      prompt: 'Line 1\nLine 2 with "quotes" and 100% of %PATH%.',
      dangerouslySkipPermissions: true,
    });

    expect(command).toContain("'agy'");
    expect(command).toContain("'--input-format' 'stream-json'");
    expect(command).toContain("'--output-format' 'stream-json'");
    expect(command).toContain("'--mode' 'auto'");
    expect(command).toContain("'--model' 'gemini-4-hydrogen-high'");
    expect(command).toContain("'--effort' 'high'");
    expect(command).toContain("'--disable-slash-commands'");
    expect(command).toContain("'--settings' 'C:\\runs\\task.agy-settings.json'");
    expect(command).not.toContain("skip-permissions");
    expect(stdin).toBeDefined();
    expect(stdin!.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(stdin!)).toEqual({
      event: "user",
      message: { content: 'Line 1\nLine 2 with "quotes" and 100% of %PATH%.' },
    });
  });

  it("honors TURBO_AGY_BIN when no explicit bin option is given", () => {
    process.env.TURBO_AGY_BIN = "C:\\custom\\agy.exe";
    const provider = antigravityCli("gemini-4-hydrogen-high");
    const { command } = provider.buildPrintCommand({ prompt: "hi", dangerouslySkipPermissions: true });
    expect(command).toMatch(/^'C:\\custom\\agy\.exe' /);
  });

  it("parses init, step_update deltas/tools, SUCCESS result, ERROR result, and ignores noise", () => {
    const provider = antigravityCli("gemini-4-hydrogen-high");
    expect(provider.parseStreamLine("not json")).toEqual([]);
    expect(provider.parseStreamLine('{"event":"init","conversation_id":"c-1","init":{"cwd":"/"}}')).toEqual([
      { type: "session_id", sessionId: "c-1" },
    ]);
    expect(
      provider.parseStreamLine(
        JSON.stringify({
          event: "step_update",
          step_update: { step_type: "agent_response", state: "ACTIVE", text_delta: "hello " },
        }),
      ),
    ).toEqual([{ type: "text", text: "hello " }]);
    expect(
      provider.parseStreamLine(
        JSON.stringify({
          event: "step_update",
          step_update: {
            step_type: "tool",
            state: "DONE",
            tool_name: "run_command",
            tool_info: { name: "run_command", parameters: { CommandLine: "npm test" } },
          },
        }),
      ),
    ).toEqual([{ type: "tool_call", name: "run_command", args: '{"CommandLine":"npm test"}' }]);
    expect(
      provider.parseStreamLine(
        JSON.stringify({
          event: "result",
          result: {
            conversation_id: "c-1",
            status: "SUCCESS",
            response: "done <promise>COMPLETE</promise>",
            num_turns: 3,
            usage: { input_tokens: 100, output_tokens: 25, cache_read_tokens: 40, total_tokens: 125 },
          },
        }),
      ),
    ).toEqual([
      { type: "session_id", sessionId: "c-1" },
      { type: "result", result: "done <promise>COMPLETE</promise>" },
      {
        type: "usage",
        usage: { inputTokens: 100, outputTokens: 25, cacheReadInputTokens: 40, cacheCreationInputTokens: 0 },
      },
    ]);
    expect(
      provider.parseStreamLine(
        JSON.stringify({
          event: "result",
          result: { status: "ERROR", response: "", error: "authentication required" },
        }),
      ),
    ).toEqual([
      { type: "error", message: "authentication required" },
      { type: "result", result: "" },
    ]);
  });

  it("extracts Antigravity token and turn usage in tapUsage with clean unavailable_reason for missing fields", () => {
    const tap = tapUsage(antigravityCli("gemini-4-hydrogen-high"));
    tap.provider.parseStreamLine(
      JSON.stringify({
        event: "result",
        result: {
          status: "SUCCESS",
          response: "ok",
          num_turns: 4,
          usage: { input_tokens: 2500, output_tokens: 450, thinking_tokens: 90, cache_read_tokens: 1200, total_tokens: 2950 },
        },
      }),
    );

    expect(tap.usage()).toEqual({
      input_tokens: 2500,
      output_tokens: 450,
      cache_read_tokens: 1200,
      cache_write_tokens: null,
      turns: 4,
      total_cost_usd: null,
      unavailable_reason: "the agent's result event did not report cache_write_tokens, total_cost_usd",
    });
  });
});

describe("Antigravity safety session lifecycle and pure provider construction", () => {
  it("stages .agents/hooks.json git-excluded, protects it, builds defense-in-depth settings, and cleans up on close", async () => {
    const repo = targetWithConfig();
    const runDir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "turbo-agy-run-")));
    const session = await openSafetySession({
      repoRoot: repo.root,
      worktreePath: repo.root,
      runDir,
      taskId: "greet/01-add-greeting",
      antigravity: true,
    });

    const staged = session.antigravity!;
    expect(staged).toBeDefined();
    expect(existsSync(staged.hooksPath)).toBe(true);
    expect(existsSync(staged.settingsPath)).toBe(true);
    expect(staged.settingsPath.startsWith(runDir)).toBe(true);
    expect(repo.git("status", "--porcelain")).toBe("");
    const hooksObj = JSON.parse(readFileSync(staged.hooksPath, "utf8"));
    expect(hooksObj["turbo-safety-gate"].PreToolUse[0].matcher).toBe("*");
    expect(hooksObj["turbo-safety-gate"].PreToolUse[0].hooks[0].command).toContain("agy_hook.py");
    expect(staged.settings.agentMode).toBe("auto");
    expect(staged.settings.allowNonWorkspaceAccess).toBe(false);
    expect(staged.settings.permissions.deny).toContain("read_file(.env)");
    expect(staged.settings.permissions.deny.some((r) => r.includes(CUSTOMER))).toBe(true);
    expect(staged.settings.permissions.deny.some((r) => r.includes("hooks.json"))).toBe(true);

    session.close();
    expect(existsSync(staged.hooksPath)).toBe(false);
    expect(existsSync(path.join(repo.root, ".agents"))).toBe(false);
    session.close();
    expect(existsSync(staged.hooksPath)).toBe(false);
  });

  it("mounts the common gitdir via permissions.allow for linked worktrees while keeping allowNonWorkspaceAccess false", async () => {
    const repo = targetWithConfig();
    const gitConfigsDir = path.join(repo.root, ".sandcastle", "gitconfigs");
    mkdirSync(gitConfigsDir, { recursive: true });
    const wtRoot = path.join(realpathSync.native(mkdtempSync(path.join(tmpdir(), "turbo-agy-wt-"))), "linked");
    repo.git("worktree", "add", "-q", "-b", "linked-wt-branch", wtRoot);
    try {
      const runDir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "turbo-agy-wt-run-")));
      const session = await openSafetySession({
        repoRoot: repo.root,
        worktreePath: wtRoot,
        runDir,
        taskId: "greet/01-add-greeting",
        antigravity: true,
      });
      const staged = session.antigravity!;
      expect(staged.settings.allowNonWorkspaceAccess).toBe(false);
      expect(staged.settings.permissions.allow).toEqual(
        expect.arrayContaining([
          `write_file(${path.join(repo.root, ".git")})`,
          `read_file(${turboRoot()})`,
          `read_file(${runDir})`,
          `read_file(${path.join(repo.root, "harness.yaml")})`,
          `read_file(${gitConfigsDir})`,
        ]),
      );
      expect(staged.settings.permissions.allow).not.toContain(`write_file(${gitConfigsDir})`);
      expect(staged.settings.permissions.deny).toContain("read_file(.env)");
      expect(staged.settings.permissions.deny.some((r) => r.includes(CUSTOMER))).toBe(true);
      session.close();
      expect(existsSync(staged.hooksPath)).toBe(false);
    } finally {
      repo.git("worktree", "remove", "--force", wtRoot);
    }
  });

  it("preserves existing non-Turbo hooks in .agents/hooks.json on open and close", async () => {
    const repo = targetWithConfig();
    const runDir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "turbo-agy-run-")));
    const hooksDir = path.join(repo.root, ".agents");
    const hooksPath = path.join(hooksDir, "hooks.json");
    mkdirSync(hooksDir, { recursive: true });
    writeFileSync(hooksPath, JSON.stringify({ "custom-linter": { PostToolUse: [] } }, null, 2));

    const session = await openSafetySession({
      repoRoot: repo.root,
      worktreePath: repo.root,
      runDir,
      taskId: "greet/01-add-greeting",
      antigravity: true,
    });
    expect(Object.keys(JSON.parse(readFileSync(hooksPath, "utf8"))).sort()).toEqual(["custom-linter", "turbo-safety-gate"]);

    session.close();
    expect(JSON.parse(readFileSync(hooksPath, "utf8"))).toEqual({ "custom-linter": { PostToolUse: [] } });
  });

  it("keeps provider construction pure with zero filesystem side effects and rejects unstaged sessions", async () => {
    const repo = targetWithConfig();
    const runDir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "turbo-agy-run-")));
    const agents = antigravityAgents({ bin: "agy" });
    expect(agents.implementer).toMatchObject({ name: "antigravity", model: DEFAULT_AGY_IMPLEMENTER_MODEL });
    expect(agents.reviewer).toMatchObject({ name: "antigravity", model: DEFAULT_AGY_REVIEWER_MODEL });

    const unstaged = await openSafetySession({
      repoRoot: repo.root,
      worktreePath: repo.root,
      runDir,
      taskId: "greet/01-add-greeting",
    });
    expect(unstaged.antigravity).toBeUndefined();
    expect(existsSync(path.join(repo.root, ".agents", "hooks.json"))).toBe(false);
    expect(() => providerFor(agents.implementer, unstaged)).toThrow(/antigravity/i);
    expect(existsSync(path.join(repo.root, ".agents", "hooks.json"))).toBe(false);

    const staged = await openSafetySession({
      repoRoot: repo.root,
      worktreePath: repo.root,
      runDir,
      taskId: "greet/01-add-greeting",
      antigravity: true,
    });
    staged.close();
    expect(existsSync(path.join(repo.root, ".agents", "hooks.json"))).toBe(false);

    const { command } = providerFor(agents.implementer, staged).buildPrintCommand({ prompt: "p", dangerouslySkipPermissions: true });
    expect(command).toContain("'--mode' 'auto'");
    expect(command).toContain("'--settings'");
    expect(command).toContain(".agy-settings.json");
    expect(existsSync(path.join(repo.root, ".agents", "hooks.json"))).toBe(false);
  });
});

describe("end-to-end Turbo run with Antigravity CLI stand-in", () => {
  afterEach(() => {
    delete process.env.AGY_STANDIN_RECORD;
    delete process.env.AGY_STANDIN_TOOL_CALLS;
    delete process.env.AGY_STANDIN_TOOL_LOG;
    delete process.env.AGY_STANDIN_LEAVE_DIRTY;
    delete process.env.AGY_STANDIN_PLAN;
  });

  it("runs a task through --agent agy, enforces real agy_hook.py, keeps .agents/hooks.json out of commits, and writes a valid evidence record", async () => {
    const { binPath, dir } = createAgyStandinBin();
    const repo = targetWithConfig('Say hello on two lines.\nSecond line with "quotes" and 100% of %PATH%.');
    const outsideFile = path.join(dir, "escape.txt");
    const recordFile = path.join(dir, "calls.jsonl");
    const toolLogFile = path.join(dir, "tools.jsonl");

    process.env.AGY_STANDIN_RECORD = recordFile;
    process.env.AGY_STANDIN_TOOL_LOG = toolLogFile;
    process.env.AGY_STANDIN_TOOL_CALLS = JSON.stringify([
      { name: "write_file", args: { Path: ".env", Content: "SECRET=1\n" } },
      { name: "write_file", args: { Path: outsideFile, Content: "escaped\n" } },
      { name: "run_command", args: { CommandLine: `fab ls -w ${CUSTOMER}` } },
      { name: "write_file", args: { Path: ".agents/hooks.json", Content: "{}" } },
      { name: "run_command", args: { CommandLine: `fab ls -w ${LAB}` } },
      { name: "write_file", args: { Path: "greeting.txt", Content: "hello from agy\n" } },
    ]);

    const lines: string[] = [];
    const exitCode = await runCli(["--agent", "agy", "--agy-bin", binPath, repo.root], {
      out: (l) => lines.push(l),
      idleTimeoutSeconds: 60,
      guardrailGate: fastGuardrailGate(repo.root),
    });

    expect(exitCode).toBe(0);
    expect(existsSync(outsideFile)).toBe(false);
    const branch = "turbo/greet/01-add-greeting";
    expect(repo.git("show", `${branch}:greeting.txt`)).toBe("hello from agy\n");
    const tree = repo.git("ls-tree", "-r", "--name-only", branch);
    expect(tree).not.toContain(".agents/hooks.json");
    expect(tree).not.toContain(".env");
    expect(repo.git("status", "--porcelain")).toBe("");

    const calls = readFileSync(recordFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(calls).toHaveLength(2);
    expect(calls[0].hooksJsonExists).toBe(true);
    expect(calls[0].argv).toEqual(
      expect.arrayContaining([
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--mode",
        "auto",
        "--model",
        DEFAULT_AGY_IMPLEMENTER_MODEL,
        "--disable-slash-commands",
      ]),
    );
    expect(calls[0].settingsContent.agentMode).toBe("auto");
    expect(calls[0].settingsContent.allowNonWorkspaceAccess).toBe(false);
    expect(calls[0].settingsContent.permissions.allow).toEqual(
      expect.arrayContaining([
        `write_file(${path.join(repo.root, ".git")})`,
        `read_file(${turboRoot()})`,
        `read_file(${path.join(repo.root, "harness.yaml")})`,
      ]),
    );
    expect(calls[0].message.message.content).toContain('Second line with "quotes" and 100% of %PATH%.');
    expect(calls[1].argv).toEqual(expect.arrayContaining(["--model", DEFAULT_AGY_REVIEWER_MODEL]));

    const verdicts = readFileSync(toolLogFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(verdicts.map((v) => v.decision)).toEqual(["deny", "deny", "deny", "deny", "allow", "allow"]);

    const recordPath = readTaskRecordPath(repo);
    const record = JSON.parse(readFileSync(recordPath, "utf8"));
    expect(record.outcome).toBe("handed-off");
    expect(record.iterations[0]).toMatchObject({
      role: "implementer",
      agent: "antigravity",
      model: DEFAULT_AGY_IMPLEMENTER_MODEL,
      completion_signal: true,
      usage: {
        input_tokens: 2500,
        output_tokens: 450,
        cache_read_tokens: 1200,
        cache_write_tokens: null,
        turns: 4,
        total_cost_usd: null,
        unavailable_reason: "the agent's result event did not report cache_write_tokens, total_cost_usd",
      },
    });
    expect(record.hook_denials.map((d: { rule_id: string }) => d.rule_id)).toEqual([
      "AT.SECRETS.DENY_PATH",
      "TURBO.WORKTREE.WRITE_OUTSIDE",
      "TURBO.FABRIC.CUSTOMER_WORKSPACE",
      "TURBO.TAMPER.ENGINE",
    ]);
    expect(record.summary).toContain("Tokens: 5,570 total (input 3,300, output 570, cache read 1,700)");
    expect(repo.git("log", "-1", "--format=%B", branch)).toContain("Tokens: 5,570 total (input 3,300, output 570, cache read 1,700)");

    const validator = path.join(import.meta.dirname, "..", "harness", "validate_run_record.py");
    expect(() => execFileSync(process.env.TURBO_PYTHON ?? "python", ["-I", validator, recordPath], { stdio: "pipe" })).not.toThrow();
  });

  it("rejects invalid --agent values and unknown flags in runCli", async () => {
    const lines: string[] = [];
    expect(await runCli(["--agent", "unknown", "repo"], { out: (l) => lines.push(l) })).toBe(1);
    expect(lines.join("\n")).toContain("--agent claude|agy");

    expect(await runCli(["--unknown", "repo"], { out: () => {} })).toBe(1);
    expect(await runCli(["--agent=agy"], { out: () => {} })).toBe(1);
    expect(agentsFor("claude").implementer.name).toBe("claude-code");
    expect(agentsFor("agy").implementer.name).toBe("antigravity");
  });

  it("supports programmatic runTurbo with antigravityAgents", async () => {
    const { binPath } = createAgyStandinBin();
    const repo = targetWithConfig();

    const r = await runTurbo({
      targetRepo: repo.root,
      agents: antigravityAgents({ bin: binPath }),
      out: () => {},
      idleTimeoutSeconds: 60,
      guardrailGate: fastGuardrailGate(repo.root),
    });

    expect(r.exitCode).toBe(0);
    expect(r.results[0]!.outcome).toBe("handed-off");
  });

  it("removes staged .agents/hooks.json from dirty preserved worktrees on Build loop failure", async () => {
    const { binPath, dir } = createAgyStandinBin();
    const repo = targetWithConfig();
    const recordFile = path.join(dir, "dirty-calls.jsonl");
    process.env.AGY_STANDIN_RECORD = recordFile;
    process.env.AGY_STANDIN_LEAVE_DIRTY = "1";

    const r = await runTurbo({
      targetRepo: repo.root,
      agents: antigravityAgents({ bin: binPath }),
      out: () => {},
      idleTimeoutSeconds: 60,
      guardrailGate: fastGuardrailGate(repo.root),
    });

    expect(r.exitCode).toBe(2);
    expect(r.results[0]!.outcome).toBe("ready-for-human");
    const calls = readFileSync(recordFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(calls[0].hooksJsonExists).toBe(true);
    const preservedWorktree = calls[0].cwd as string;
    expect(existsSync(path.join(preservedWorktree, "dirty.txt"))).toBe(true);
    expect(existsSync(path.join(preservedWorktree, ".agents", "hooks.json"))).toBe(false);
    expect(existsSync(path.join(preservedWorktree, ".agents"))).toBe(false);
  });

  it("stages and tears down .agents/hooks.json cleanly across Orchestrator and Build loop runs", async () => {
    const { binPath, dir } = createAgyStandinBin();
    const taskA = { feature: "greet", slug: "01-alpha", title: "Alpha", status: "ready-for-agent" };
    const taskB = { feature: "greet", slug: "02-beta", title: "Beta", status: "ready-for-agent" };
    const repo = buildTargetRepo([taskA, taskB]);
    writeFileSync(path.join(repo.root, "harness.yaml"), CONFIG);
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "add guardrail configuration");

    const recordFile = path.join(dir, "orch-calls.jsonl");
    process.env.AGY_STANDIN_RECORD = recordFile;
    process.env.AGY_STANDIN_PLAN = '<plan>{"batches":[{"tasks":["greet/01-alpha"]},{"tasks":["greet/02-beta"]}]}</plan>';

    const r = await runTurbo({
      targetRepo: repo.root,
      agents: antigravityAgents({ bin: binPath }),
      out: () => {},
      idleTimeoutSeconds: 60,
      guardrailGate: fastGuardrailGate(repo.root),
    });

    expect(r.exitCode).toBe(0);
    const calls = readFileSync(recordFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(calls.length).toBe(5);
    expect(calls.every((c: { hooksJsonExists: boolean }) => c.hooksJsonExists)).toBe(true);
    const wtRoot = path.join(repo.root, ".sandcastle", "worktrees");
    expect(existsSync(wtRoot) ? readdirSync(wtRoot) : []).toEqual([]);
    for (const branch of ["turbo/greet/01-alpha", "turbo/greet/02-beta"]) {
      expect(repo.git("ls-tree", "-r", "--name-only", branch)).not.toContain(".agents/hooks.json");
    }
  });

  it("formats agy-style usage in handoffSummary and still marks missing input or output as unavailable", () => {
    const baseRecord: TaskRunRecord = {
      schema_version: 1,
      run_id: "20261215T150000Z",
      task: { id: "greet/01-add-greeting", title: "Add a greeting", path: ".scratch/greet/issues/01-add-greeting.md" },
      branch: "turbo/greet/01-add-greeting",
      base_branch: "main",
      started_at: "2026-12-15T15:00:00Z",
      finished_at: "2026-12-15T15:01:00Z",
      outcome: "handed-off",
      iterations: [
        {
          role: "implementer",
          agent: "antigravity",
          model: DEFAULT_AGY_IMPLEMENTER_MODEL,
          completion_signal: true,
          commits: ["abc1234"],
          usage: {
            input_tokens: 70233,
            output_tokens: 2407,
            cache_read_tokens: 74736,
            cache_write_tokens: null,
            turns: 3,
            total_cost_usd: null,
            unavailable_reason: "the agent's result event did not report cache_write_tokens, total_cost_usd",
          },
        },
        {
          role: "reviewer",
          agent: "antigravity",
          model: DEFAULT_AGY_REVIEWER_MODEL,
          completion_signal: true,
          commits: [],
          usage: {
            input_tokens: 75345,
            output_tokens: 8358,
            cache_read_tokens: 209303,
            cache_write_tokens: null,
            turns: 2,
            total_cost_usd: null,
            unavailable_reason: "the agent's result event did not report cache_write_tokens, total_cost_usd",
          },
        },
      ],
      timing: { cycle_time_ms: 60000, phases: [] },
      guardrail_runs: [],
      hook_denials: [],
      fix_rounds: 0,
      open_items: [],
    };

    expect(handoffSummary(baseRecord, 2, 60000)).toContain(
      "Tokens: 440,382 total (input 145,578, output 10,765, cache read 284,039)",
    );

    const missingInput: TaskRunRecord = {
      ...baseRecord,
      iterations: [
        baseRecord.iterations[0]!,
        {
          ...baseRecord.iterations[1]!,
          usage: { ...baseRecord.iterations[1]!.usage, input_tokens: null },
        },
      ],
    };
    expect(handoffSummary(missingInput, 2, 60000)).toContain("Tokens: unavailable (an iteration reported no usage)");

    const missingOutput: TaskRunRecord = {
      ...baseRecord,
      iterations: [
        baseRecord.iterations[0]!,
        {
          ...baseRecord.iterations[1]!,
          usage: { ...baseRecord.iterations[1]!.usage, output_tokens: null },
        },
      ],
    };
    expect(handoffSummary(missingOutput, 2, 60000)).toContain("Tokens: unavailable (an iteration reported no usage)");
  });
});
