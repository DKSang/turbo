import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  baselineCacheFile,
  computePolicyHash,
  defaultBaselineCacheDir,
  readCachedBaseline,
  readEngineVersion,
  writeCachedBaseline,
  type BaselineCacheKey,
} from "../src/baseline-cache.js";
import { repoGuardrailConfig, runBaseline, runCachedBaseline, turboRoot } from "../src/guardrail.js";
import { buildTargetRepo, type TargetRepo } from "./kit/target-repo.js";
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

const tempDir = (prefix: string) => realpathSync.native(mkdtempSync(path.join(tmpdir(), prefix)));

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

function repoWithLayers(files: Record<string, string> = { "harness.yaml": BAN_FOO, "old.py": NOQA + "FORBIDDEN_FOO = 1\n" }) {
  const repo = buildTargetRepo();
  const baseCommit = commitFiles(repo, files, "base with findings");
  return { repo, baseCommit };
}

function keyForLayer(repoRoot: string, baseCommit: string, layer: "turbo" | "repo", overrides: Partial<BaselineCacheKey> = {}): BaselineCacheKey {
  const root = turboRoot();
  const repoConfig = repoGuardrailConfig(repoRoot);
  return {
    layer,
    baseCommit,
    engineVersion: overrides.engineVersion ?? readEngineVersion(root)!,
    policyHash: overrides.policyHash ?? computePolicyHash({ turboRoot: root, repoRoot, repoConfig }),
  };
}

