import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createGuardrailGate, defaultBaselineCacheDir } from "../src/guardrail.js";
import { buildTargetRepo, cloneTargetRepo, type TargetRepo } from "./kit/target-repo.js";
import { A, B, plan, runFolder, taskOf, turbo } from "./kit/turbo-run.js";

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
const waiver = (ruleId: string, glob = "old.py") => `schema_version: 1
exceptions:
  - id: EXC-1
    rule_id: ${ruleId}
    path_glob: "${glob}"
    owner: "sanbo"
    reason: "declared for cache test"
    ticket: "TURBO-6"
    created_on: "2026-12-01"
    expires_on: "2099-01-01"
`;
const BROKEN_PYTHON = "definitely-not-a-python-executable-turbo-test";

const put = (root: string, rel: string, text: string) => {
  mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  writeFileSync(path.join(root, rel), text);
};

function commitFiles(repo: TargetRepo, files: Record<string, string>, message: string): string {
  for (const [rel, text] of Object.entries(files)) put(repo.root, rel, text);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", message);
  return repo.git("rev-parse", "HEAD").trim();
}

const DEFAULT_LAYER_FILES: Record<string, string> = { "harness.yaml": BAN_FOO, "old.py": NOQA + "FORBIDDEN_FOO = 1\n" };
let defaultLayersTemplate: { root: string; baseCommit: string } | undefined;
let populatedLayersTemplate: { root: string; baseCommit: string } | undefined;

function repoWithLayers(files?: Record<string, string>) {
  if (!files) {
    if (!defaultLayersTemplate) {
      const tpl = buildTargetRepo();
      const baseCommit = commitFiles(tpl, DEFAULT_LAYER_FILES, "base with findings");
      defaultLayersTemplate = { root: tpl.root, baseCommit };
    }
    return { repo: cloneTargetRepo(defaultLayersTemplate.root), baseCommit: defaultLayersTemplate.baseCommit };
  }
  const repo = buildTargetRepo();
  const baseCommit = commitFiles(repo, files, "base with findings");
  return { repo, baseCommit };
}

async function repoWithPopulatedCache() {
  if (!populatedLayersTemplate) {
    const { repo, baseCommit } = repoWithLayers();
    await createGuardrailGate({ repoRoot: repo.root }).prepareBaseline(repo.root, { baseCommit });
    populatedLayersTemplate = { root: repo.root, baseCommit };
  }
  return { repo: cloneTargetRepo(populatedLayersTemplate.root), baseCommit: populatedLayersTemplate.baseCommit };
}

