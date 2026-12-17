import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { benchmarkGate, formatTable, gateVariants, toJsonLines, type GateVariant, type TimedLayer } from "../src/gate-bench.js";
import { runGateBenchCli } from "../src/gate-bench-cli.js";
import type { GuardrailResult } from "../src/guardrail.js";
import { buildTargetRepo, cloneTargetRepo, type TargetRepo } from "./kit/target-repo.js";

const NOQA = "x = 1  # noqa\n";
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

function commitFiles(repo: TargetRepo, files: Record<string, string>, message: string): string {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(repo.root, rel)), { recursive: true });
    writeFileSync(path.join(repo.root, rel), text);
  }
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", message);
  return repo.git("rev-parse", "HEAD").trim();
}

let baseHeadTemplate: { root: string; base: string; head: string } | undefined;

function repoWithBaseAndHead() {
  if (!baseHeadTemplate) {
    const tpl = buildTargetRepo();
    const base = commitFiles(tpl, { "harness.yaml": BAN_FOO, "old.py": NOQA + "FORBIDDEN_FOO = 1\n" }, "base with debt");
    const head = commitFiles(tpl, { "new.py": NOQA + "FORBIDDEN_FOO = 2\n" }, "head adds a comment and a banned pattern");
    baseHeadTemplate = { root: tpl.root, base, head };
  }
  return { repo: cloneTargetRepo(baseHeadTemplate.root), base: baseHeadTemplate.base, head: baseHeadTemplate.head };
}

const passing = (layer: GuardrailResult["layer"]): GuardrailResult => ({ layer, status: "pass", exit_code: 0, findings: [] });

function scriptedVariant(layerMs: number[]): GateVariant {
  let call = 0;
  const layers = (): TimedLayer[] => {
    const ms = layerMs[call++ % layerMs.length]!;
    return [{ layer: "turbo", ms, result: passing("turbo") }];
  };
  return { name: "scripted", baseline: async () => layers(), gate: async () => layers() };
}

