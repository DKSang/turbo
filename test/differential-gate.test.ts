import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { createGuardrailGate, defaultBaselineCacheDir, runSelfCheck, type Gate, type GatedRun } from "../src/guardrail.js";
import { buildGateFixture, expectSameNewFindings, newFindingKeys, type GateFixture } from "./kit/gate-fixture.js";

const NOQA_MESSAGE = "Blanket `# noqa` without a specific rule code is forbidden.";
const BROKEN_LINK_MESSAGE = "Broken relative Markdown link target 'target.md' (resolved path does not exist).";
const NOQA_RULE = "L2.ESC.BLANKET_SUPPRESSION";

const fullGate: Gate = async ({ repoRoot, base, head }) => {
  const gate = createGuardrailGate({ repoRoot });
  const { baselines } = await gate.prepareBaseline(base.worktree, { cache: false, separateLayers: true });
  return (await gate.evaluate(head.worktree, { baselines, diffAware: false, separateLayers: true })).results;
};

const cachedBaselineGate: Gate = async ({ repoRoot, base, head }) => {
  const gate = createGuardrailGate({ repoRoot });
  const { baselines } = await gate.prepareBaseline(base.worktree, { baseCommit: base.commit, cache: true });
  return (await gate.evaluate(head.worktree, { baselines, diffAware: false })).results;
};

const coldCachedBaselineGate: Gate = async (input) => {
  rmSync(defaultBaselineCacheDir(input.repoRoot), { recursive: true, force: true });
  return cachedBaselineGate(input);
};

const warmCachedBaselineGate: Gate = async (input) => {
  const cacheDir = defaultBaselineCacheDir(input.repoRoot);
  if (readdirSyncSafe(cacheDir).length === 0) await cachedBaselineGate(input);
  expect(readdirSyncSafe(cacheDir).length).toBeGreaterThanOrEqual(2);
  return cachedBaselineGate(input);
};

const readdirSyncSafe = (dir: string): string[] => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

const changedFilesGate: Gate = async ({ repoRoot, base, head }) => {
  const gate = createGuardrailGate({ repoRoot });
  const { baselines } = await gate.prepareBaseline(base.worktree, { cache: false, separateLayers: true });
  return (await gate.evaluate(head.worktree, { baselines, baseCommit: base.commit, diffAware: true, separateLayers: true })).results;
};

const baseRulesOnceGate: Gate = async ({ repoRoot, base, head }) => {
  const gate = createGuardrailGate({ repoRoot });
  const { baselines } = await gate.prepareBaseline(base.worktree, { cache: false });
  return (await gate.evaluate(head.worktree, { baselines, diffAware: false })).results;
};

const turboBuildLoopGate: Gate = async ({ repoRoot, base, head }) => {
  const gate = createGuardrailGate({ repoRoot });
  const { baselines } = await gate.prepareBaseline(base.worktree, { baseCommit: base.commit, cache: true });
  return (await gate.evaluate(head.worktree, { baselines, baseCommit: base.commit, diffAware: true })).results;
};

const selfCheckGate: Gate = async ({ repoRoot, base, head }) => {
  const gate = createGuardrailGate({ repoRoot });
  const { baselines } = await gate.prepareBaseline(base.worktree, { cache: false });
  const runDir = mkdtempSync(path.join(tmpdir(), "turbo-self-check-diff-"));
  try {
    const { specPath } = gate.stageSelfCheck(runDir, "diff/01-check", {
      worktreePath: head.worktree,
      baseCommit: base.commit,
      baselines,
    });
    return (await runSelfCheck(specPath, { out: () => {} })).results;
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
};

const gatesUnderTest: [string, Gate][] = [
  ["the full gate itself", fullGate],
  ["the cached-baseline gate (cold cache)", coldCachedBaselineGate],
  ["the cached-baseline gate (warm cache)", warmCachedBaselineGate],
  ["the changed-files gate", changedFilesGate],
  ["the base-rules-once gate", baseRulesOnceGate],
  ["the Turbo build-loop gate (cached baseline + single-pass + diff-aware)", turboBuildLoopGate],
  ["the read-only self-check command", selfCheckGate],
];

const dropOneFinding = (runs: GatedRun[]): GatedRun[] => {
  const victim = runs.find((r) => r.new_findings.length > 0)!;
  return runs.map((r) => (r === victim ? { ...r, new_findings: r.new_findings.slice(1), new_errors: r.new_findings.length - 1 } : r));
};

const inventOneFinding = (runs: GatedRun[]): GatedRun[] => {
  const [first, ...rest] = runs;
  const invented = { rule_id: "FAKE.RULE", severity: "error", path: "ghost.py", message: "invented", fix_hint: "" };
  return [{ ...first!, new_errors: first!.new_findings.length + 1, new_findings: [...first!.new_findings, invented] }, ...rest];
};

const findingPaths = async (worktree: string, repoRoot: string): Promise<string[]> =>
  (await createGuardrailGate({ repoRoot }).evaluate(worktree, { diffAware: false })).results.flatMap((r) => r.findings.map((f) => f.path ?? "")).sort();

describe("differential test: a candidate gate finds the same new findings as the full gate", () => {
  let fixture: GateFixture;
  let reference: GatedRun[];

  beforeAll(async () => {
    fixture = buildGateFixture();
    reference = await fullGate(fixture.input);
  });

  it("the full gate finds the new findings of an edited file, an added file, a renamed file and a broken link in an untouched file", () => {
    expect(newFindingKeys(reference)).toEqual([
      `repo|DOC-LINK-001|docs/guide.md|${BROKEN_LINK_MESSAGE}`,
      `repo|${NOQA_RULE}|edited.py|${NOQA_MESSAGE}`,
      `repo|${NOQA_RULE}|renamed-to.py|${NOQA_MESSAGE}`,
      "repo|REPO.BAN.FOO|added.py|Matched banned pattern REPO.BAN.FOO.",
      `turbo|DOC-LINK-001|docs/guide.md|${BROKEN_LINK_MESSAGE}`,
      `turbo|${NOQA_RULE}|edited.py|${NOQA_MESSAGE}`,
      `turbo|${NOQA_RULE}|renamed-to.py|${NOQA_MESSAGE}`,
    ]);
  });

  it("the fixture's deleted, renamed-from and moved files hold pre-existing findings, none of them new", async () => {
    const [atBase, atHead] = await Promise.all([findingPaths(fixture.input.base.worktree, fixture.input.repoRoot), findingPaths(fixture.input.head.worktree, fixture.input.repoRoot)]);

    expect(atBase).toEqual(expect.arrayContaining(["deleted.py", "renamed-from.py", "moved.py"]));
    expect(atHead).toContain("moved.py");
    expect(atHead).not.toContain("deleted.py");
    expect(atHead).not.toContain("renamed-from.py");
    expect(newFindingKeys(reference).join("\n")).not.toMatch(/deleted\.py|renamed-from\.py|moved\.py/);
  });

  it.each(gatesUnderTest)("%s yields the same multiset of new findings", async (_name, gate) => {
    expectSameNewFindings(await gate(fixture.input), reference);
  });

  it("fails a gate that drops one finding", () => {
    expect(() => expectSameNewFindings(dropOneFinding(reference), reference)).toThrow();
  });

  it("fails a gate that invents one finding", () => {
    expect(() => expectSameNewFindings(inventOneFinding(reference), reference)).toThrow();
  });
});
