import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createGuardrailGate } from "../src/guardrail.js";
import { runTurbo } from "../src/turbo.js";
import { fakeAgent, fakeAgents, type FakeAgentSpec, type FakeInvocation } from "./kit/fake-agent.js";
import { fastWorktreeManager } from "./kit/fast-worktree.js";
import { buildTargetRepo, cloneTargetRepo, type TargetRepo } from "./kit/target-repo.js";

const ready = { feature: "greet", slug: "01-add-greeting", title: "Add a greeting", status: "ready-for-agent" };
const NOQA = "x = 1  # noqa\n";
const NOQA_RULE = "L2.ESC.BLANKET_SUPPRESSION";
const BAN_FOO = `schema_version: 1
project:
  name: sample-target
extends:
  - builtin:base
layer1_arch:
  banned_patterns:
    - id: REPO.BAN.FOO
      paths: ["**/*.py"]
      regex: 'FORBIDDEN_FOO'
      fix_hint: "Do not use FORBIDDEN_FOO."
`;

const debtTemplates = new Map<string, string>();

async function targetWithDebt(files: Record<string, string> = { "old.py": NOQA }): Promise<TargetRepo> {
  const key = JSON.stringify(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)));
  let templateRoot = debtTemplates.get(key);
  if (!templateRoot) {
    const tpl = buildTargetRepo();
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(tpl.root, rel)), { recursive: true });
      writeFileSync(path.join(tpl.root, rel), text);
    }
    tpl.git("add", "-A");
    tpl.git("commit", "-q", "-m", "existing debt");
    const baseCommit = tpl.git("rev-parse", "HEAD").trim();
    await createGuardrailGate({ repoRoot: tpl.root }).prepareBaseline(tpl.root, { baseCommit });
    templateRoot = tpl.root;
    debtTemplates.set(key, templateRoot);
  }
  return cloneTargetRepo(templateRoot, [ready]);
}

async function turbo(repo: TargetRepo, script: (call: FakeInvocation) => FakeAgentSpec) {
  return runTurbo({ targetRepo: repo.root, agents: fakeAgents(fakeAgent(script)), out: () => undefined, idleTimeoutSeconds: 60, worktreeManager: fastWorktreeManager });
}

const readRecord = (repo: TargetRepo) => {
  const runs = path.join(repo.root, ".turbo", "runs");
  const dir = path.join(runs, readdirSync(runs)[0]!);
  return JSON.parse(readFileSync(path.join(dir, readdirSync(dir).find((f) => f.endsWith(".json"))!), "utf8"));
};