describe("baseline cache hit and invalidation keys", () => {
  it("populates both layers in one deduplicated cold pass and serves warm hits without re-scanning", async () => {
    const { repo, baseCommit } = repoWithLayers();
    const gate = createGuardrailGate({ repoRoot: repo.root });
    const expected = await gate.prepareBaseline(repo.root, { cache: false, separateLayers: true });

    const cold = await gate.prepareBaseline(repo.root, { baseCommit });
    expect(cold.cached).toBe(false);
    expect(cold.baselines).toHaveLength(2);
    expect(cold.baselines[0]!.ran_at).toBe(cold.baselines[1]!.ran_at);
    expect(cold.baselines.map((b) => b.result)).toEqual(expected.baselines.map((b) => b.result));

    const cacheDir = defaultBaselineCacheDir(repo.root);
    const files = readdirSync(cacheDir);
    expect(files.filter((f) => f.endsWith(".json"))).toHaveLength(2);
    expect(files.filter((f) => f.endsWith(".tmp"))).toEqual([]);

    put(repo.root, "old.py", "x = 1\n");
    const warm = await gate.prepareBaseline(repo.root, { baseCommit });
    expect(warm.cached).toBe(true);
    expect(warm.baselines.map((b) => b.result)).toEqual(expected.baselines.map((b) => b.result));
    expect(warm.baselines.map((b) => b.ran_at)).toEqual(cold.baselines.map((b) => b.ran_at));
  });

  it("misses when the base commit or engine version changes", async () => {
    const { repo, baseCommit } = repoWithLayers();
    const gateV1 = createGuardrailGate({ repoRoot: repo.root, engineVersion: "engine-v1" });
    const cold = await gateV1.prepareBaseline(repo.root, { baseCommit });
    expect(cold.cached).toBe(false);

    const warmSame = await gateV1.prepareBaseline(repo.root, { baseCommit });
    expect(warmSame.cached).toBe(true);

    const gateV2 = createGuardrailGate({ repoRoot: repo.root, engineVersion: "engine-v2" });
    const missEngine = await gateV2.prepareBaseline(repo.root, { baseCommit });
    expect(missEngine.cached).toBe(false);

    const nextCommit = commitFiles(repo, { "extra.py": NOQA }, "second commit");
    const missCommit = await gateV1.prepareBaseline(repo.root, { baseCommit: nextCommit });
    expect(missCommit.cached).toBe(false);
    expect(missCommit.baselines.find((b) => b.result.layer === "turbo")!.result.findings.filter((f) => f.rule_id === NOQA_RULE)).toHaveLength(2);
  });

  it("misses when repo config, extended profile, exceptions, or UTC date with active exceptions change", async () => {
    const { repo, baseCommit } = repoWithLayers({
      "profiles/custom.yaml": "schema_version: 1\nlayer1_arch:\n  banned_patterns: []\n",
      "harness.yaml": `schema_version: 1
project:
  name: sample-target
extends:
  - builtin:base
  - profiles/custom.yaml
layer1_arch:
  banned_patterns:
    - id: REPO.BAN.FOO
      paths: ["**/*.py"]
      regex: 'FORBIDDEN_FOO'
      fix_hint: "Do not use FORBIDDEN_FOO."
`,
      "old.py": NOQA + "FORBIDDEN_FOO = 1\n",
    });

    const day1 = createGuardrailGate({ repoRoot: repo.root, today: "2026-12-15" });
    const day2 = createGuardrailGate({ repoRoot: repo.root, today: "2026-12-16" });

    expect((await day1.prepareBaseline(repo.root, { baseCommit })).cached).toBe(false);
    expect((await day2.prepareBaseline(repo.root, { baseCommit })).cached).toBe(true);

    put(
      repo.root,
      "profiles/custom.yaml",
      "schema_version: 1\nlayer1_arch:\n  banned_patterns:\n    - id: REPO.BAN.EXT\n      paths: ['**/*.py']\n      regex: 'EXT'\n      fix_hint: 'No EXT.'\n",
    );
    expect((await day1.prepareBaseline(repo.root, { baseCommit })).cached).toBe(false);

    put(repo.root, "harness/project/exceptions.yaml", waiver(NOQA_RULE));
    const withExcDay1 = await day1.prepareBaseline(repo.root, { baseCommit });
    expect(withExcDay1.cached).toBe(false);
    expect(withExcDay1.baselines.find((b) => b.result.layer === "turbo")!.result.status).toBe("pass");

    expect((await day1.prepareBaseline(repo.root, { baseCommit })).cached).toBe(true);
    expect((await day2.prepareBaseline(repo.root, { baseCommit })).cached).toBe(false);

    put(repo.root, "harness.yaml", BAN_FOO + "    - id: REPO.BAN.BAR\n      paths: ['**/*.py']\n      regex: 'FORBIDDEN_BAR'\n      fix_hint: 'No BAR.'\n");
    expect((await day1.prepareBaseline(repo.root, { baseCommit })).cached).toBe(false);
  });
});

