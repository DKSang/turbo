import { mkdtempSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { defaultAgents } from "../src/agents.js";
import { runTurbo } from "../src/turbo.js";
import { fakeAgent, fakeAgents, type FakeAgentSpec, type FakeInvocation } from "./kit/fake-agent.js";
import { fastGuardrailGate } from "./kit/fast-gate.js";
import { fastWorktreeManager } from "./kit/fast-worktree.js";
import { buildTargetRepo, type TargetRepo, type TaskFixture } from "./kit/target-repo.js";

const ready: TaskFixture = { feature: "greet", slug: "01-add-greeting", title: "Add a greeting", status: "ready-for-agent", body: "Add a greeting file that says hello." };
const BRANCH = "turbo/greet/01-add-greeting";
const GOOD = { "greeting.txt": "hello\n" };
const BAD = { "bad.py": "x = 1  # noqa\n" };
const FIXED = { "bad.py": "x = 1\n" };

type Script = FakeAgentSpec | ((call: FakeInvocation) => FakeAgentSpec);

async function turbo(repo: TargetRepo, implementer: Script, reviewer: Script) {
  const lines: string[] = [];
  const result = await runTurbo({
    targetRepo: repo.root,
    agents: fakeAgents(fakeAgent(implementer), fakeAgent(reviewer)),
    out: (l) => lines.push(l),
    idleTimeoutSeconds: 60,
    guardrailGate: fastGuardrailGate(repo.root),
    worktreeManager: fastWorktreeManager,
  });
  return { ...result, output: lines.join("\n") };
}

const readRecord = (repo: TargetRepo) => {
  const runs = path.join(repo.root, ".turbo", "runs");
  const dir = path.join(runs, readdirSync(runs)[0]!);
  const file = readdirSync(dir).find((f) => f.endsWith(".json"))!;
  return JSON.parse(readFileSync(path.join(dir, file), "utf8"));
};

const recordFile = () => path.join(realpathSync.native(mkdtempSync(path.join(tmpdir(), "turbo-rec-"))), "calls.jsonl");
const calls = (file: string) => readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { prompt: string; cwd: string });

const FINDINGS = (findings: object[]) => `<review-findings>\n${JSON.stringify({ findings })}\n</review-findings>`;

describe("the Reviewer is a separate invocation", () => {
  it("runs after the Implementer passes the guardrails, in the same worktree, with its own prompt and no shared session", async () => {
    const repo = buildTargetRepo([ready]);
    const implLog = recordFile();
    const revLog = recordFile();

    const r = await turbo(repo, { writes: GOOD, recordTo: implLog }, { recordTo: revLog });

    expect(r.exitCode).toBe(0);
    const [impl] = calls(implLog);
    const [rev, ...more] = calls(revLog);
    expect(more).toEqual([]);
    expect(rev!.cwd).toBe(impl!.cwd);
    expect(rev!.prompt).not.toBe(impl!.prompt);
    expect(rev!.prompt).toContain("Reviewer");
    expect(rev!.prompt).not.toContain("You are the Implementer");
    const record = readRecord(repo);
    expect(record.iterations.map((i: { role: string; agent: string; model: string }) => [i.role, i.agent, i.model])).toEqual([
      ["implementer", "fake", "fake-model"],
      ["reviewer", "fake-reviewer", "fake-reviewer-model"],
    ]);
  });

  it("does not run at all when the Implementer never gets past the guardrails", async () => {
    const repo = buildTargetRepo([ready]);
    const revLog = recordFile();

    const r = await turbo(repo, ({ index }) => ({ writes: { "bad.py": `x = ${index}  # noqa\n` } }), { recordTo: revLog });

    expect(r.exitCode).toBe(2);
    expect(() => readFileSync(revLog)).toThrow();
    expect(readRecord(repo).iterations.map((i: { role: string }) => i.role)).not.toContain("reviewer");
  });
});

