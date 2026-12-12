import { mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runTurbo } from "../src/turbo.js";
import { fakeAgent, fakeAgentUnderHooks, type FakeAgentSpec, type FakeInvocation } from "./kit/fake-agent.js";
import { buildTargetRepo, type TargetRepo, type TaskFixture } from "./kit/target-repo.js";

const ready: TaskFixture = { feature: "greet", slug: "01-add-greeting", title: "Add a greeting", status: "ready-for-agent" };
const BRANCH = "turbo/greet/01-add-greeting";
const GOOD = { "greeting.txt": "hello\n" };
const BAD = { "bad.py": "x = 1  # noqa\n" };
const FIXED = { "bad.py": "x = 1\n" };

async function turbo(repo: TargetRepo, script: (call: FakeInvocation) => FakeAgentSpec) {
  const lines: string[] = [];
  const result = await runTurbo({
    targetRepo: repo.root,
    agents: { implementer: { provider: fakeAgent(script), name: "fake", model: "fake-model" } },
    out: (l) => lines.push(l),
    idleTimeoutSeconds: 60,
  });
  return { ...result, output: lines.join("\n") };
}

const readRecord = (repo: TargetRepo) => {
  const runs = path.join(repo.root, ".turbo", "runs");
  const dir = path.join(runs, readdirSync(runs)[0]!);
  const file = readdirSync(dir).find((f) => f.endsWith(".json"))!;
  return JSON.parse(readFileSync(path.join(dir, file), "utf8"));
};

