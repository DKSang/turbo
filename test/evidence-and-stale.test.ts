import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { turboRoot } from "../src/guardrail.js";
import { fakeAgent, fakeAgents, type FakeAgentSpec, type FakeInvocation } from "./kit/fake-agent.js";
import { fastGuardrailGate } from "./kit/fast-gate.js";
import { fastWorktreeManager } from "./kit/fast-worktree.js";
import { buildTargetRepo, type TargetRepo, type TaskFixture } from "./kit/target-repo.js";
import { runFolder, turbo as runTurboWith } from "./kit/turbo-run.js";
import { runTurbo } from "../src/turbo.js";

const ready: TaskFixture = { feature: "greet", slug: "01-add-greeting", title: "Add a greeting", status: "ready-for-agent" };
const BRANCH = "turbo/greet/01-add-greeting";
const GOOD = { "greeting.txt": "hello\n" };
const BAD = { "bad.py": "x = 1  # noqa\n" };
const FIXED = { "bad.py": "x = 1\n" };
const FINDINGS = (findings: object[]) => `<review-findings>\n${JSON.stringify({ findings })}\n</review-findings>`;

type Script = FakeAgentSpec | ((call: FakeInvocation) => FakeAgentSpec);

async function turbo(repo: TargetRepo, implementer: Script, reviewer: Script = {}) {
  const lines: string[] = [];
  const result = await runTurbo({ targetRepo: repo.root, agents: fakeAgents(fakeAgent(implementer), fakeAgent(reviewer)), out: (l) => lines.push(l), idleTimeoutSeconds: 60, guardrailGate: fastGuardrailGate(repo.root), worktreeManager: fastWorktreeManager });
  return { ...result, output: lines.join("\n") };
}

const recordFiles = (repo: TargetRepo) => {
  const dir = runFolder(repo);
  return readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => path.join(dir, f));
};
const readRecord = (repo: TargetRepo) => JSON.parse(readFileSync(recordFiles(repo)[0]!, "utf8"));

function validate(...files: string[]) {
  const root = turboRoot();
  const r = spawnSync(process.env.TURBO_PYTHON ?? "python", [path.join(root, "harness", "validate_run_record.py"), ...files], { cwd: root, encoding: "utf8" });
  return { status: r.status, out: r.stdout + r.stderr };
}

describe("the evidence record of a full run", () => {
  it("(Implementer, guardrails, Reviewer, one fix round) validates against the task-run-record schema", async () => {
    const repo = buildTargetRepo([ready]);
    const findings = [
      { review: "standards-and-spec", severity: "nit", path: "bad.py", line: 1, message: "naming", status: "fixed" },
      { review: "correctness", severity: "important", message: "edge case left for a human", status: "open" },
    ];

    const r = await turbo(repo, ({ index }) => (index === 0 ? { writes: BAD, commitMessage: "first try" } : { writes: FIXED, commitMessage: "fix findings" }), { text: FINDINGS(findings) });

    expect(r.exitCode).toBe(0);
    const record = readRecord(repo);
    expect(record.fix_rounds).toBe(1);
    expect(record.iterations.map((i: { role: string }) => i.role)).toEqual(["implementer", "implementer", "reviewer"]);
    expect(record.guardrail_runs.map((g: { status: string; after: string }) => `${g.after}:${g.status}`)).toEqual(["implementer:fail", "fix:pass"]);
    expect(record.review.findings).toHaveLength(2);
    expect(record.review.counts_by_severity).toEqual({ important: 1, pre_existing: 0, nit: 1 });
    const v = validate(recordFiles(repo)[0]!);
    expect(v.out).toContain("OK");
    expect(v.status).toBe(0);
  });

  it("(ready-for-human) validates too, and an invalid record is rejected by the same CLI", async () => {
    const repo = buildTargetRepo([ready]);

    const r = await turbo(repo, { writes: BAD });

    expect(r.exitCode).toBe(2);
    expect(validate(recordFiles(repo)[0]!).status).toBe(0);
    const broken = { ...readRecord(repo), outcome: "done" };
    const file = path.join(runFolder(repo), "broken.txt");
    writeFileSync(file, JSON.stringify(broken));
    const v = validate(file);
    expect(v.status).toBe(1);
    expect(v.out).toContain("$.outcome");
  });
});