describe("Seam: replaying the gate on a fixed pair of commits", () => {
  it("measures the baseline and the gate of both layers and counts the new findings", async () => {
    const { repo, base, head } = repoWithBaseAndHead();

    const result = await benchmarkGate({ repo: repo.root, base, head, runs: 2 });

    const key = (m: { phase: string; layer: string }) => `${m.phase}.${m.layer}`;
    expect(result.measurements.map(key)).toEqual(["baseline.turbo", "baseline.repo", "baseline.wall", "gate.turbo", "gate.repo", "gate.wall"]);
    for (const m of result.measurements) {
      expect(m.runs_ms).toHaveLength(2);
      expect(m.min_ms).toBeLessThanOrEqual(m.median_ms);
      expect(m.median_ms).toBeLessThanOrEqual(m.max_ms);
      expect(m).toMatchObject({ variant: "full", base, head });
    }
    const newFindings = Object.fromEntries(result.measurements.filter((m) => m.phase === "gate").map((m) => [m.layer, m.new_findings]));
    expect(newFindings).toEqual({ turbo: 1, repo: 2, wall: 3 });
    expect(result.measurements.filter((m) => m.phase === "baseline").every((m) => m.new_findings === undefined)).toBe(true);
  });

  it("leaves no worktree behind and parks the clone on the base commit", async () => {
    const { repo, base, head } = repoWithBaseAndHead();

    await benchmarkGate({ repo: repo.root, base, head, runs: 1 });

    expect(repo.git("rev-parse", "HEAD").trim()).toBe(base);
    expect(repo.git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  });

  it("refuses a working tree with uncommitted changes and does not move HEAD", async () => {
    const { repo, base, head } = repoWithBaseAndHead();
    const before = repo.git("rev-parse", "HEAD").trim();
    writeFileSync(path.join(repo.root, "old.py"), "edited\n");

    await expect(benchmarkGate({ repo: repo.root, base, head, runs: 1 })).rejects.toThrow(/uncommitted changes/);

    expect(repo.git("rev-parse", "HEAD").trim()).toBe(before);
    expect(repo.git("status", "--porcelain")).toContain("old.py");
  });

  it("rejects a commit it cannot find", async () => {
    const { repo, base } = repoWithBaseAndHead();

    await expect(benchmarkGate({ repo: repo.root, base, head: "no-such-ref", runs: 1 })).rejects.toThrow(/no-such-ref/);
  });

  it("takes the gate as a swappable variant: median and spread come from the variant's own layer times", async () => {
    const { repo, base, head } = repoWithBaseAndHead();

    const result = await benchmarkGate({ repo: repo.root, base, head, runs: 3, variant: scriptedVariant([30, 10, 20]) });

    const gateTurbo = result.measurements.find((m) => m.phase === "gate" && m.layer === "turbo")!;
    expect(gateTurbo).toMatchObject({ variant: "scripted", runs_ms: [30, 10, 20], median_ms: 20, min_ms: 10, max_ms: 30, new_findings: 0 });
  });

  it("registers the full, cached-baseline, changed-files, base-rules-once and turbo gates under their names so the CLI can select them", () => {
    expect(Object.keys(gateVariants)).toEqual(["full", "cached-baseline", "changed-files", "base-rules-once", "turbo"]);
    expect(gateVariants.full!.name).toBe("full");
    expect(gateVariants["cached-baseline"]!.name).toBe("cached-baseline");
    expect(gateVariants["changed-files"]!.name).toBe("changed-files");
    expect(gateVariants["base-rules-once"]!.name).toBe("base-rules-once");
    expect(gateVariants.turbo!.name).toBe("turbo");
  });

  it("replays the turbo variant (real Build loop gate) with the same new findings and leaves the repo clean", async () => {
    const { repo, base, head } = repoWithBaseAndHead();

    const result = await benchmarkGate({ repo: repo.root, base, head, runs: 1, variant: gateVariants.turbo! });

    const newFindings = Object.fromEntries(result.measurements.filter((m) => m.phase === "gate").map((m) => [m.layer, m.new_findings]));
    expect(newFindings).toEqual({ turbo: 1, repo: 2, wall: 3 });
    expect(result.measurements.find((m) => m.phase === "gate" && m.layer === "turbo")).toMatchObject({ variant: "turbo" });
    expect(repo.git("status", "--porcelain")).toBe("");
  });

  it("replays the base-rules-once variant with the same new findings and leaves the repo clean", async () => {
    const { repo, base, head } = repoWithBaseAndHead();

    const result = await benchmarkGate({ repo: repo.root, base, head, runs: 1, variant: gateVariants["base-rules-once"]! });

    const newFindings = Object.fromEntries(result.measurements.filter((m) => m.phase === "gate").map((m) => [m.layer, m.new_findings]));
    expect(newFindings).toEqual({ turbo: 1, repo: 2, wall: 3 });
    expect(result.measurements.find((m) => m.phase === "gate" && m.layer === "turbo")).toMatchObject({ variant: "base-rules-once" });
    expect(repo.git("status", "--porcelain")).toBe("");
  });

  it("replays the changed-files variant with the same new findings and leaves the repo clean", async () => {
    const { repo, base, head } = repoWithBaseAndHead();

    const result = await benchmarkGate({ repo: repo.root, base, head, runs: 1, variant: gateVariants["changed-files"]! });

    const newFindings = Object.fromEntries(result.measurements.filter((m) => m.phase === "gate").map((m) => [m.layer, m.new_findings]));
    expect(newFindings).toEqual({ turbo: 1, repo: 2, wall: 3 });
    expect(result.measurements.find((m) => m.phase === "gate" && m.layer === "turbo")).toMatchObject({ variant: "changed-files" });
    expect(repo.git("status", "--porcelain")).toBe("");
  });

  it("replays the cached-baseline variant with the same new findings and leaves the repo clean for warm reruns", async () => {
    const { repo, base, head } = repoWithBaseAndHead();

    const cold = await benchmarkGate({ repo: repo.root, base, head, runs: 1, variant: gateVariants["cached-baseline"]! });
    const warm = await benchmarkGate({ repo: repo.root, base, head, runs: 2, variant: gateVariants["cached-baseline"]! });

    const newFindings = Object.fromEntries(warm.measurements.filter((m) => m.phase === "gate").map((m) => [m.layer, m.new_findings]));
    expect(newFindings).toEqual({ turbo: 1, repo: 2, wall: 3 });
    expect(cold.measurements[0]).toMatchObject({ variant: "cached-baseline", phase: "baseline", layer: "turbo" });
    expect(warm.measurements.find((m) => m.phase === "baseline" && m.layer === "wall")!.median_ms).toBeLessThan(
      cold.measurements.find((m) => m.phase === "baseline" && m.layer === "wall")!.median_ms,
    );
    expect(repo.git("status", "--porcelain")).toBe("");
  });
});

describe("Seam: the output", () => {
  it("prints one JSON line per measurement and a readable table", async () => {
    const { repo, base, head } = repoWithBaseAndHead();
    const result = await benchmarkGate({ repo: repo.root, base, head, runs: 1, variant: scriptedVariant([5]) });

    const lines = toJsonLines(result);
    const table = formatTable(result);

    expect(lines.map((l) => JSON.parse(l))).toEqual(result.measurements);
    expect(table).toContain("median");
    expect(table).toContain("gate");
    expect(table).toContain("turbo");
  });
});

describe("Seam: npm run bench:gate", () => {
  it("prints usage and fails on an unknown variant", async () => {
    const lines: string[] = [];

    const code = await runGateBenchCli(["--variant", "nope"], (l) => lines.push(l));

    expect(code).toBe(1);
    expect(lines.join("\n")).toMatch(/unknown variant "nope".*full/);
  });

  it("prints usage and fails when required --repo, --base, or --head flags are missing", async () => {
    const lines: string[] = [];

    const code = await runGateBenchCli([], (l) => lines.push(l));

    expect(code).toBe(1);
    expect(lines.join("\n")).toMatch(/--repo <bench-clone> --base <ref> --head <ref>/);
  });

  it("explains why it refused a dirty clone and exits 1", async () => {
    const { repo, base, head } = repoWithBaseAndHead();
    writeFileSync(path.join(repo.root, "old.py"), "edited\n");
    const lines: string[] = [];

    const code = await runGateBenchCli(["--repo", repo.root, "--base", base, "--head", head], (l) => lines.push(l));

    expect(code).toBe(1);
    expect(lines.join("\n")).toMatch(/uncommitted changes/);
  });

  it("runs on a repo and commit pair given as arguments, JSON lines first then the table", async () => {
    const { repo, base, head } = repoWithBaseAndHead();
    const lines: string[] = [];

    const code = await runGateBenchCli(["--repo", repo.root, "--base", base, "--head", head, "--runs", "1"], (l) => lines.push(l));

    expect(code).toBe(0);
    const json = lines.filter((l) => l.startsWith("{"));
    expect(json).toHaveLength(6);
    expect(JSON.parse(json[0]!)).toMatchObject({ phase: "baseline", layer: "turbo", variant: "full" });
    expect(lines.indexOf(json[5]!)).toBeLessThan(lines.findIndex((l) => l.startsWith("variant")));
  });
});