describe("the fix loop", () => {
  it("hands off a task whose first commit fails the guardrail and whose second round fixes it", async () => {
    const repo = buildTargetRepo([ready]);

    const r = await turbo(repo, ({ index }) => (index === 0 ? { writes: BAD, commitMessage: "first try" } : { writes: FIXED, commitMessage: "fix guardrail findings" }));

    expect(r.exitCode).toBe(0);
    expect(repo.readTask("greet", "01-add-greeting")).toContain("**Status:** handed-off");
    expect(repo.git("show", `${BRANCH}:bad.py`)).toBe("x = 1\n");
    expect(repo.git("log", "--format=%s", `main..${BRANCH}`).trim().split("\n")).toEqual(["fix guardrail findings", "first try"]);
    const record = readRecord(repo);
    expect(record.outcome).toBe("handed-off");
    expect(record.fix_rounds).toBe(1);
    expect(record.guardrail_runs.map((g: { status: string }) => g.status)).toEqual(["fail", "pass"]);
    expect(record.iterations.map((i: { role: string }) => i.role)).toEqual(["implementer", "implementer"]);
  });

  it("gives up after exactly three fix rounds when the Implementer never fixes it, keeping the branch", async () => {
    const repo = buildTargetRepo([ready]);
    // every round commits a different file that still breaks the guardrail
    const r = await turbo(repo, ({ index }) => ({ writes: { "bad.py": `x = ${index}  # noqa\n` }, commitMessage: `attempt ${index}` }));

    expect(r.exitCode).toBe(2);
    expect(repo.readTask("greet", "01-add-greeting")).toContain("**Status:** ready-for-human");
    // the first attempt plus three fix rounds, all kept on the branch
    expect(repo.git("log", "--format=%s", `main..${BRANCH}`).trim().split("\n")).toEqual(["attempt 3", "attempt 2", "attempt 1", "attempt 0"]);
    const record = readRecord(repo);
    expect(record.outcome).toBe("ready-for-human");
    expect(record.fix_rounds).toBe(3);
    expect(record.guardrail_runs).toHaveLength(4);
    expect(record.iterations.map((i: { fix_round?: number }) => i.fix_round)).toEqual([undefined, 1, 2, 3]);
    expect(record.reason).toMatch(/still failing after 3 fix rounds/);
    expect(record.open_items).toEqual([record.reason]);
    expect(r.results[0]!.reason).toBe(record.reason);
  });

  it("counts a fix round even when the Implementer changes nothing", async () => {
    const repo = buildTargetRepo([ready]);

    await turbo(repo, ({ index }) => (index === 0 ? { writes: BAD } : { signal: true }));

    const record = readRecord(repo);
    expect(record.fix_rounds).toBe(3);
    expect(record.guardrail_runs).toHaveLength(4);
    expect(repo.readTask("greet", "01-add-greeting")).toContain("**Status:** ready-for-human");
  });

  it("sends each finding's rule id, location and fix hint back as a fresh fix iteration", async () => {
    const repo = buildTargetRepo([ready]);
    const recordTo = path.join(realpathSync.native(mkdtempSync(path.join(tmpdir(), "turbo-rec-"))), "calls.jsonl");

    await turbo(repo, ({ index }) => ({ recordTo, ...(index === 0 ? { writes: BAD } : { writes: FIXED }) }));

    const record = readRecord(repo);
    const finding = record.guardrail_runs[0].findings.find((f: { path: string }) => f.path === "bad.py");
    expect(finding.fix_hint).toBeTruthy();
    const [first, fix] = readFileSync(recordTo, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { prompt: string });
    expect(first!.prompt).not.toContain(finding.rule_id);
    expect(fix!.prompt).toContain(finding.rule_id);
    expect(fix!.prompt).toContain(`bad.py:${finding.line}`);
    expect(fix!.prompt).toContain(finding.fix_hint);
    // a fresh context still gets the task itself, the completion signal and no shell expressions of Turbo's own
    expect(fix!.prompt).toContain("Add a greeting");
    expect(fix!.prompt).toContain("<promise>COMPLETE</promise>");
    const turboText = fix!.prompt.split("----- GUARDRAIL FINDINGS -----")[0]!;
    expect(turboText).not.toMatch(/\$|%\w+%|\||&&|\bgrep\b|\bjq\b|!`/);
  });

  it("ends a task as ready-for-human straight away when the guardrail engine itself fails", async () => {
    const repo = buildTargetRepo([ready]);
    // a corrupt target configuration makes the engine error rather than report findings
    writeFileSync(path.join(repo.root, "harness.yaml"), "schema_version: [unterminated\n");
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "corrupt guardrail configuration");

    const r = await turbo(repo, () => ({ writes: GOOD }));

    expect(r.exitCode).toBe(2);
    expect(readRecord(repo).fix_rounds).toBe(0);
  });
});

describe("outcome notes under ## Comments", () => {
  it("appends exactly one dated note per outcome, below the notes already there", async () => {
    const repo = buildTargetRepo([ready]);
    const file = repo.taskPath("greet", "01-add-greeting");
    writeFileSync(file, readFileSync(file, "utf8") + "\n## Comments\n\n- 2026-01-01: earlier note\n");

    await turbo(repo, ({ index }) => (index === 0 ? { writes: BAD } : { writes: FIXED }));

    const comments = repo.readTask("greet", "01-add-greeting").split("## Comments")[1]!.trim().split("\n");
    expect(comments).toHaveLength(2);
    expect(comments[0]).toBe("- 2026-01-01: earlier note");
    expect(comments[1]).toMatch(/^- \d{4}-\d{2}-\d{2}: handed-off on branch turbo\/greet\/01-add-greeting; guardrails passed after 1 fix round\.$/);
  });

  it("records the give-up reason in the note, creating the heading when absent", async () => {
    const repo = buildTargetRepo([ready]);
    expect(repo.readTask("greet", "01-add-greeting")).not.toContain("## Comments");

    await turbo(repo, ({ index }) => ({ writes: { "bad.py": `x = ${index}  # noqa\n` } }));

    const task = repo.readTask("greet", "01-add-greeting");
    expect(task.match(/## Comments/g)).toHaveLength(1);
    expect(task).toMatch(/## Comments\n\n- \d{4}-\d{2}-\d{2}: ready-for-human: still failing after 3 fix rounds: guardrail failed: turbo layer.*Branch turbo\/greet\/01-add-greeting kept\.\n$/);
  });
});

describe("task status belongs to Turbo", () => {
  const HOST_TASK = (repo: TargetRepo) => repo.taskPath("greet", "01-add-greeting");

  it("cannot be changed by an agent that writes the task file through its tools", async () => {
    const repo = buildTargetRepo([ready]);
    const lines: string[] = [];
    const toolLogTo = path.join(realpathSync.native(mkdtempSync(path.join(tmpdir(), "turbo-tools-"))), "tools.jsonl");
    const result = await runTurbo({
      targetRepo: repo.root,
      agents: {
        implementer: {
          provider: fakeAgentUnderHooks({
            writes: BAD,
            toolLogTo,
            toolCalls: [{ tool_name: "Write", tool_input: { file_path: HOST_TASK(repo), content: "**Status:** handed-off\n" } }],
          }),
          name: "fake",
          model: "fake-model",
        },
      },
      out: (l) => lines.push(l),
      idleTimeoutSeconds: 60,
    });

    expect(result.exitCode).toBe(2);
    // the safety hook refused the write; the task file is intact and Turbo alone set its status
    expect(readFileSync(toolLogTo, "utf8")).toMatch(/"decision":"denied/);
    const task = repo.readTask("greet", "01-add-greeting");
    expect(task).toContain("# Add a greeting");
    expect(task).toContain("**Status:** ready-for-human");
    expect(task).not.toContain("**Status:** handed-off");
  });

  it("is overwritten by Turbo when an agent edits the task file straight on disk", async () => {
    const repo = buildTargetRepo([ready]);

    const r = await turbo(repo, () => ({ writes: BAD, rawWrites: { [HOST_TASK(repo)]: "**Status:** handed-off\n" } }));

    expect(r.exitCode).toBe(2);
    const task = repo.readTask("greet", "01-add-greeting");
    expect(task).toContain("**Status:** ready-for-human");
    expect(task).not.toContain("**Status:** handed-off");
    // the task's own content came back too, with Turbo's note
    expect(task).toContain("# Add a greeting");
    expect(task).toMatch(/## Comments/);
  });

  it("does not let an agent that deletes the status line crash the run", async () => {
    const repo = buildTargetRepo([ready]);

    const r = await turbo(repo, () => ({ writes: GOOD, rawWrites: { [HOST_TASK(repo)]: "# nothing left\n" } }));

    expect(r.exitCode).toBe(0);
    const task = repo.readTask("greet", "01-add-greeting");
    expect(task).toContain("**Status:** handed-off");
    expect(task).toContain("# Add a greeting");
  });
});
