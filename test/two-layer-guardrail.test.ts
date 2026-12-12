import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { guardrailsPassed, runGuardrails } from "../src/guardrail.js";
import { runTurbo } from "../src/turbo.js";
import { fakeAgent, type FakeAgentSpec } from "./kit/fake-agent.js";
import { buildTargetRepo, type TargetRepo } from "./kit/target-repo.js";

const HEADER = "schema_version: 1\nproject:\n  name: sample-target\nextends:\n  - builtin:base\n";
const BAN_FOO = `layer1_arch:
  banned_patterns:
    - id: REPO.BAN.FOO
      paths: ["**/*.py"]
      regex: 'FORBIDDEN_FOO'
      fix_hint: "Do not use FORBIDDEN_FOO."
`;
const waiver = (ruleId: string, glob = "bad.py") => `schema_version: 1
exceptions:
  - id: EXC-1
    rule_id: ${ruleId}
    path_glob: "${glob}"
    owner: "sanbo"
    reason: "declared for the test"
    ticket: "TURBO-1"
    created_on: "2026-12-01"
    expires_on: "2099-01-01"
`;
const NOQA = "x = 1  # noqa\n";
const NOQA_RULE = "L2.ESC.BLANKET_SUPPRESSION";

const temp = (prefix: string) => realpathSync.native(mkdtempSync(path.join(tmpdir(), prefix)));
const put = (root: string, rel: string, text: string) => {
  mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  writeFileSync(path.join(root, rel), text);
};

/** A "main checkout" holding a repo guardrail configuration and a separate "worktree" holding the agent's files. */
function twoDirs(config?: { yaml: string; exceptions?: string }, files: Record<string, string> = {}) {
  const repoRoot = temp("turbo-main-");
  const worktree = temp("turbo-wt-");
  if (config) {
    put(repoRoot, "harness.yaml", HEADER + config.yaml);
    if (config.exceptions) put(repoRoot, "harness/project/exceptions.yaml", config.exceptions);
  }
  for (const [rel, text] of Object.entries(files)) put(worktree, rel, text);
  return { repoRoot, worktree };
}

describe("Seam 2: two guardrail layers on one engine", () => {
  it("fails on a repo rule violation even though the Turbo layer passes", async () => {
    const { repoRoot, worktree } = twoDirs({ yaml: BAN_FOO }, { "a.py": "FORBIDDEN_FOO = 1\n" });

    const results = await runGuardrails(worktree, { repoRoot });

    expect(results.map((r) => [r.layer, r.status])).toEqual([["turbo", "pass"], ["repo", "fail"]]);
    expect(results[1]!.findings.map((f) => f.rule_id)).toContain("REPO.BAN.FOO");
    expect(guardrailsPassed(results)).toBe(false);
  });

  it("fails on a Turbo rule violation even though the repo layer passes", async () => {
    // the repo relaxes a check in its own layer; the Turbo layer still enforces it
    const { repoRoot, worktree } = twoDirs({ yaml: "layer2_static:\n  comments_slop:\n    require_ticket_for_todo: false\n" }, { "a.py": "# TODO: later\n" });

    const results = await runGuardrails(worktree, { repoRoot });

    expect(results.map((r) => [r.layer, r.status])).toEqual([["turbo", "fail"], ["repo", "pass"]]);
    expect(guardrailsPassed(results)).toBe(false);
  });

  it("passes when both layers pass", async () => {
    const { repoRoot, worktree } = twoDirs({ yaml: BAN_FOO }, { "a.py": "x = 1\n" });
    const results = await runGuardrails(worktree, { repoRoot });
    expect(results.map((r) => [r.layer, r.status])).toEqual([["turbo", "pass"], ["repo", "pass"]]);
    expect(guardrailsPassed(results)).toBe(true);
  });

  it("lets a declared repo exception suppress the matching Turbo-layer finding", async () => {
    const { repoRoot, worktree } = twoDirs({ yaml: "", exceptions: waiver(NOQA_RULE) }, { "bad.py": NOQA });

    const results = await runGuardrails(worktree, { repoRoot });

    expect(results[0]!.layer).toBe("turbo");
    expect(results[0]!.status).toBe("pass");
    expect(results[0]!.findings.map((f) => [f.rule_id, f.waived_by])).toEqual([[NOQA_RULE, "EXC-1"]]);
    expect(guardrailsPassed(results)).toBe(true);
  });

  it("does not let a file in the task's worktree waive anything", async () => {
    const { repoRoot, worktree } = twoDirs(undefined, { "bad.py": NOQA, "harness/project/exceptions.yaml": waiver(NOQA_RULE) });
    put(worktree, "harness.yaml", HEADER);

    const results = await runGuardrails(worktree, { repoRoot });

    expect(results.map((r) => [r.layer, r.status])).toEqual([["turbo", "fail"]]);
  });

  it.each([
    ["a wildcard rule_id exception", { yaml: "", exceptions: waiver('"*"') }, "wholesale"],
    ["enabled: false on a section Turbo enforces", { yaml: "layer2_static:\n  escape_hatches:\n    enabled: false\n" }, "layer2_static.escape_hatches"],
  ])("rejects repo configuration with %s, with a clear error", async (_name, config, message) => {
    const { repoRoot, worktree } = twoDirs(config, { "bad.py": NOQA });

    const results = await runGuardrails(worktree, { repoRoot });

    expect(results.map((r) => r.status)).toEqual(["error", "error"]);
    for (const r of results) expect(r.error).toContain(message);
    expect(guardrailsPassed(results)).toBe(false);
  });

  it("runs the Turbo layer only when the target has no guardrail configuration of its own", async () => {
    const { repoRoot, worktree } = twoDirs(undefined, { "a.py": "x = 1\n" });

    const results = await runGuardrails(worktree, { repoRoot });

    expect(results.map((r) => [r.layer, r.status])).toEqual([["turbo", "pass"]]);
    expect(guardrailsPassed(results)).toBe(true);
  });
});