describe("Seam 1: the gate is relative to the base commit's own findings", () => {
  it("hands off a task that adds nothing bad although its base already violates a rule, and shows the pre-existing count", async () => {
    const repo = await targetWithDebt();

    const r = await turbo(repo, () => ({ writes: { "greeting.txt": "hello\n" } }));

    expect(r.exitCode).toBe(0);
    expect(r.results[0]!.outcome).toBe("handed-off");
    const record = readRecord(repo);
    expect(record.fix_rounds).toBe(0);
    expect(record.guardrail_baseline).toHaveLength(1);
    expect(record.guardrail_baseline[0]).toMatchObject({ layer: "turbo", status: "fail", errors: 1 });
    expect(Date.parse(record.guardrail_baseline[0].ran_at)).not.toBeNaN();
    const run = record.guardrail_runs[0];
    expect(run.new_errors).toBe(0);
    expect(run.new_findings).toEqual([]);
    expect(record.summary).toContain("Guardrail layers passed: turbo (no new findings vs base; 1 pre-existing)");
    expect(repo.git("log", "-1", "--format=%B", "turbo/greet/01-add-greeting")).toContain("no new findings vs base; 1 pre-existing");
  });

  it("does not hand off a task that adds a new violation of the same rule, and the fix prompt lists only the new finding", async () => {
    const repo = await targetWithDebt();
    const recordTo = path.join(realpathSync.native(mkdtempSync(path.join(tmpdir(), "turbo-rec-"))), "calls.jsonl");

    const r = await turbo(repo, ({ index }) => ({ recordTo, ...(index === 0 ? { writes: { "new.py": NOQA } } : { writes: { "new.py": "x = 1\n" } }) }));

    expect(r.results[0]!.outcome).toBe("handed-off");
    const record = readRecord(repo);
    expect(record.fix_rounds).toBe(1);
    expect(record.guardrail_runs[0]).toMatchObject({ status: "fail", new_errors: 1 });
    expect(record.guardrail_runs[0].new_findings.map((f: { path: string }) => f.path)).toEqual(["new.py"]);
    expect(record.guardrail_runs[0].findings.map((f: { path: string }) => f.path)).toEqual(["new.py"]);
    expect(record.guardrail_runs[1].new_errors).toBe(0);
    const [, fix] = readFileSync(recordTo, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { prompt: string });
    const findings = fix!.prompt.split("----- GUARDRAIL FINDINGS -----")[1]!.split("----- END GUARDRAIL FINDINGS -----")[0]!;
    expect(findings).toContain("new.py");
    expect(findings).toContain(NOQA_RULE);
    expect(findings).not.toContain("old.py");
  });

  it("gives up on a task that keeps adding new violations, naming the new errors", async () => {
    const repo = await targetWithDebt();

    const r = await turbo(repo, ({ index }) => ({ writes: { [`new${index}.py`]: NOQA } }));

    expect(r.results[0]!.outcome).toBe("ready-for-human");
    expect(readRecord(repo).guardrail_runs.map((g: { new_errors: number }) => g.new_errors)).toEqual([1, 2, 3, 4]);
    expect(r.results[0]!.reason).toMatch(/still failing after 3 fix rounds: guardrail failed: turbo layer 4 new error\(s\)/);
  });

  it("counts findings as a multiset: a second identical finding in another place of the same file is new", async () => {
    const repo = await targetWithDebt({ "old.py": NOQA });

    const r = await turbo(repo, () => ({ writes: { "old.py": NOQA + NOQA } }));

    expect(r.results[0]!.outcome).toBe("ready-for-human");
    expect(readRecord(repo).guardrail_runs[0]).toMatchObject({ new_errors: 1 });
  });

  it("ignores line numbers: an old finding that only moved is not new", async () => {
    const repo = await targetWithDebt();

    const r = await turbo(repo, () => ({ writes: { "old.py": "y = 2\n\n\n" + NOQA } }));

    expect(r.results[0]!.outcome).toBe("handed-off");
    expect(readRecord(repo).guardrail_runs[0]).toMatchObject({ new_errors: 0 });
  });

  it("hands off a task that removes the old debt", async () => {
    const repo = await targetWithDebt();

    const r = await turbo(repo, () => ({ writes: { "old.py": "x = 1\n" } }));

    expect(r.results[0]!.outcome).toBe("handed-off");
    const run = readRecord(repo).guardrail_runs[0];
    expect(run).toMatchObject({ status: "pass", new_errors: 0 });
    expect(readRecord(repo).summary).toContain("Guardrail layers passed: turbo (no new findings vs base; 1 pre-existing)");
  });

  it("baselines each layer on its own: a pre-existing repo-layer error and a clean Turbo layer", async () => {
    const repo = await targetWithDebt({ "harness.yaml": BAN_FOO, "old.py": "FORBIDDEN_FOO = 1\n" });

    const r = await turbo(repo, () => ({ writes: { "greeting.txt": "hello\n" } }));

    expect(r.results[0]!.outcome).toBe("handed-off");
    const record = readRecord(repo);
    expect(record.guardrail_baseline.map((b: { layer: string; status: string; errors: number }) => [b.layer, b.status, b.errors])).toEqual([["turbo", "pass", 0], ["repo", "fail", 1]]);
    expect(record.summary).toContain("Guardrail layers passed: turbo, repo (no new findings vs base; 1 pre-existing)");
  });

  it("does not hand off a task that adds a new repo-layer violation next to an old one", async () => {
    const repo = await targetWithDebt({ "harness.yaml": BAN_FOO, "old.py": "FORBIDDEN_FOO = 1\n" });

    const r = await turbo(repo, () => ({ writes: { "new.py": "FORBIDDEN_FOO = 2\n" } }));

    expect(r.results[0]!.outcome).toBe("ready-for-human");
    expect(r.results[0]!.reason).toMatch(/repo layer 1 new error\(s\) \(REPO\.BAN\.FOO\)/);
  });
});
