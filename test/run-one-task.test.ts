import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { runTurbo } from "../src/turbo.js";
import { fakeAgent, fakeAgents, type FakeAgentSpec } from "./kit/fake-agent.js";
import { buildTargetRepo, type TargetRepo, type TaskFixture } from "./kit/target-repo.js";

const ready: TaskFixture = { feature: "greet", slug: "01-add-greeting", title: "Add a greeting", status: "ready-for-agent" };
const GOOD = { "greeting.txt": "hello\n" };

async function turbo(repo: TargetRepo, spec: FakeAgentSpec) {
  const lines: string[] = [];
  const result = await runTurbo({
    targetRepo: repo.root,
    agents: fakeAgents(fakeAgent(spec)),
    out: (l) => lines.push(l),
    idleTimeoutSeconds: 60,
  });
  return { ...result, output: lines.join("\n") };
}

const runFolder = (repo: TargetRepo) => {
  const runs = path.join(repo.root, ".turbo", "runs");
  const [id] = readdirSync(runs);
  return path.join(runs, id!);
};

describe("one task end to end with a fake Implementer", () => {
  it("hands off a task whose agent commits and passes the guardrail", async () => {
    const repo = buildTargetRepo([ready]);
    const headBefore = repo.git("rev-parse", "HEAD").trim();

    const r = await turbo(repo, { writes: GOOD, commitMessage: "add greeting" });

    expect(r.exitCode).toBe(0);
    // the agent's commit is on the task branch, named after the task
    const branch = "turbo/greet/01-add-greeting";
    expect(repo.git("show", `${branch}:greeting.txt`)).toBe("hello\n");
    expect(repo.git("log", "--format=%s", `main..${branch}`).trim()).toBe("turbo: greet/01-add-greeting handed off\nadd greeting");
    // status moved by Turbo, with a dated note under ## Comments
    const task = repo.readTask("greet", "01-add-greeting");
    expect(task).toContain("**Status:** handed-off");
    expect(task).toMatch(/## Comments\n\n- \d{4}-\d{2}-\d{2}: handed-off/);
    // target repo's own branch and working tree untouched
    expect(repo.git("rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("main");
    expect(repo.git("rev-parse", "HEAD").trim()).toBe(headBefore);
    expect(repo.git("status", "--porcelain")).toBe("");
    // one-screen summary names outcome and branch
    expect(r.output).toContain("handed-off");
    expect(r.output).toContain(branch);
    // minimal evidence record, outside the branch
    const [file] = readdirSync(runFolder(repo)).filter((f) => f.endsWith(".json"));
    const record = JSON.parse(readFileSync(path.join(runFolder(repo), file!), "utf8"));
    expect(record).toMatchObject({
      schema_version: 1,
      task: { id: "greet/01-add-greeting", title: "Add a greeting" },
      branch,
      outcome: "handed-off",
      iterations: [
        { role: "implementer", agent: "fake", model: "fake-model", completion_signal: true },
        { role: "reviewer", agent: "fake-reviewer", model: "fake-reviewer-model", completion_signal: true },
      ],
      guardrail_runs: [{ layer: "turbo", status: "pass", exit_code: 0 }],
      fix_rounds: 0,
    });
    expect(repo.git("ls-tree", "-r", "--name-only", branch)).not.toContain(".turbo");
  });

  it("picks only ready-for-agent tasks and leaves the others byte for byte unchanged", async () => {
    const others: TaskFixture[] = [
      { feature: "greet", slug: "02-draft", status: "needs-triage" },
      { feature: "greet", slug: "03-info", status: "needs-info" },
      { feature: "greet", slug: "04-human", status: "ready-for-human" },
      { feature: "greet", slug: "05-working", status: "in-progress" },
      { feature: "greet", slug: "06-done", status: "handed-off" },
    ];
    const repo = buildTargetRepo([ready, ...others]);
    const before = others.map((t) => readFileSync(repo.taskPath(t.feature, t.slug)));

    const r = await turbo(repo, { writes: GOOD });

    expect(r.results.map((x) => x.task.id)).toEqual(["greet/01-add-greeting"]);
    others.forEach((t, i) => {
      expect(readFileSync(repo.taskPath(t.feature, t.slug)).equals(before[i]!)).toBe(true);
    });
    expect(repo.git("branch", "--list", "turbo/*").trim().split("\n")).toHaveLength(1);
  });

  it("passes the task content to the agent through the prompt; the worktree has no .scratch", async () => {
    const body = "Print $HOME and !`echo SHELL` literally, with `backticks` and 100% of %PATH%.";
    const repo = buildTargetRepo([{ ...ready, body }]);
    const recordTo = path.join(mkdtempSync(path.join(realpathSync.native(tmpdir()), "turbo-rec-")), "calls.jsonl");

    await turbo(repo, { writes: GOOD, recordTo });

    const [call] = readFileSync(recordTo, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(call.prompt).toContain("Add a greeting");
    expect(call.prompt).toContain(body);
    expect(call.prompt).toContain("<promise>COMPLETE</promise>");
    expect(call.scratchExists).toBe(false);
    expect(path.relative(repo.root, call.cwd).split(path.sep)).toEqual([".sandcastle", "worktrees", "turbo-greet-01-add-greeting"]);
  });

  it("sends a task whose commit keeps failing the guardrail to ready-for-human, keeping the branch", async () => {
    const repo = buildTargetRepo([ready]);

    const r = await turbo(repo, { writes: { "bad.py": "x = 1  # noqa\n" } });

    expect(r.exitCode).toBe(2);
    expect(repo.readTask("greet", "01-add-greeting")).toContain("**Status:** ready-for-human");
    expect(repo.readTask("greet", "01-add-greeting")).toMatch(/- \d{4}-\d{2}-\d{2}: ready-for-human: still failing after 3 fix rounds: guardrail failed: turbo layer/);
    expect(repo.git("show", "turbo/greet/01-add-greeting:bad.py")).toContain("noqa");
    const [file] = readdirSync(runFolder(repo)).filter((f) => f.endsWith(".json"));
    const record = JSON.parse(readFileSync(path.join(runFolder(repo), file!), "utf8"));
    expect(record.outcome).toBe("ready-for-human");
    expect(record.guardrail_runs[0].status).toBe("fail");
    expect(record.guardrail_runs[0].findings.map((f: { path: string }) => f.path)).toContain("bad.py");
    expect(record.open_items).toHaveLength(1);
  });

  it.each([
    ["exits non-zero", { writes: GOOD, exitCode: 3, stderr: "boom" }, "agent run failed"],
    ["never signals completion", { writes: GOOD, signal: false }, "completion signal"],
    ["makes no commit", { signal: true }, "no commits"],
    ["leaves changes uncommitted", { writes: GOOD, commit: false }, "uncommitted"],
  ] as [string, FakeAgentSpec, string][])("sends a task to ready-for-human when the agent %s", async (_n, spec, reason) => {
    const repo = buildTargetRepo([ready]);

    const r = await turbo(repo, spec);

    expect(r.exitCode).toBe(2);
    expect(r.results[0]!.reason).toContain(reason);
    expect(repo.readTask("greet", "01-add-greeting")).toContain("**Status:** ready-for-human");
    expect(repo.git("status", "--porcelain")).toBe("");
    expect(repo.git("rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("main");
    // no guardrail run is recorded for a task that never reached the gate
    const [file] = readdirSync(runFolder(repo)).filter((f) => f.endsWith(".json"));
    expect(JSON.parse(readFileSync(path.join(runFolder(repo), file!), "utf8")).guardrail_runs).toEqual([]);
  });

  it("changes task status only through Turbo, never through the agent", async () => {
    const repo = buildTargetRepo([ready]);
    const rel = ".scratch/greet/issues/01-add-greeting.md";
    // the agent tries to mark its own task done inside its worktree
    await turbo(repo, { writes: { ...GOOD, [rel]: "**Status:** handed-off\n" } });

    const task = repo.readTask("greet", "01-add-greeting");
    expect(task).toContain("# Add a greeting");
    expect(task).toContain("**Status:** handed-off");
    expect(task).toMatch(/## Comments/);
    // the agent's copy only ever lived on the task branch; the real task file is not that content
    expect(task).not.toBe("**Status:** handed-off\n");
  });

  it("never pushes: a remote ends up without any branch", async () => {
    const repo = buildTargetRepo([ready]);
    const remote = realpathSync.native(mkdtempSync(path.join(tmpdir(), "turbo-remote-")));
    execFileSync("git", ["init", "-q", "--bare"], { cwd: remote });
    repo.git("remote", "add", "origin", remote);

    await turbo(repo, { writes: GOOD });

    expect(execFileSync("git", ["branch", "--list"], { cwd: remote, encoding: "utf8" })).toBe("");
  });

  it("keeps CRLF line endings in a task file it updates", async () => {
    const repo = buildTargetRepo([{ ...ready, crlf: true }]);

    await turbo(repo, { writes: GOOD });

    const task = repo.readTask("greet", "01-add-greeting");
    expect(task).toContain("**Status:** handed-off\r\n");
    expect(task.replaceAll("\r\n", "")).not.toMatch(/[\r\n]/);
  });

  it("keeps Turbo's own folders out of the target's working tree", async () => {
    const repo = buildTargetRepo([ready]);

    await turbo(repo, { writes: GOOD });

    expect(() => repo.git("check-ignore", "-q", ".sandcastle/worktrees/any-task/file.txt")).not.toThrow();
    expect(() => repo.git("check-ignore", "-q", ".turbo/runs/any/record.json")).not.toThrow();
    expect(repo.git("status", "--porcelain")).toBe("");
  });
});

describe("starting Turbo", () => {
  const start = async (target: string) => {
    const lines: string[] = [];
    const r = await runTurbo({ targetRepo: target, out: (l) => lines.push(l) });
    return { ...r, output: lines.join("\n") };
  };

  it("refuses a folder that is not a git repository", async () => {
    const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "turbo-nogit-")));
    const r = await start(dir);
    expect(r.exitCode).toBe(1);
    expect(r.output).toMatch(/not a git repository/i);
  });

  it("refuses a git repository without .scratch tasks", async () => {
    const repo = buildTargetRepo([]);
    const r = await start(repo.root);
    expect(r.exitCode).toBe(1);
    expect(r.output).toMatch(/no tasks found/i);
  });

  it("does nothing, successfully, when no task is ready", async () => {
    const repo = buildTargetRepo([{ ...ready, status: "needs-info" }]);
    const r = await start(repo.root);
    expect(r.exitCode).toBe(0);
    expect(r.output).toMatch(/no ready-for-agent tasks/i);
    expect(repo.git("branch", "--list", "turbo/*")).toBe("");
  });
});

describe("the command line", () => {
  it("prints usage and exits non-zero without a target path", async () => {
    const lines: string[] = [];
    expect(await runCli([], { out: (l) => lines.push(l) })).toBe(1);
    expect(lines.join("\n")).toMatch(/usage/i);
  });

  it("exits with the run's exit code", async () => {
    const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "turbo-nogit-")));
    expect(await runCli([dir], { out: () => {} })).toBe(1);
  });
});