describe("the final commit of a handoff branch", () => {
  it("is an empty commit by Turbo whose message carries task, outcome, fix rounds, layers passed and open items", async () => {
    const repo = buildTargetRepo([ready]);
    const findings = [{ review: "correctness", severity: "important", path: "greeting.txt", message: "edge case left for a human", status: "open" }];

    await turbo(repo, ({ index }) => (index === 0 ? { writes: BAD, commitMessage: "first try" } : { writes: FIXED, commitMessage: "fix findings" }), { text: FINDINGS(findings) });

    const subjects = repo.git("log", "--format=%s", `main..${BRANCH}`).trim().split("\n");
    expect(subjects.slice(1)).toEqual(["fix findings", "first try"]);
    const tip = repo.git("rev-parse", BRANCH).trim();
    expect(repo.git("show", "--stat", "--format=", tip).trim()).toBe("");
    const message = repo.git("log", "-1", "--format=%B", BRANCH);
    expect(message).toMatch(/^turbo: greet\/01-add-greeting handed off/);
    expect(message).toContain("Task: greet/01-add-greeting - Add a greeting");
    expect(message).toContain("Outcome: handed-off");
    expect(message).toContain("Fix rounds: 1 of 3");
    expect(message).toContain("Guardrail layers passed: turbo");
    expect(message).toMatch(/Open items:\n- Review finding \(correctness\) greeting\.txt: edge case left for a human/);
    const record = readRecord(repo);
    expect(record.handoff_commit).toBe(tip);
    expect(message).toContain(record.summary);
    expect(repo.git("status", "--porcelain")).toBe("");
  });

  it("says there are no open items when there are none", async () => {
    const repo = buildTargetRepo([ready]);

    await turbo(repo, { writes: GOOD }, { text: FINDINGS([]) });

    expect(repo.git("log", "-1", "--format=%B", BRANCH)).toContain("Open items: none");
    expect(readRecord(repo).review.counts_by_severity).toEqual({ important: 0, pre_existing: 0, nit: 0 });
    expect(validate(recordFiles(repo)[0]!).status).toBe(0);
  });

  it("is not added to a branch that goes to ready-for-human", async () => {
    const repo = buildTargetRepo([ready]);

    await turbo(repo, { writes: BAD, commitMessage: "attempt" });

    expect(repo.git("log", "-1", "--format=%s", BRANCH).trim()).toBe("attempt");
    expect(readRecord(repo).handoff_commit).toBeUndefined();
  });
});

describe("the run summary", () => {
  it("points to the evidence record of every task that ran", async () => {
    const A: TaskFixture = { feature: "demo", slug: "01-alpha", title: "Alpha", status: "ready-for-agent" };
    const B: TaskFixture = { feature: "demo", slug: "02-beta", title: "Beta", status: "ready-for-agent" };
    const repo = buildTargetRepo([A, B]);
    const plan = `<plan>${JSON.stringify({ batches: [{ tasks: ["demo/01-alpha", "demo/02-beta"], reason: "independent" }] })}</plan>`;

    const r = await runTurboWith(repo, { orchestrator: { say: plan }, implementer: { writes: { "x.txt": "x\n" } } });

    for (const id of ["demo__01-alpha", "demo__02-beta"]) {
      const line = r.output.split("\n").find((l) => l.includes(`evidence: `) && l.includes(id));
      expect(line, id).toBeDefined();
      const rel = /evidence: (\S+)/.exec(line!)![1]!;
      expect(readFileSync(path.join(repo.root, rel), "utf8")).toContain(`"id": "${id.replace("__", "/")}"`);
    }
  });
});

function leaveLock(repo: TargetRepo, id: string, pid: number, tasks: string[]) {
  const dir = path.join(repo.root, ".turbo", "runs", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "run.lock"), JSON.stringify({ pid, started_at: "2026-12-11T09:00:00.000Z", tasks }));
}
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid!;

describe("a task left in-progress", () => {
  const stuck: TaskFixture = { feature: "greet", slug: "05-working", title: "Stuck", status: "in-progress" };

  it("with no run at all is reported at start with a next step, and its file is left alone", async () => {
    const repo = buildTargetRepo([ready, stuck]);
    const before = readFileSync(repo.taskPath("greet", "05-working"));

    const r = await turbo(repo, { writes: GOOD });

    expect(r.stale.map((s) => s.task.id)).toEqual(["greet/05-working"]);
    const lines = r.output.split("\n");
    const at = lines.findIndex((l) => l.includes("stale") && l.includes("greet/05-working"));
    expect(at).toBeGreaterThanOrEqual(0);
    expect(lines.slice(at, at + 4).join("\n")).toMatch(/next step:.*\*\*Status:\*\*.*ready-for-agent/);
    expect(readFileSync(repo.taskPath("greet", "05-working")).equals(before)).toBe(true);
    expect(r.results.map((x) => x.task.id)).toEqual(["greet/01-add-greeting"]);
  });

  it("whose run crashed (a lock naming a pid that is gone) is reported, even when nothing else is ready", async () => {
    const repo = buildTargetRepo([stuck]);
    leaveLock(repo, "20261211T090000Z", deadPid(), ["greet/05-working"]);

    const r = await turbo(repo, { writes: GOOD });

    expect(r.stale.map((s) => s.task.id)).toEqual(["greet/05-working"]);
    expect(r.output).toContain("20261211T090000Z");
    expect(r.output).toContain("Nothing to do");
    expect(r.exitCode).toBe(0);
  });

  it("whose run is still alive (its lock names a running pid) is not reported", async () => {
    const repo = buildTargetRepo([ready, stuck]);
    leaveLock(repo, "20261211T090000Z", process.pid, ["greet/05-working"]);

    const r = await turbo(repo, { writes: GOOD });

    expect(r.stale).toEqual([]);
    expect(r.output).not.toContain("stale");
  });

  it("is not blamed on a live run that does not name it", async () => {
    const repo = buildTargetRepo([ready, stuck]);
    leaveLock(repo, "20261211T090000Z", process.pid, ["greet/other"]);

    const r = await turbo(repo, { writes: GOOD });

    expect(r.stale.map((s) => s.task.id)).toEqual(["greet/05-working"]);
  });

  it("is not reported after a clean run: Turbo removes its lock, and the finished tasks are not in-progress", async () => {
    const repo = buildTargetRepo([ready]);

    await turbo(repo, { writes: GOOD });
    const again = await turbo(repo, { writes: GOOD });

    expect(readdirSync(path.join(runFolder(repo))).filter((f) => f === "run.lock")).toEqual([]);
    expect(again.stale).toEqual([]);
  });
});
