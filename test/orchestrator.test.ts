import { describe, expect, it } from "vitest";
import { defaultAgents } from "../src/agents.js";
import { buildTargetRepo } from "./kit/target-repo.js";
import { A, B, plan, turbo } from "./kit/turbo-run.js";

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


