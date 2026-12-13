import { mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildTargetRepo, type TaskFixture } from "./kit/target-repo.js";
import { A, B, plan, runFolder, taskOf, turbo } from "./kit/turbo-run.js";

const C: TaskFixture = { feature: "demo", slug: "03-gamma", title: "Gamma", status: "ready-for-agent" };
const ALL = ["demo/01-alpha", "demo/02-beta", "demo/03-gamma"];
const scratch = () => realpathSync.native(mkdtempSync(path.join(tmpdir(), "turbo-par-")));
const lines = (file: string) => readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { cwd: string; start: number; end: number });
const today = new Date().toISOString().slice(0, 10);
const record = (repo: ReturnType<typeof buildTargetRepo>, id: string) => JSON.parse(readFileSync(path.join(runFolder(repo), `${id.replace("/", "__")}.json`), "utf8"));

describe("independent tasks in one batch", () => {
  it("run in separate worktrees at the same time and all reach handed-off", async () => {
    const repo = buildTargetRepo([A, B, C]);
    const barrier = { dir: path.join(scratch(), "barrier"), count: 3 };
    const windowTo = path.join(scratch(), "windows.jsonl");

    // Each agent waits until all three are running: only parallel runs get past that.
    const r = await turbo(repo, {
      orchestrator: { say: plan(ALL) },
      implementer: (call) => ({ writes: { [`${taskOf(call).toLowerCase()}.txt`]: "x\n" }, barrier, windowTo }),
    });

    expect(r.exitCode).toBe(0);
    expect(r.results.map((x) => [x.task.id, x.outcome])).toEqual(ALL.map((id) => [id, "handed-off"]));
    for (const [id, file] of [["alpha", "alpha.txt"], ["beta", "beta.txt"], ["gamma", "gamma.txt"]] as const) {
      const branch = `turbo/demo/0${["alpha", "beta", "gamma"].indexOf(id) + 1}-${id}`;
      expect(repo.git("show", `${branch}:${file}`)).toBe("x\n");
      expect(repo.git("log", "--format=%s", `main..${branch}`).trim().split("\n")).toHaveLength(2); // the agent's commit and Turbo's handoff summary
    }
    for (const t of [A, B, C]) expect(repo.readTask(t.feature, t.slug)).toMatch(/\*\*Status:\*\* handed-off[\s\S]*## Comments\n\n- \d{4}-\d{2}-\d{2}: handed-off on branch turbo\/demo\//);
    // three agents in three different worktrees
    expect(new Set(lines(windowTo).map((w) => w.cwd)).size).toBe(3);
    expect(repo.git("status", "--porcelain")).toBe("");
    expect(repo.git("rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("main");
    // the run summary lists every task's outcome and branch
    for (const id of ALL) expect(r.output).toMatch(new RegExp(`handed-off\\s+${id}\\s+turbo/${id}`));
    expect(r.output).toContain("3 handed-off, 0 ready-for-human");
  });

  it("do not cancel each other when one fails", async () => {
    const repo = buildTargetRepo([A, B]);

    const r = await turbo(repo, {
      orchestrator: { say: plan(["demo/01-alpha", "demo/02-beta"]) },
      implementer: (call) => (taskOf(call) === "Alpha" ? { writes: { "alpha.txt": "x\n" }, busyMs: 1000 } : { exitCode: 3, stderr: "boom" }),
    });

    expect(r.exitCode).toBe(2);
    expect(r.results.map((x) => [x.task.id, x.outcome])).toEqual([["demo/01-alpha", "handed-off"], ["demo/02-beta", "ready-for-human"]]);
    expect(repo.readTask("demo", "01-alpha")).toContain("**Status:** handed-off");
    expect(repo.readTask("demo", "02-beta")).toContain("**Status:** ready-for-human");
    expect(repo.git("show", "turbo/demo/01-alpha:alpha.txt")).toBe("x\n");
    expect(r.output).toMatch(/handed-off\s+demo\/01-alpha\s+turbo\/demo\/01-alpha/);
    expect(r.output).toMatch(/ready-for-human\s+demo\/02-beta\s+turbo\/demo\/02-beta/);
    expect(r.output).toContain("1 handed-off, 1 ready-for-human");
  });
});

describe("a task that waits", () => {
  it("starts only after the batch before it has finished, and builds on a prerequisite that was handed off", async () => {
    const repo = buildTargetRepo([A, { ...B, blockedBy: "01" }]);
    const windowTo = path.join(scratch(), "windows.jsonl");

    const r = await turbo(repo, {
      orchestrator: { say: plan(["demo/01-alpha"], ["demo/02-beta"]) },
      implementer: (call) => ({ writes: { [`${taskOf(call).toLowerCase()}.txt`]: "x\n" }, busyMs: 600, windowTo }),
    });

    expect(r.exitCode).toBe(0);
    const [first, second] = lines(windowTo);
    expect(second!.start).toBeGreaterThanOrEqual(first!.end);
    // Beta's branch forks from Alpha's, so it is not built without Alpha's work
    expect(repo.git("show", "turbo/demo/02-beta:alpha.txt")).toBe("x\n");
    expect(record(repo, "demo/02-beta").base_branch).toBe("turbo/demo/01-alpha");
  });

  it("is not started, and is reported, when the task it is blocked by failed", async () => {
    const repo = buildTargetRepo([A, { ...B, blockedBy: "01" }, C]);
    const beta = repo.readTask("demo", "02-beta");

    const r = await turbo(repo, {
      orchestrator: { say: plan(["demo/01-alpha", "demo/03-gamma"], ["demo/02-beta"]) },
      implementer: (call) => (taskOf(call) === "Alpha" ? { exitCode: 3, stderr: "boom" } : { writes: { "gamma.txt": "x\n" } }),
    });

    expect(r.exitCode).toBe(2);
    // not started: no branch, no worktree, still ready for the next run; the file gains one dated note and keeps its status
    expect(repo.git("branch", "--list", "turbo/demo/02-beta")).toBe("");
    expect(repo.readTask("demo", "02-beta")).toBe(`${beta.trimEnd()}\n\n## Comments\n\n- ${today}: held back, not started: prerequisite demo/01-alpha failed (ready-for-human).\n`);
    expect(r.heldBack.map((h) => h.task.id)).toEqual(["demo/02-beta"]);
    expect(r.heldBack[0]!.reason).toContain("demo/01-alpha failed");
    expect(r.results.map((x) => [x.task.id, x.outcome])).toEqual([["demo/01-alpha", "ready-for-human"], ["demo/03-gamma", "handed-off"]]);
    expect(readdirSync(runFolder(repo)).filter((f) => f.endsWith(".json"))).not.toContain("demo__02-beta.json");
    // the summary reports it, with the reason
    expect(r.output).toMatch(/held back\s+demo\/02-beta/);
    expect(r.output).toMatch(/reason: prerequisite demo\/01-alpha failed/);
    expect(r.output).toContain("1 handed-off, 1 ready-for-human, 1 held back");
    // and the run's evidence says so
    expect(JSON.parse(readFileSync(path.join(runFolder(repo), "orchestrator", "plan.json"), "utf8")).held_back).toEqual([
      { task: "demo/02-beta", reason: expect.stringContaining("demo/01-alpha failed") },
    ]);
  });

  it("is held back when its prerequisite was held back, all the way down", async () => {
    const repo = buildTargetRepo([A, { ...B, blockedBy: "01" }, { ...C, blockedBy: "02-beta" }]);

    const r = await turbo(repo, {
      orchestrator: { say: plan(["demo/01-alpha"], ["demo/02-beta"], ["demo/03-gamma"]) },
      implementer: { exitCode: 3 },
    });

    expect(r.heldBack.map((h) => h.task.id)).toEqual(["demo/02-beta", "demo/03-gamma"]);
    expect(r.heldBack[1]!.reason).toContain("demo/02-beta was held back");
  });

  it("is held back when a prerequisite from an earlier run is still ready-for-human", async () => {
    const repo = buildTargetRepo([{ ...A, status: "ready-for-human" }, { ...B, blockedBy: "01" }]);

    const r = await turbo(repo, { implementer: { writes: { "beta.txt": "x\n" } } });

    expect(r.heldBack.map((h) => h.task.id)).toEqual(["demo/02-beta"]);
    expect(r.heldBack[0]!.reason).toContain("demo/01-alpha is ready-for-human");
    expect(repo.git("branch", "--list", "turbo/*")).toBe("");
  });
});

describe("a task whose prerequisite is not built in this run", () => {
  const heldBackNote = (repo: ReturnType<typeof buildTargetRepo>, reason: RegExp) => {
    const text = repo.readTask("demo", "02-beta");
    expect(text).toContain("**Status:** ready-for-agent");
    expect(text.match(new RegExp(`^- ${today}: held back, not started: .*$`, "gm"))).toHaveLength(1);
    expect(text).toMatch(reason);
  };

  it.each([["in-progress"], ["needs-info"], ["needs-triage"]])("is held back, with a note, when the prerequisite is %s", async (status) => {
    const repo = buildTargetRepo([{ ...A, status }, { ...B, blockedBy: "01" }]);

    const r = await turbo(repo, { implementer: { writes: { "beta.txt": "x\n" } } });

    expect(r.exitCode).toBe(2);
    expect(r.results).toEqual([]);
    expect(r.heldBack.map((h) => h.task.id)).toEqual(["demo/02-beta"]);
    expect(r.heldBack[0]!.reason).toContain(`demo/01-alpha is ${status}`);
    expect(repo.git("branch", "--list", "turbo/*")).toBe("");
    heldBackNote(repo, new RegExp(`prerequisite demo/01-alpha is ${status}`));
    expect(r.output).toMatch(/held back\s+demo\/02-beta/);
  });

  it("is held back when the prerequisite has no status at all", async () => {
    const repo = buildTargetRepo([{ ...A, status: "" }, { ...B, blockedBy: "01" }]);

    const r = await turbo(repo, {});

    expect(r.heldBack.map((h) => h.task.id)).toEqual(["demo/02-beta"]);
    expect(r.heldBack[0]!.reason).toContain("demo/01-alpha has no status");
  });

  it("forks from the branch of a prerequisite handed off in an earlier run", async () => {
    const repo = buildTargetRepo([{ ...A, status: "handed-off" }, { ...B, blockedBy: "01" }]);
    repo.git("checkout", "-q", "-b", "turbo/demo/01-alpha");
    writeFileSync(path.join(repo.root, "alpha.txt"), "from an earlier run\n");
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "alpha");
    repo.git("checkout", "-q", "main");

    const r = await turbo(repo, { implementer: { writes: { "beta.txt": "x\n" } } });

    expect(r.exitCode).toBe(0);
    expect(r.heldBack).toEqual([]);
    expect(r.results.map((x) => [x.task.id, x.outcome])).toEqual([["demo/02-beta", "handed-off"]]);
    expect(repo.git("show", "turbo/demo/02-beta:alpha.txt")).toBe("from an earlier run\n");
    expect(record(repo, "demo/02-beta").base_branch).toBe("turbo/demo/01-alpha");
  });

  it("is held back, with a note, when the prerequisite was handed off but its branch is gone", async () => {
    const repo = buildTargetRepo([{ ...A, status: "handed-off" }, { ...B, blockedBy: "01" }]);

    const r = await turbo(repo, { implementer: { writes: { "beta.txt": "x\n" } } });

    expect(r.exitCode).toBe(2);
    expect(r.heldBack.map((h) => h.task.id)).toEqual(["demo/02-beta"]);
    expect(r.heldBack[0]!.reason).toContain("branch turbo/demo/01-alpha");
    expect(repo.git("branch", "--list", "turbo/*")).toBe("");
    heldBackNote(repo, /prerequisite demo\/01-alpha was handed off but its branch turbo\/demo\/01-alpha is missing/);
  });

  it("is held back when it would have to build on two prerequisites", async () => {
    const repo = buildTargetRepo([{ ...A, status: "handed-off" }, { ...B, status: "handed-off" }, { ...C, blockedBy: "01, 02" }]);
    for (const [branch, file] of [["turbo/demo/01-alpha", "alpha.txt"], ["turbo/demo/02-beta", "beta.txt"]] as const) {
      repo.git("checkout", "-q", "-b", branch);
      writeFileSync(path.join(repo.root, file), "x\n");
      repo.git("add", "-A");
      repo.git("commit", "-q", "-m", file);
      repo.git("checkout", "-q", "main");
    }

    const r = await turbo(repo, {});

    expect(r.heldBack.map((h) => h.task.id)).toEqual(["demo/03-gamma"]);
    expect(r.heldBack[0]!.reason).toContain("cannot build on more than one");
  });
});

describe("the Orchestrator's plan is part of the run's evidence", () => {
  it("is written with the agent, the tasks and the reasons", async () => {
    const repo = buildTargetRepo([A, B]);

    await turbo(repo, { orchestrator: { say: plan(["demo/01-alpha", "demo/02-beta"]) } });

    const evidence = JSON.parse(readFileSync(path.join(runFolder(repo), "orchestrator", "plan.json"), "utf8"));
    expect(evidence).toMatchObject({
      schema_version: 1,
      agent: { name: "fake-orchestrator", model: "fake-opus" },
      tasks: ["demo/01-alpha", "demo/02-beta"],
      plan: { batches: [{ tasks: ["demo/01-alpha", "demo/02-beta"], reason: "test" }] },
      held_back: [],
    });
    expect(evidence.reply).toContain("<plan>");
    // the Orchestrator leaves nothing behind in the target
    expect(repo.git("branch", "--list")).not.toContain("orchestrator");
  });

  it("is also written, with the error, when the plan is unusable", async () => {
    const repo = buildTargetRepo([A, B]);

    await turbo(repo, { orchestrator: { say: "<plan>{}</plan>" } });

    const evidence = JSON.parse(readFileSync(path.join(runFolder(repo), "orchestrator", "plan.json"), "utf8"));
    expect(evidence.error).toMatch(/batches/);
    expect(evidence.plan).toBeUndefined();
  });

  it("a single ready task needs no Orchestrator", async () => {
    const repo = buildTargetRepo([A]);

    const r = await turbo(repo, { implementer: { writes: { "alpha.txt": "x\n" } } });

    expect(r.exitCode).toBe(0);
    const evidence = JSON.parse(readFileSync(path.join(runFolder(repo), "orchestrator", "plan.json"), "utf8"));
    expect(evidence.agent).toBeUndefined();
    expect(evidence.plan.batches).toEqual([{ tasks: ["demo/01-alpha"], reason: "only one task is ready" }]);
  });
});

describe("the Orchestrator's own prompt", () => {
  it("carries every ready task in full, the Blocked by lines and the Fabric rule", async () => {
    const repo = buildTargetRepo([A, { ...B, blockedBy: "01", body: "Deploy to the Fabric Lab workspace." }]);
    const { fakeAgent, fakeAgents } = await import("./kit/fake-agent.js");
    const { runTurbo } = await import("../src/turbo.js");
    const recordTo = path.join(scratch(), "calls.jsonl");

    await runTurbo({
      targetRepo: repo.root,
      agents: {
        ...fakeAgents(fakeAgent({ writes: { "x.txt": "x\n" } })),
        orchestrator: { provider: fakeAgent({ say: plan(["demo/01-alpha"], ["demo/02-beta"]), recordTo }), name: "fake", model: "m" },
      },
      out: () => {},
      idleTimeoutSeconds: 60,
    });

    const [call] = readFileSync(recordTo, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { prompt: string });
    expect(call!.prompt).toContain("===== TASK demo/01-alpha =====");
    expect(call!.prompt).toContain("Deploy to the Fabric Lab workspace.");
    expect(call!.prompt).toContain("Blocked by: 01 -> demo/01-alpha (status: ready-for-agent)");
    expect(call!.prompt).toMatch(/Fabric Lab workspace/);
    expect(call!.prompt).toContain("<plan>");
  });
});

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("cleaning up after a task that ends badly", () => {
  it("kills that task's agent and its children but never the agent of a task still running next to it", async () => {
    const repo = buildTargetRepo([A, B]);
    const pidsTo = path.join(scratch(), "pids.json");

    // Both agents wait for each other first, so both are running when it matters. Then Alpha goes silent and is stopped
    // at the 2 s idle timeout, leaving its agent and a child running. Beta keeps working for 8 s, well past that moment.
    const barrier = { dir: path.join(scratch(), "barrier"), count: 2 };
    const r = await turbo(repo, {
      orchestrator: { say: plan(["demo/01-alpha", "demo/02-beta"]) },
      implementer: (call) => (taskOf(call) === "Alpha" ? { barrier, hang: { pidsTo } } : { writes: { "beta.txt": "x\n" }, barrier, busyMs: 8000 }),
      idleTimeoutSeconds: 2,
    });

    expect(r.results.map((x) => [x.task.id, x.outcome])).toEqual([["demo/01-alpha", "ready-for-human"], ["demo/02-beta", "handed-off"]]);
    expect(r.results[0]!.reason).toMatch(/idle/i);
    const pids: number[] = JSON.parse(readFileSync(pidsTo, "utf8"));
    expect(pids).toHaveLength(2);
    const deadline = Date.now() + 10_000;
    while (pids.some(alive) && Date.now() < deadline) await new Promise((res) => setTimeout(res, 200));
    expect(pids.map(alive)).toEqual([false, false]);
  });
});
