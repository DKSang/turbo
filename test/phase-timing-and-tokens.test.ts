import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runTurbo } from "../src/turbo.js";
import { fakeAgent, fakeAgents, type FakeAgentSpec, type FakeInvocation } from "./kit/fake-agent.js";
import { fastGuardrailGate } from "./kit/fast-gate.js";
import { fastWorktreeManager } from "./kit/fast-worktree.js";
import { buildTargetRepo, type TargetRepo, type TaskFixture } from "./kit/target-repo.js";
import { runFolder } from "./kit/turbo-run.js";

const ready: TaskFixture = { feature: "greet", slug: "01-add-greeting", title: "Add a greeting", status: "ready-for-agent" };
const GOOD = { "greeting.txt": "hello\n" };
const BAD = { "bad.py": "x = 1  # noqa\n" };
const FIXED = { "bad.py": "x = 1\n" };
const ONE_SECOND_MS = 1000;

type Script = FakeAgentSpec | ((call: FakeInvocation) => FakeAgentSpec);

async function turbo(repo: TargetRepo, implementer: Script, reviewer: Script = {}) {
  const lines: string[] = [];
  const result = await runTurbo({ targetRepo: repo.root, agents: fakeAgents(fakeAgent(implementer), fakeAgent(reviewer)), out: (l) => lines.push(l), idleTimeoutSeconds: 60, guardrailGate: fastGuardrailGate(repo.root), worktreeManager: fastWorktreeManager });
  return { ...result, output: lines.join("\n") };
}

const readRecord = (repo: TargetRepo) => {
  const dir = runFolder(repo);
  const [file] = readdirSync(dir).filter((f) => f.endsWith(".json"));
  return JSON.parse(readFileSync(path.join(dir, file!), "utf8"));
};

const IMPLEMENTER_USAGE = { inputTokens: 1200, outputTokens: 3400, cacheReadTokens: 56000, cacheWriteTokens: 7800, turns: 14, totalCostUsd: 0.4321 };
const REVIEWER_USAGE = { inputTokens: 90, outputTokens: 210, cacheReadTokens: 4000, cacheWriteTokens: 500, turns: 3, totalCostUsd: 0.05 };

describe("iteration tokens in the task run record", () => {
  it("keeps the tokens, turns and cost the agent reported, per iteration", async () => {
    const repo = buildTargetRepo([ready]);

    const r = await turbo(repo, { writes: GOOD, usage: IMPLEMENTER_USAGE }, { usage: REVIEWER_USAGE });

    expect(r.exitCode).toBe(0);
    const { iterations } = readRecord(repo);
    expect(iterations[0].usage).toEqual({ input_tokens: 1200, output_tokens: 3400, cache_read_tokens: 56000, cache_write_tokens: 7800, turns: 14, total_cost_usd: 0.4321 });
    expect(iterations[1].usage).toEqual({ input_tokens: 90, output_tokens: 210, cache_read_tokens: 4000, cache_write_tokens: 500, turns: 3, total_cost_usd: 0.05 });
  });

  it("gives a fix round its own usage", async () => {
    const repo = buildTargetRepo([ready]);
    const script = ({ index }: FakeInvocation): FakeAgentSpec =>
      index === 0 ? { writes: BAD, usage: IMPLEMENTER_USAGE } : { writes: FIXED, usage: { ...REVIEWER_USAGE, turns: 5 } };

    const r = await turbo(repo, script);

    expect(r.exitCode).toBe(0);
    const { iterations } = readRecord(repo);
    expect(iterations.map((i: { fix_round?: number }) => i.fix_round)).toEqual([undefined, 1, undefined]);
    expect(iterations[0].usage.turns).toBe(14);
    expect(iterations[1].usage.turns).toBe(5);
  });

  it("leaves the fields null with a reason when the agent reports no usage, and the task still hands off", async () => {
    const repo = buildTargetRepo([ready]);

    const r = await turbo(repo, { writes: GOOD });

    expect(r.exitCode).toBe(0);
    const record = readRecord(repo);
    expect(record.outcome).toBe("handed-off");
    expect(record.iterations[0].usage).toEqual({
      input_tokens: null,
      output_tokens: null,
      cache_read_tokens: null,
      cache_write_tokens: null,
      turns: null,
      total_cost_usd: null,
      unavailable_reason: expect.stringContaining("no result event with usage"),
    });
  });
});

const PHASE_ORDER = (phases: { phase: string; role?: string; after?: string }[]) => phases.map((p) => [p.phase, p.role ?? p.after].filter(Boolean).join(":"));