describe("the Reviewer's commits", () => {
  it("land on the task branch, on top of the Implementer's, and the guardrails run again after them", async () => {
    const repo = buildTargetRepo([ready]);

    const r = await turbo(repo, { writes: GOOD, commitMessage: "add greeting" }, { writes: { "greeting.txt": "hello, world\n" }, commitMessage: "review: improve the greeting" });

    expect(r.exitCode).toBe(0);
    expect(repo.git("log", "--format=%s", `main..${BRANCH}`).trim().split("\n")).toEqual(["turbo: greet/01-add-greeting handed off", "review: improve the greeting", "add greeting"]);
    expect(repo.git("show", `${BRANCH}:greeting.txt`)).toBe("hello, world\n");
    const record = readRecord(repo);
    expect(record.outcome).toBe("handed-off");
    expect(record.guardrail_runs.map((g: { layer: string; after: string }) => `${g.layer}:${g.after}`)).toEqual(["turbo:implementer", "turbo:reviewer"]);
    expect(record.iterations[1].commits).toHaveLength(1);
  });

  it("skips the second guardrail run when the Reviewer commits nothing", async () => {
    const repo = buildTargetRepo([ready]);

    await turbo(repo, { writes: GOOD }, {});

    expect(readRecord(repo).guardrail_runs).toHaveLength(1);
  });

  it("send the task back to the Implementer, using one fix round, when they break a guardrail", async () => {
    const repo = buildTargetRepo([ready]);
    const implLog = recordFile();

    const r = await turbo(
      repo,
      ({ index }) => ({ recordTo: implLog, ...(index === 0 ? { writes: GOOD, commitMessage: "add greeting" } : { writes: FIXED, commitMessage: "fix reviewer's breakage" }) }),
      { writes: BAD, commitMessage: "review: tidy" },
    );

    expect(r.exitCode).toBe(0);
    const record = readRecord(repo);
    expect(record.fix_rounds).toBe(1);
    expect(record.guardrail_runs.map((g: { status: string; after: string }) => `${g.after}:${g.status}`)).toEqual(["implementer:pass", "reviewer:fail", "fix:pass"]);
    expect(record.iterations.map((i: { role: string; fix_round?: number }) => `${i.role}${i.fix_round ?? ""}`)).toEqual(["implementer", "reviewer", "implementer1"]);
    expect(repo.git("log", "--format=%s", `main..${BRANCH}`).trim().split("\n")).toEqual(["turbo: greet/01-add-greeting handed off", "fix reviewer's breakage", "review: tidy", "add greeting"]);
    const [, fix] = calls(implLog);
    expect(fix!.prompt).toContain("bad.py");
  });

  it("share the three fix rounds with the Implementer: no round left means ready-for-human", async () => {
    const repo = buildTargetRepo([ready]);

    const r = await turbo(
      repo,
      ({ index }) => (index < 3 ? { writes: { "bad.py": `x = ${index}  # noqa\n` } } : { writes: FIXED }),
      { writes: { "other.py": "y = 1  # noqa\n" } },
    );

    expect(r.exitCode).toBe(2);
    expect(repo.readTask("greet", "01-add-greeting")).toContain("**Status:** ready-for-human");
    const record = readRecord(repo);
    expect(record.fix_rounds).toBe(3);
    expect(record.reason).toMatch(/still failing after 3 fix rounds/);
    expect(record.guardrail_runs.at(-1).after).toBe("reviewer");
    expect(repo.git("branch", "--list", BRANCH)).toContain(BRANCH);
  });
});