describe("corrupt, truncated, unreadable, or schema-invalid cache entries", () => {
  it.each([
    ["truncated JSON", '{"schema_version": 1, "layer": "tur'],
    ["garbage text", "not json at all!!!"],
    ["wrong schema version", JSON.stringify({ schema_version: 2, layer: "turbo" })],
    [
      "mismatched key metadata",
      JSON.stringify({
        schema_version: 1,
        layer: "turbo",
        base_commit: "0000000000000000000000000000000000000000",
        engine_version: "wrong",
        policy_hash: "wrong",
        ran_at: new Date().toISOString(),
        result: { layer: "turbo", status: "pass", exit_code: 0, findings: [] },
      }),
    ],
    [
      "schema-invalid findings array",
      JSON.stringify({
        schema_version: 1,
        layer: "turbo",
        base_commit: "PLACEHOLDER_COMMIT",
        engine_version: "PLACEHOLDER_ENGINE",
        policy_hash: "PLACEHOLDER_POLICY",
        ran_at: new Date().toISOString(),
        result: { layer: "turbo", status: "fail", exit_code: 1, findings: [{ rule_id: "" }] },
      }),
    ],
    [
      "cached engine error status",
      JSON.stringify({
        schema_version: 1,
        layer: "turbo",
        base_commit: "PLACEHOLDER_COMMIT",
        engine_version: "PLACEHOLDER_ENGINE",
        policy_hash: "PLACEHOLDER_POLICY",
        ran_at: new Date().toISOString(),
        result: { layer: "turbo", status: "error", exit_code: 2, findings: [], error: "boom" },
      }),
    ],
  ])("treats %s as a cache miss and atomically rewrites a valid entry", async (_label, payloadTemplate) => {
    const { repo, baseCommit } = await repoWithPopulatedCache();
    const gate = createGuardrailGate({ repoRoot: repo.root });

    const cacheDir = defaultBaselineCacheDir(repo.root);
    const turboFile = readdirSync(cacheDir).find((f) => f.startsWith("turbo-") && f.endsWith(".json"))!;
    const targetFile = path.join(cacheDir, turboFile);
    const original = JSON.parse(readFileSync(targetFile, "utf8")) as {
      base_commit: string;
      engine_version: string;
      policy_hash: string;
    };
    const payload = payloadTemplate
      .replaceAll("PLACEHOLDER_COMMIT", original.base_commit)
      .replaceAll("PLACEHOLDER_ENGINE", original.engine_version)
      .replaceAll("PLACEHOLDER_POLICY", original.policy_hash);
    writeFileSync(targetFile, payload, "utf8");

    const recomputed = await gate.prepareBaseline(repo.root, { baseCommit });
    expect(recomputed.cached).toBe(false);
    expect(recomputed.baselines.find((b) => b.result.layer === "turbo")!.result.status).toBe("fail");
    expect(readdirSync(cacheDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);

    const warm = await gate.prepareBaseline(repo.root, { baseCommit });
    expect(warm.cached).toBe(true);
    expect(warm.baselines.find((b) => b.result.layer === "turbo")!.result).toEqual(recomputed.baselines.find((b) => b.result.layer === "turbo")!.result);
  });

  it("treats an unreadable cache path (directory at entry path) as a miss without crashing", async () => {
    const { repo, baseCommit } = await repoWithPopulatedCache();
    const gate = createGuardrailGate({ repoRoot: repo.root });

    const cacheDir = defaultBaselineCacheDir(repo.root);
    const turboFile = readdirSync(cacheDir).find((f) => f.startsWith("turbo-") && f.endsWith(".json"))!;
    const targetFile = path.join(cacheDir, turboFile);
    rmSync(targetFile, { force: true });
    mkdirSync(targetFile, { recursive: true });

    const recomputed = await gate.prepareBaseline(repo.root, { baseCommit });
    expect(recomputed.cached).toBe(false);
    expect(recomputed.baselines.find((b) => b.result.layer === "turbo")!.result.status).toBe("fail");
    rmSync(targetFile, { recursive: true, force: true });
  });

  it("never caches engine errors or rejected repo configs", async () => {
    const { repo, baseCommit } = repoWithLayers();
    const cacheDir = defaultBaselineCacheDir(repo.root);
    const brokenGate = createGuardrailGate({ repoRoot: repo.root, python: BROKEN_PYTHON });

    const errored = await brokenGate.prepareBaseline(repo.root, { baseCommit });
    expect(errored.cached).toBe(false);
    expect(errored.baselines.every((b) => b.result.status === "error")).toBe(true);
    expect(readdirSyncSafe(cacheDir)).toEqual([]);

    put(repo.root, "harness/project/exceptions.yaml", waiver('"*"'));
    const rejectedGate = createGuardrailGate({ repoRoot: repo.root });
    const rejected = await rejectedGate.prepareBaseline(repo.root, { baseCommit });
    expect(rejected.cached).toBe(false);
    expect(rejected.baselines.every((b) => b.result.status === "error")).toBe(true);
    expect(rejected.baselines[0]!.result.error).toContain("wholesale");
    expect(readdirSyncSafe(cacheDir)).toEqual([]);
  });
});

function readdirSyncSafe(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

describe("two-task Turbo run shares the cached baseline", () => {
  it("populates the baseline cache on task 1 and reuses it on task 2 with faster baseline phase timing", async () => {
    const repo = buildTargetRepo([A, B]);
    commitFiles(repo, { "harness.yaml": BAN_FOO, "old.py": NOQA + "FORBIDDEN_FOO = 1\n" }, "base debt");

    const r = await turbo(repo, {
      orchestrator: { say: plan(["demo/01-alpha"], ["demo/02-beta"]) },
      implementer: (call) => ({ writes: { [`${taskOf(call).toLowerCase()}.txt`]: "ok\n" } }),
      realGuardrail: true,
    });

    expect(r.exitCode).toBe(0);
    expect(r.results.map((x) => x.outcome)).toEqual(["handed-off", "handed-off"]);
    const readRec = (id: string) => JSON.parse(readFileSync(path.join(runFolder(repo), `${id.replace("/", "__")}.json`), "utf8"));
    const rec1 = readRec("demo/01-alpha");
    const rec2 = readRec("demo/02-beta");
    expect(rec1.guardrail_baseline.map((b: { layer: string; errors: number }) => [b.layer, b.errors])).toEqual([["turbo", 1], ["repo", 2]]);
    expect(rec2.guardrail_baseline).toEqual(rec1.guardrail_baseline);
    const t1 = rec1.timing.phases.find((p: { phase: string }) => p.phase === "guardrail_baseline").duration_ms;
    const t2 = rec2.timing.phases.find((p: { phase: string }) => p.phase === "guardrail_baseline").duration_ms;
    expect(t2).toBeLessThan(t1);
    expect(repo.git("status", "--porcelain")).toBe("");
  });
});
