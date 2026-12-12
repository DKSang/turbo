import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runTurbo } from "../src/turbo.js";
import { fakeAgent, type FakeAgentSpec } from "./kit/fake-agent.js";
import { buildTargetRepo, type TargetRepo, type TaskFixture } from "./kit/target-repo.js";

const ready: TaskFixture = { feature: "greet", slug: "01-add-greeting", title: "Add a greeting", status: "ready-for-agent" };
const GOOD = { "greeting.txt": "hello\n" };

async function turbo(repo: TargetRepo, spec: FakeAgentSpec) {
  const lines: string[] = [];
  const result = await runTurbo({
    targetRepo: repo.root,
    agents: { implementer: { provider: fakeAgent(spec), name: "fake", model: "fake-model" } },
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
    expect(repo.git("log", "--format=%s", `main..${branch}`).trim()).toBe("add greeting");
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
      iterations: [{ role: "implementer", agent: "fake", model: "fake-model", completion_signal: true }],
      guardrail_runs: [{ layer: "turbo", status: "pass", exit_code: 0 }],
      fix_rounds: 0,
    });
    expect(repo.git("ls-tree", "-r", "--name-only", branch)).not.toContain(".turbo");
  });
});
