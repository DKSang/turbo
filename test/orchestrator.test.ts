import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { defaultAgents } from "../src/agents.js";
import { buildTargetRepo } from "./kit/target-repo.js";
import { A, B, plan, runFolder, turbo } from "./kit/turbo-run.js";

describe("the Orchestrator's plan", () => {
  it.each([
    ["is not JSON", "<plan>not json</plan>", /not valid JSON/i],
    ["is missing", "I could not decide.", /no <plan>/i],
    ["has no batches", `<plan>{"batches":[]}</plan>`, /batches/i],
    ["names an unknown task", plan(["demo/01-alpha", "demo/nope"], ["demo/02-beta"]), /unknown task "demo\/nope"/i],
    ["leaves a ready task out", plan(["demo/01-alpha"]), /demo\/02-beta.*not in the plan/i],
    ["lists a task twice", plan(["demo/01-alpha", "demo/02-beta"], ["demo/01-alpha"]), /demo\/01-alpha.*more than once/i],
    ["has a batch of the wrong shape", `<plan>{"batches":[{"tasks":"demo/01-alpha"}]}</plan>`, /batches\[0\]\.tasks/i],
  ] as [string, string, RegExp][])("fails the run fast, changing no task, when the plan %s", async (_n, say, error) => {
    const repo = buildTargetRepo([A, B]);
    const before = [A, B].map((t) => repo.readTask(t.feature, t.slug));

    const r = await turbo(repo, { orchestrator: { say } });

    expect(r.exitCode).toBe(1);
    expect(r.output).toMatch(/orchestrator/i);
    expect(r.output).toMatch(error);
    expect(r.results).toEqual([]);
    expect([A, B].map((t) => repo.readTask(t.feature, t.slug))).toEqual(before);
    expect(repo.git("branch", "--list", "turbo/*")).toBe("");
    expect(repo.git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  });

  it.each([
    ["alongside", plan(["demo/01-alpha", "demo/02-beta"])],
    ["before", plan(["demo/02-beta"], ["demo/01-alpha"])],
  ])("fails the run fast when it plans a task %s the task it is blocked by", async (_n, say) => {
    const repo = buildTargetRepo([A, { ...B, blockedBy: "01" }]);

    const r = await turbo(repo, { orchestrator: { say } });

    expect(r.exitCode).toBe(1);
    expect(r.output).toMatch(/"demo\/02-beta" is blocked by "demo\/01-alpha" but is not planned after it/);
    expect(repo.readTask("demo", "02-beta")).toContain("**Status:** ready-for-agent");
  });

  it("fails the run fast when the Orchestrator agent itself fails", async () => {
    const repo = buildTargetRepo([A, B]);

    const r = await turbo(repo, { orchestrator: { exitCode: 3, stderr: "boom" } });

    expect(r.exitCode).toBe(1);
    expect(r.output).toMatch(/orchestrator.*failed/i);
    expect(repo.readTask("demo", "01-alpha")).toContain("**Status:** ready-for-agent");
  });

  it("refuses to run several tasks without an Orchestrator", async () => {
    const repo = buildTargetRepo([A, B]);

    const r = await turbo(repo, {});

    expect(r.exitCode).toBe(1);
    expect(r.output).toMatch(/orchestrator/i);
    expect(repo.readTask("demo", "01-alpha")).toContain("**Status:** ready-for-agent");
  });
});

const ORCHESTRATOR_USAGE = {
  inputTokens: 800,
  outputTokens: 150,
  cacheReadTokens: 12000,
  cacheWriteTokens: 1500,
  turns: 2,
  totalCostUsd: 0.042,
};

const readPlanRecord = (repo: ReturnType<typeof buildTargetRepo>) =>
  JSON.parse(readFileSync(path.join(runFolder(repo), "orchestrator", "plan.json"), "utf8"));

describe("Orchestrator usage, duration, and prompt context", () => {
  it("records Orchestrator token usage and duration in plan.json", async () => {
    const repo = buildTargetRepo([A, B]);

    const r = await turbo(repo, {
      orchestrator: { say: plan(["demo/01-alpha", "demo/02-beta"]), usage: ORCHESTRATOR_USAGE },
    });

    expect(r.exitCode).toBe(0);
    const record = readPlanRecord(repo);
    expect(record.usage).toEqual({
      input_tokens: 800,
      output_tokens: 150,
      cache_read_tokens: 12000,
      cache_write_tokens: 1500,
      turns: 2,
      total_cost_usd: 0.042,
    });
    expect(record.duration_ms).toBeGreaterThanOrEqual(0);
    expect(Math.abs(record.duration_ms - (Date.parse(record.finished_at) - Date.parse(record.started_at)))).toBeLessThanOrEqual(1000);
  });

  it("still records usage and duration in plan.json when the plan is unusable", async () => {
    const repo = buildTargetRepo([A, B]);

    const r = await turbo(repo, {
      orchestrator: { say: "<plan>{}</plan>", usage: ORCHESTRATOR_USAGE },
    });

    expect(r.exitCode).toBe(1);
    const record = readPlanRecord(repo);
    expect(record.error).toMatch(/batches/);
    expect(record.usage).toMatchObject({ input_tokens: 800, output_tokens: 150, turns: 2, total_cost_usd: 0.042 });
    expect(record.duration_ms).toBeGreaterThanOrEqual(0);
  });

  it("records null usage with unavailable_reason in plan.json when the Orchestrator reports no usage", async () => {
    const repo = buildTargetRepo([A, B]);

    const r = await turbo(repo, {
      orchestrator: { say: plan(["demo/01-alpha", "demo/02-beta"]) },
    });

    expect(r.exitCode).toBe(0);
    const record = readPlanRecord(repo);
    expect(record.usage).toEqual({
      input_tokens: null,
      output_tokens: null,
      cache_read_tokens: null,
      cache_write_tokens: null,
      turns: null,
      total_cost_usd: null,
      unavailable_reason: expect.stringContaining("no result event with usage"),
    });
    expect(record.duration_ms).toBeGreaterThanOrEqual(0);
  });

  it("injects repo context into the Orchestrator prompt with no shell expressions in its static prefix", async () => {
    const repo = buildTargetRepo([A, B]);
    const recordTo = path.join(realpathSync.native(mkdtempSync(path.join(tmpdir(), "turbo-orch-ctx-"))), "calls.jsonl");

    const r = await turbo(repo, {
      orchestrator: { say: plan(["demo/01-alpha", "demo/02-beta"]), recordTo },
    });

    expect(r.exitCode).toBe(0);
    const [call] = readFileSync(recordTo, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { prompt: string });
    expect(call!.prompt).toContain("----- REPO CONTEXT -----");
    expect(call!.prompt).toContain("Base: main");
    const prefix = call!.prompt.split("===== TASK")[0]!;
    expect(prefix.replace(/<[^>]*>/g, "")).not.toMatch(/\$|%\w+%|\||&&|\bgrep\b|\bjq\b|!`/);
  });
});

describe("the real Orchestrator configuration", () => {
  it("is Claude Code, Opus 5.5, effort medium, auto permission mode, with the session's safety hooks", () => {
    const { orchestrator } = defaultAgents();
    expect(orchestrator).toMatchObject({ name: "claude-code", model: "claude-opus-5-5" });

    const session = { settings: { hooks: { PreToolUse: [] } }, policyPath: "p", denialLog: "d" };
    const provider = typeof orchestrator!.provider === "function" ? orchestrator!.provider(session) : orchestrator!.provider;
    const { command } = provider.buildPrintCommand({ prompt: "p", dangerouslySkipPermissions: true });

    expect(command).toContain("--model 'claude-opus-5-5'");
    expect(command).toContain("--effort medium");
    expect(command).toContain("--permission-mode auto");
    expect(command).toContain("--settings");
  });
});