describe("the Reviewer prompt", () => {
  it("carries the task, points at the repo's own instructions and runs the two self-contained review passes in order, with no external skills or shell expressions", async () => {
    const repo = buildTargetRepo([ready]);
    const revLog = recordFile();

    await turbo(repo, { writes: GOOD }, { recordTo: revLog });

    const prompt = calls(revLog)[0]!.prompt;
    const before = prompt.split("----- TASK -----")[0]!;
    expect(prompt).toContain("Add a greeting");
    expect(prompt).toContain("Add a greeting file that says hello.");
    for (const pointer of ["AGENTS.md", "CLAUDE.md", "GLOSSARY.md", "docs/adr/"]) expect(before).toContain(pointer);
    const standards = before.indexOf("Standards-and-Spec review");
    const correctness = before.indexOf("Correctness review with fixing");
    expect(standards).toBeGreaterThan(-1);
    expect(correctness).toBeGreaterThan(standards);
    expect(before).toContain("main...HEAD");
    expect(before).not.toContain("mattpocock-skills");
    expect(before).not.toContain("Skill tool");
    expect(before).toContain("<promise>COMPLETE</promise>");
    expect(before).toContain("<review-findings>");
    for (const severity of ['"important"', '"pre_existing"', '"nit"']) expect(before).toContain(severity);
    expect(before).not.toContain('"severity": "error"');
    expect(before.replace(/<[^>]*>/g, "")).not.toMatch(/\$|%\w+%|\||&&|\bgrep\b|\bjq\b|!`/);
  });
});

describe("review findings in the evidence record", () => {
  it("lists the findings the Reviewer emitted, counts them by severity, and lists the open ones as open items", async () => {
    const repo = buildTargetRepo([ready]);
    const findings = [
      { review: "standards-and-spec", severity: "nit", path: "greeting.txt", line: 1, message: "Greeting does not mention the repo name", status: "fixed" },
      { review: "correctness", severity: "important", path: "greeting.txt", message: "Missing trailing newline handling elsewhere", status: "open" },
      { review: "correctness", severity: "important", path: "greeting.txt", line: 2, message: "Null input is not guarded", status: "fixed" },
      { review: "standards-and-spec", severity: "pre_existing", path: "legacy.txt", message: "Old naming drift", status: "fixed" },
    ];

    const r = await turbo(repo, { writes: GOOD }, { text: `Review done.\n${FINDINGS(findings)}` });

    expect(r.exitCode).toBe(0);
    const record = readRecord(repo);
    expect(record.review.parsed).toBe(true);
    expect(record.review.findings).toEqual(findings);
    expect(record.review.counts_by_severity).toEqual({ important: 2, pre_existing: 1, nit: 1 });
    expect(record.open_items).toEqual(["Review finding (correctness) greeting.txt: Missing trailing newline handling elsewhere"]);
  });

  it("keeps the tail of the Reviewer's output when it emitted no parseable block", async () => {
    const repo = buildTargetRepo([ready]);

    const r = await turbo(repo, { writes: GOOD }, { text: "I reviewed it and it looks fine.\n<review-findings>not json</review-findings>" });

    expect(r.exitCode).toBe(0);
    const record = readRecord(repo);
    expect(record.review.parsed).toBe(false);
    expect(record.review.findings).toEqual([]);
    expect(record.review.counts_by_severity).toEqual({ important: 0, pre_existing: 0, nit: 0 });
    expect(record.review.output_tail).toContain("I reviewed it and it looks fine.");
  });

  it("treats a findings block with a missing severity as unreadable", async () => {
    const repo = buildTargetRepo([ready]);
    const findings = [
      { review: "standards-and-spec", severity: "important", path: "greeting.txt", message: "Valid finding", status: "fixed" },
      { review: "correctness", path: "greeting.txt", message: "Finding with no severity", status: "open" },
    ];

    const r = await turbo(repo, { writes: GOOD }, { text: `Review done.\n${FINDINGS(findings)}` });

    expect(r.exitCode).toBe(0);
    const record = readRecord(repo);
    expect(record.review.parsed).toBe(false);
    expect(record.review.findings).toEqual([]);
    expect(record.review.counts_by_severity).toEqual({ important: 0, pre_existing: 0, nit: 0 });
    expect(record.review.output_tail).toContain("Finding with no severity");
    expect(record.open_items).toEqual([expect.stringMatching(/findings block was missing or unreadable/)]);
  });

  it("treats a findings block with an unknown severity as unreadable", async () => {
    const repo = buildTargetRepo([ready]);
    const findings = [
      { review: "standards-and-spec", severity: "important", path: "greeting.txt", message: "Valid finding", status: "fixed" },
      { review: "correctness", severity: "warning", path: "greeting.txt", message: "Finding with old severity", status: "open" },
    ];

    const r = await turbo(repo, { writes: GOOD }, { text: `Review done.\n${FINDINGS(findings)}` });

    expect(r.exitCode).toBe(0);
    const record = readRecord(repo);
    expect(record.review.parsed).toBe(false);
    expect(record.review.findings).toEqual([]);
    expect(record.review.counts_by_severity).toEqual({ important: 0, pre_existing: 0, nit: 0 });
    expect(record.review.output_tail).toContain("Finding with old severity");
    expect(record.open_items).toEqual([expect.stringMatching(/findings block was missing or unreadable/)]);
  });
});

describe("a Reviewer that does not finish cleanly", () => {
  it("without the completion signal sends the task to ready-for-human with the branch kept", async () => {
    const repo = buildTargetRepo([ready]);

    const r = await turbo(repo, { writes: GOOD }, { signal: false });

    expect(r.exitCode).toBe(2);
    expect(r.results[0]!.reason).toMatch(/Reviewer ended without the completion signal/);
    expect(repo.git("branch", "--list", BRANCH)).toContain(BRANCH);
  });

  it("with uncommitted changes sends the task to ready-for-human", async () => {
    const repo = buildTargetRepo([ready]);

    const r = await turbo(repo, { writes: GOOD }, { writes: { "left-over.txt": "x\n" }, commit: false });

    expect(r.exitCode).toBe(2);
    expect(r.results[0]!.reason).toMatch(/Reviewer left uncommitted changes/);
  });
});

describe("the real Reviewer configuration", () => {
  it("is Opus 5.5 at medium effort in auto permission mode, a fresh session each time", () => {
    const { reviewer, implementer } = defaultAgents();
    expect(reviewer).toMatchObject({ name: "claude-code", model: "claude-opus-5-5" });
    expect(implementer.model).toBe("claude-sonnet-5-5");

    const session = { settings: { hooks: { PreToolUse: [] } }, policyPath: "p", denialLog: "d" };
    const provider = typeof reviewer.provider === "function" ? reviewer.provider(session) : reviewer.provider;
    const { command } = provider.buildPrintCommand({ prompt: "the prompt", dangerouslySkipPermissions: true });

    expect(command).toContain("--model 'claude-opus-5-5'");
    expect(command).toContain("--effort medium");
    expect(command).toContain("--permission-mode auto");
    expect(command).not.toContain("--dangerously-skip-permissions");
    expect(command).toContain("--settings");
    expect(command).not.toMatch(/--(resume|continue)\b/);
  });
});