describe("baseline cache hit and invalidation keys", () => {
  it("stores each layer on disk and serves warm hits without invoking the engine", async () => {
    const { repo, baseCommit } = repoWithLayers();
    const expected = await runBaseline(repo.root, { repoRoot: repo.root });

    const cold = await runCachedBaseline(repo.root, { repoRoot: repo.root, baseCommit });
    const cacheDir = defaultBaselineCacheDir(repo.root);
    const files = readdirSync(cacheDir);
    expect(files.filter((f) => f.endsWith(".json"))).toHaveLength(2);
    expect(files.filter((f) => f.endsWith(".tmp"))).toEqual([]);

    const warm = await runCachedBaseline(repo.root, { repoRoot: repo.root, baseCommit, python: BROKEN_PYTHON });
    expect(warm.map((b) => b.result)).toEqual(expected.map((b) => b.result));
    expect(cold.map((b) => b.result)).toEqual(expected.map((b) => b.result));
    expect(warm.map((b) => b.ran_at)).toEqual(cold.map((b) => b.ran_at));
  });

  it("misses when the base commit changes", async () => {
    const { repo, baseCommit } = repoWithLayers();
    await runCachedBaseline(repo.root, { repoRoot: repo.root, baseCommit });

    const nextCommit = commitFiles(repo, { "extra.py": NOQA }, "second commit");
    const missWithBroken = await runCachedBaseline(repo.root, { repoRoot: repo.root, baseCommit: nextCommit, python: BROKEN_PYTHON });
    expect(missWithBroken.every((b) => b.result.status === "error")).toBe(true);

    const fresh = await runCachedBaseline(repo.root, { repoRoot: repo.root, baseCommit: nextCommit });
    expect(fresh.find((b) => b.result.layer === "turbo")!.result.findings.filter((f) => f.rule_id === NOQA_RULE)).toHaveLength(2);
  });

  it("misses when the engine version changes and hashes harness/VERSION", async () => {
    const fakeEngine = tempDir("turbo-engine-");
    put(fakeEngine, "harness/VERSION", "version: 0.1.0\n# MANIFEST.sha256\naaa  harness/cli.py\n");
    const v1 = readEngineVersion(fakeEngine);
    put(fakeEngine, "harness/VERSION", "version: 0.1.1\n# MANIFEST.sha256\naaa  harness/cli.py\n");
    const v2 = readEngineVersion(fakeEngine);
    put(fakeEngine, "harness/VERSION", "version: 0.1.1\n# MANIFEST.sha256\nbbb  harness/cli.py\n");
    const v3 = readEngineVersion(fakeEngine);
    expect(v1).toBeTruthy();
    expect(v2).not.toBe(v1);
    expect(v3).not.toBe(v2);

    const { repo, baseCommit } = repoWithLayers();
    await runCachedBaseline(repo.root, { repoRoot: repo.root, baseCommit, engineVersion: v1 });
    const hitSameVersion = await runCachedBaseline(repo.root, { repoRoot: repo.root, baseCommit, engineVersion: v1, python: BROKEN_PYTHON });
    expect(hitSameVersion.every((b) => b.result.status !== "error")).toBe(true);

    const missNewVersion = await runCachedBaseline(repo.root, { repoRoot: repo.root, baseCommit, engineVersion: v2, python: BROKEN_PYTHON });
    expect(missNewVersion.every((b) => b.result.status === "error")).toBe(true);
  });

  it("misses when Turbo layer config, target repo config, extended profile, or exceptions change", async () => {
    const { repo, baseCommit } = repoWithLayers();
    await runCachedBaseline(repo.root, { repoRoot: repo.root, baseCommit });

    put(repo.root, "harness/project/exceptions.yaml", waiver(NOQA_RULE));
    const missOnExceptions = await runCachedBaseline(repo.root, { repoRoot: repo.root, baseCommit, python: BROKEN_PYTHON });
    expect(missOnExceptions.every((b) => b.result.status === "error")).toBe(true);
    const updatedWithException = await runCachedBaseline(repo.root, { repoRoot: repo.root, baseCommit });
    expect(updatedWithException.find((b) => b.result.layer === "turbo")!.result.status).toBe("pass");

    put(repo.root, "harness.yaml", BAN_FOO + "    - id: REPO.BAN.BAR\n      paths: ['**/*.py']\n      regex: 'FORBIDDEN_BAR'\n      fix_hint: 'No BAR.'\n");
    const missOnRepoConfig = await runCachedBaseline(repo.root, { repoRoot: repo.root, baseCommit, python: BROKEN_PYTHON });
    expect(missOnRepoConfig.every((b) => b.result.status === "error")).toBe(true);

    const fakeTurbo = tempDir("turbo-policy-");
    put(fakeTurbo, "guardrail/turbo-layer.yaml", "schema_version: 1\nproject:\n  name: turbo\nextends:\n  - builtin:base\n");
    put(fakeTurbo, "harness/profiles/base.yaml", "schema_version: 1\nproject:\n  name: base\n");
    const h1 = computePolicyHash({ turboRoot: fakeTurbo });
    put(fakeTurbo, "guardrail/turbo-layer.yaml", "schema_version: 1\nproject:\n  name: turbo\nextends:\n  - builtin:base\nlayer2_static:\n  comments_slop:\n    forbid_comments: true\n");
    const h2 = computePolicyHash({ turboRoot: fakeTurbo });
    put(fakeTurbo, "harness/profiles/base.yaml", "schema_version: 1\nproject:\n  name: base-v2\n");
    const h3 = computePolicyHash({ turboRoot: fakeTurbo });
    expect(h2).not.toBe(h1);
    expect(h3).not.toBe(h2);

    const customRepo = tempDir("turbo-custom-exc-");
    put(customRepo, "harness.yaml", "schema_version: 1\nproject:\n  name: r\nlayer4_prose:\n  exceptions_file: custom/exc.yaml\n");
    put(customRepo, "custom/exc.yaml", waiver(NOQA_RULE));
    const hc1 = computePolicyHash({ turboRoot: fakeTurbo, repoRoot: customRepo, repoConfig: path.join(customRepo, "harness.yaml"), today: "2026-12-15" });
    put(customRepo, "custom/exc.yaml", waiver("OTHER.RULE"));
    const hc2 = computePolicyHash({ turboRoot: fakeTurbo, repoRoot: customRepo, repoConfig: path.join(customRepo, "harness.yaml"), today: "2026-12-15" });
    const hcNextDay = computePolicyHash({ turboRoot: fakeTurbo, repoRoot: customRepo, repoConfig: path.join(customRepo, "harness.yaml"), today: "2026-12-16" });
    expect(hc2).not.toBe(hc1);
    expect(hcNextDay).not.toBe(hc2);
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
    const { repo, baseCommit } = repoWithLayers();
    const cacheDir = defaultBaselineCacheDir(repo.root);
    const key = keyForLayer(repo.root, baseCommit, "turbo");
    const targetFile = baselineCacheFile(cacheDir, key);
    mkdirSync(cacheDir, { recursive: true });
    const payload = payloadTemplate
      .replaceAll("PLACEHOLDER_COMMIT", key.baseCommit)
      .replaceAll("PLACEHOLDER_ENGINE", key.engineVersion)
      .replaceAll("PLACEHOLDER_POLICY", key.policyHash);
    writeFileSync(targetFile, payload, "utf8");

    expect(readCachedBaseline(cacheDir, key)).toBeUndefined();

    const recomputed = await runCachedBaseline(repo.root, { repoRoot: repo.root, baseCommit });
    expect(recomputed.find((b) => b.result.layer === "turbo")!.result.status).toBe("fail");
    expect(readCachedBaseline(cacheDir, key)?.result).toEqual(recomputed.find((b) => b.result.layer === "turbo")!.result);
    expect(readdirSync(cacheDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);

    const warm = await runCachedBaseline(repo.root, { repoRoot: repo.root, baseCommit, python: BROKEN_PYTHON });
    expect(warm.find((b) => b.result.layer === "turbo")!.result).toEqual(recomputed.find((b) => b.result.layer === "turbo")!.result);
  });

  it("treats an unreadable cache path (directory at entry path) as a miss without crashing", async () => {
    const { repo, baseCommit } = repoWithLayers();
    const cacheDir = defaultBaselineCacheDir(repo.root);
    const key = keyForLayer(repo.root, baseCommit, "turbo");
    mkdirSync(baselineCacheFile(cacheDir, key), { recursive: true });

    const baselines = await runCachedBaseline(repo.root, { repoRoot: repo.root, baseCommit });
    expect(baselines.find((b) => b.result.layer === "turbo")!.result.status).toBe("fail");
    rmSync(baselineCacheFile(cacheDir, key), { recursive: true, force: true });
  });

  it("never caches engine errors", async () => {
    const { repo, baseCommit } = repoWithLayers();
    const cacheDir = defaultBaselineCacheDir(repo.root);
    const key = keyForLayer(repo.root, baseCommit, "turbo");

    const errored = await runCachedBaseline(repo.root, { repoRoot: repo.root, baseCommit, python: BROKEN_PYTHON });
    expect(errored.every((b) => b.result.status === "error")).toBe(true);
    expect(readCachedBaseline(cacheDir, key)).toBeUndefined();

    writeCachedBaseline(cacheDir, key, {
      ran_at: new Date().toISOString(),
      result: { layer: "turbo", status: "error", exit_code: 2, findings: [], error: "failed" },
    });
    expect(readCachedBaseline(cacheDir, key)).toBeUndefined();
  });
});

describe("two-task Turbo run shares the cached baseline", () => {
  it("populates the baseline cache on task 1 and reuses it on task 2 with faster baseline phase timing", async () => {
    const repo = buildTargetRepo([A, B]);
    commitFiles(repo, { "harness.yaml": BAN_FOO, "old.py": NOQA + "FORBIDDEN_FOO = 1\n" }, "base debt");

    const r = await turbo(repo, {
      orchestrator: { say: plan(["demo/01-alpha"], ["demo/02-beta"]) },
      implementer: (call) => ({ writes: { [`${taskOf(call).toLowerCase()}.txt`]: "ok\n" } }),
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