const ready = { feature: "greet", slug: "01-add-greeting", title: "Add a greeting", status: "ready-for-agent" };

function targetWithConfig(config: { yaml: string; exceptions?: string }): TargetRepo {
  const repo = buildTargetRepo([ready]);
  put(repo.root, "harness.yaml", HEADER + config.yaml);
  if (config.exceptions) put(repo.root, "harness/project/exceptions.yaml", config.exceptions);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "add guardrail configuration");
  return repo;
}

async function turbo(repo: TargetRepo, spec: FakeAgentSpec) {
  return runTurbo({
    targetRepo: repo.root,
    agents: { implementer: { provider: fakeAgent(spec), name: "fake", model: "fake-model" } },
    out: () => undefined,
    idleTimeoutSeconds: 60,
  });
}

const readRecord = (repo: TargetRepo) => {
  const runs = path.join(repo.root, ".turbo", "runs");
  const dir = path.join(runs, readdirSync(runs)[0]!);
  return JSON.parse(readFileSync(path.join(dir, readdirSync(dir).find((f) => f.endsWith(".json"))!), "utf8"));
};

describe("Seam 1: both layers gate the handoff", () => {
  it("does not hand off a task whose diff violates only a repo rule, and records both layers separately", async () => {
    const repo = targetWithConfig({ yaml: BAN_FOO });

    const r = await turbo(repo, { writes: { "a.py": "FORBIDDEN_FOO = 1\n" } });

    expect(r.exitCode).toBe(2);
    expect(r.results[0]!.outcome).toBe("ready-for-human");
    expect(r.results[0]!.reason).toMatch(/guardrail failed.*repo layer.*REPO\.BAN\.FOO/);
    expect(repo.readTask("greet", "01-add-greeting")).toContain("**Status:** ready-for-human");
    const record = readRecord(repo);
    expect(record.guardrail_runs.map((g: { layer: string; status: string }) => [g.layer, g.status]).slice(0, 2)).toEqual([["turbo", "pass"], ["repo", "fail"]]);
    // The repo layer feeds the fix loop too: the same two-layer pair is recorded for the first gate and for each fix round.
    expect(record.fix_rounds).toBe(3);
    expect(record.guardrail_runs).toHaveLength(8);
    expect(record.guardrail_runs[1].findings.map((f: { rule_id: string }) => f.rule_id)).toContain("REPO.BAN.FOO");
  });

  it("hands off a task that passes both layers and records both results", async () => {
    const repo = targetWithConfig({ yaml: BAN_FOO });

    const r = await turbo(repo, { writes: { "a.py": "x = 1\n" } });

    expect(r.exitCode).toBe(0);
    expect(r.results[0]!.outcome).toBe("handed-off");
    expect(readRecord(repo).guardrail_runs.map((g: { layer: string; status: string }) => [g.layer, g.status])).toEqual([["turbo", "pass"], ["repo", "pass"]]);
  });

  it("hands off a task whose Turbo-layer finding the repo declared an exception for", async () => {
    const repo = targetWithConfig({ yaml: "", exceptions: waiver(NOQA_RULE) });

    const r = await turbo(repo, { writes: { "bad.py": NOQA } });

    expect(r.results[0]!.outcome).toBe("handed-off");
    expect(readRecord(repo).guardrail_runs[0].findings[0].waived_by).toBe("EXC-1");
  });

  it("does not hand off a task when the repo configuration tries to disable a Turbo layer", async () => {
    const repo = targetWithConfig({ yaml: "", exceptions: waiver('"*"') });

    const r = await turbo(repo, { writes: { "a.py": "x = 1\n" } });

    expect(r.results[0]!.outcome).toBe("ready-for-human");
    expect(r.results[0]!.reason).toContain("wholesale");
  });
});