describe("phase timing in the task run record", () => {
  it("breaks the cycle time into phases that each have a start and a duration", async () => {
    const repo = buildTargetRepo([ready]);

    const r = await turbo(repo, { writes: GOOD });

    expect(r.exitCode).toBe(0);
    const { timing, started_at, finished_at } = readRecord(repo);
    expect(PHASE_ORDER(timing.phases)).toEqual(["worktree", "guardrail_baseline", "safety_hooks", "iteration:implementer", "gate:implementer", "iteration:reviewer", "handoff", "cleanup"]);
    for (const p of timing.phases) {
      expect(Number.isNaN(Date.parse(p.started_at))).toBe(false);
      expect(p.duration_ms).toBeGreaterThanOrEqual(0);
    }
    const summed = timing.phases.reduce((n: number, p: { duration_ms: number }) => n + p.duration_ms, 0);
    expect(Math.abs(timing.cycle_time_ms - summed)).toBeLessThanOrEqual(ONE_SECOND_MS);
    expect(Math.abs(timing.cycle_time_ms - (Date.parse(finished_at) - Date.parse(started_at)))).toBeLessThanOrEqual(ONE_SECOND_MS);
  });

  it("times every iteration and every gate run, fix rounds included", async () => {
    const repo = buildTargetRepo([ready]);
    const script = ({ index }: FakeInvocation): FakeAgentSpec => (index === 0 ? { writes: BAD } : { writes: FIXED });

    const r = await turbo(repo, script);

    expect(r.exitCode).toBe(0);
    const { timing } = readRecord(repo);
    expect(PHASE_ORDER(timing.phases)).toEqual([
      "worktree",
      "guardrail_baseline",
      "safety_hooks",
      "iteration:implementer",
      "gate:implementer",
      "iteration:implementer",
      "gate:fix",
      "iteration:reviewer",
      "handoff",
      "cleanup",
    ]);
    expect(timing.phases.find((p: { fix_round?: number }) => p.fix_round)).toMatchObject({ phase: "iteration", role: "implementer", fix_round: 1 });
  });

  it("still sums to the cycle time for a task that goes to ready-for-human", async () => {
    const repo = buildTargetRepo([ready]);

    const r = await turbo(repo, { writes: GOOD, signal: false });

    expect(r.exitCode).toBe(2);
    const { timing } = readRecord(repo);
    const summed = timing.phases.reduce((n: number, p: { duration_ms: number }) => n + p.duration_ms, 0);
    expect(Math.abs(timing.cycle_time_ms - summed)).toBeLessThanOrEqual(ONE_SECOND_MS);
    expect(PHASE_ORDER(timing.phases)).toEqual(["worktree", "guardrail_baseline", "safety_hooks", "iteration:implementer", "cleanup"]);
  });
});

describe("the Turbo run duration", () => {
  it("is recorded next to the task records", async () => {
    const repo = buildTargetRepo([ready]);

    await turbo(repo, { writes: GOOD });

    const run = JSON.parse(readFileSync(path.join(runFolder(repo), "turbo", "run.json"), "utf8"));
    expect(run).toMatchObject({ schema_version: 1, tasks: ["greet/01-add-greeting"] });
    expect(run.run_duration_ms).toBeGreaterThanOrEqual(readRecord(repo).timing.cycle_time_ms);
    expect(Math.abs(run.run_duration_ms - (Date.parse(run.finished_at) - Date.parse(run.started_at)))).toBeLessThanOrEqual(ONE_SECOND_MS);
  });
});

describe("the handoff commit message", () => {
  it("shows the cycle time and the total tokens", async () => {
    const repo = buildTargetRepo([ready]);

    await turbo(repo, { writes: GOOD, usage: IMPLEMENTER_USAGE }, { usage: REVIEWER_USAGE });

    const { summary } = readRecord(repo);
    expect(summary).toMatch(/^Cycle time: \d+(m \d+s|s|ms)/m);
    expect(summary).toContain("Tokens: 73,200 total (input 1,290, output 3,610, cache read 60,000, cache write 8,300)");
    expect(repo.git("log", "-1", "--format=%B", "turbo/greet/01-add-greeting")).toContain("Tokens: 73,200 total");
  });

  it("says the tokens are unavailable when an agent reported none", async () => {
    const repo = buildTargetRepo([ready]);

    await turbo(repo, { writes: GOOD, usage: IMPLEMENTER_USAGE });

    expect(readRecord(repo).summary).toContain("Tokens: unavailable (an iteration reported no usage)");
  });
});
