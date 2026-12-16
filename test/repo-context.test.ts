import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { fixPrompt, implementerPrompt, orchestratorPrompt, reviewerPrompt } from "../src/prompts.js";
import { buildRepoContextSnapshot } from "../src/repo-context.js";
import { runTurbo } from "../src/turbo.js";
import { fakeAgent, fakeAgents } from "./kit/fake-agent.js";
import { buildTargetRepo, type TaskFixture } from "./kit/target-repo.js";

function createGitWorktree(): { dir: string; baseCommit: string; git: (...args: string[]) => string } {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "turbo-repo-ctx-")));
  const runGit = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  runGit("init", "-q", "-b", "main");
  runGit("config", "user.name", "Turbo Test");
  runGit("config", "user.email", "turbo@test.local");
  writeFileSync(path.join(dir, "README.md"), "# Demo\n");
  writeFileSync(path.join(dir, "AGENTS.md"), "# Agents\n");
  mkdirSync(path.join(dir, "docs", "adr"), { recursive: true });
  writeFileSync(path.join(dir, "docs", "adr", "0001-demo.md"), "# ADR 1\n");
  mkdirSync(path.join(dir, "src"), { recursive: true });
  writeFileSync(path.join(dir, "src", "index.ts"), "export const ok = true;\n");
  runGit("add", "-A");
  runGit("commit", "-q", "-m", "initial commit");
  const baseCommit = runGit("rev-parse", "HEAD");
  return { dir, baseCommit, git: runGit };
}

describe("buildRepoContextSnapshot", () => {
  it("reports branch, base commit, top-level entries, instruction presence, and excludes sensitive or internal folders", async () => {
    const { dir, baseCommit } = createGitWorktree();
    writeFileSync(path.join(dir, ".env"), "SECRET=123\n");
    writeFileSync(path.join(dir, ".env.local"), "TOKEN=abc\n");
    mkdirSync(path.join(dir, ".scratch", "feat"), { recursive: true });
    mkdirSync(path.join(dir, ".agents", "worktrees"), { recursive: true });
    mkdirSync(path.join(dir, ".turbo", "runs"), { recursive: true });
    mkdirSync(path.join(dir, ".sandcastle", "worktrees"), { recursive: true });

    const snapshot = await buildRepoContextSnapshot({
      worktreePath: dir,
      branch: "turbo/feat/01-demo",
      baseBranch: "main",
      baseCommit,
    });

    expect(Buffer.byteLength(snapshot, "utf8")).toBeLessThanOrEqual(2048);
    expect(snapshot).toContain("Branch: turbo/feat/01-demo");
    expect(snapshot).toContain(`Base: main @ ${baseCommit.slice(0, 12)}`);
    expect(snapshot).toContain("docs/");
    expect(snapshot).toContain("src/");
    expect(snapshot).toContain("README.md");
    expect(snapshot).toContain("AGENTS.md");
    expect(snapshot).toMatch(/Instruction files present:.*AGENTS\.md/);
    expect(snapshot).toMatch(/Instruction files present:.*README\.md/);
    expect(snapshot).toMatch(/Instruction files present:.*docs\/adr\//);
    expect(snapshot).toMatch(/Instruction files absent:.*CLAUDE\.md/);
    expect(snapshot).toMatch(/Instruction files absent:.*GLOSSARY\.md/);
    expect(snapshot).toContain("Tools:");
    expect(snapshot).not.toContain("python=not found");
    expect(snapshot).not.toContain("node=not found");
    expect(snapshot).not.toContain(".env");
    expect(snapshot).not.toContain(".scratch");
    expect(snapshot).not.toContain(".agents");
    expect(snapshot).not.toContain(".turbo");
    expect(snapshot).not.toContain(".sandcastle");
    expect(snapshot).not.toContain(".git");
    expect(snapshot).not.toContain("Commits since base:");
    expect(snapshot).not.toContain("Changed files:");
  });

  it("prefers local .venv tool executables when present in the worktree", async () => {
    const { dir, baseCommit } = createGitWorktree();
    const binDir = process.platform === "win32" ? path.join(dir, ".venv", "Scripts") : path.join(dir, ".venv", "bin");
    const ext = process.platform === "win32" ? ".exe" : "";
    mkdirSync(binDir, { recursive: true });
    writeFileSync(path.join(binDir, `python${ext}`), "");
    writeFileSync(path.join(binDir, `ruff${ext}`), "");

    const snapshot = await buildRepoContextSnapshot({
      worktreePath: dir,
      branch: "turbo/feat/01-demo",
      baseBranch: "main",
      baseCommit,
    });

    const expectedPrefix = process.platform === "win32" ? ".venv/Scripts/" : ".venv/bin/";
    expect(snapshot).toContain(`python=${expectedPrefix}python${ext}`);
    expect(snapshot).toContain(`ruff=${expectedPrefix}ruff${ext}`);
  });

  it("includes commits and changed files when includeDiff is true", async () => {
    const { dir, baseCommit, git } = createGitWorktree();
    git("checkout", "-q", "-b", "turbo/feat/01-demo");
    writeFileSync(path.join(dir, "src", "feature.ts"), "export const feature = 1;\n");
    git("add", "-A");
    git("commit", "-q", "-m", "add feature module");
    writeFileSync(path.join(dir, "src", "helper.ts"), "export const helper = 2;\n");
    git("add", "-A");
    git("commit", "-q", "-m", "add helper module");

    const snapshot = await buildRepoContextSnapshot({
      worktreePath: dir,
      branch: "turbo/feat/01-demo",
      baseBranch: "main",
      baseCommit,
      includeDiff: true,
    });

    expect(Buffer.byteLength(snapshot, "utf8")).toBeLessThanOrEqual(2048);
    expect(snapshot).toContain("Commits since base:");
    expect(snapshot).toContain("add feature module");
    expect(snapshot).toContain("add helper module");
    expect(snapshot).toContain("Changed files:");
    expect(snapshot).toContain("src/feature.ts");
    expect(snapshot).toContain("src/helper.ts");
  });

  it("stays strictly at or under 2048 UTF-8 bytes even with 200 changed files and many commits", async () => {
    const { dir, baseCommit, git } = createGitWorktree();
    git("checkout", "-q", "-b", "turbo/feat/02-large");
    mkdirSync(path.join(dir, "src", "many"), { recursive: true });
    for (let i = 0; i < 200; i++) {
      const name = `file-${String(i).padStart(3, "0")}-long-segment-name.ts`;
      writeFileSync(path.join(dir, "src", "many", name), `export const v${i} = ${i};\n`);
    }
    git("add", "-A");
    git("commit", "-q", "-m", "add two hundred generated files for stress testing snapshot cap");
    for (let i = 0; i < 20; i++) {
      writeFileSync(path.join(dir, "src", "many", `extra-${i}.ts`), `export const e${i} = ${i};\n`);
      git("add", "-A");
      git("commit", "-q", "-m", `commit number ${i} with extra descriptive context message for cap testing`);
    }

    const snapshot = await buildRepoContextSnapshot({
      worktreePath: dir,
      branch: "turbo/feat/02-large",
      baseBranch: "main",
      baseCommit,
      includeDiff: true,
    });

    expect(Buffer.byteLength(snapshot, "utf8")).toBeLessThanOrEqual(2048);
    expect(snapshot).toContain("Branch: turbo/feat/02-large");
    expect(snapshot).toMatch(/\(\+\d+ more\)/);
  });
});

describe("repo context prompt wiring", () => {
  const sampleTask = {
    id: "feat/01-demo",
    feature: "feat",
    title: "Demo task",
    status: "ready-for-agent",
    blockedBy: [],
    path: "/tmp/01-demo.md",
    relPath: ".scratch/feat/issues/01-demo.md",
    text: "Do the demo.",
  };

  it("embeds the snapshot block in implementer, fix, reviewer, and orchestrator prompts when provided and omits it when absent", () => {
    const snap = "Branch: turbo/feat/01-demo\nBase: main @ abcdef123456";

    expect(implementerPrompt(sampleTask)).not.toContain("----- REPO CONTEXT -----");
    expect(implementerPrompt(sampleTask, undefined, snap)).toContain("----- REPO CONTEXT -----\nBranch: turbo/feat/01-demo");
    expect(fixPrompt(sampleTask, [], 1, 3, undefined, snap)).toContain("----- REPO CONTEXT -----\nBranch: turbo/feat/01-demo");
    expect(reviewerPrompt(sampleTask, "main", undefined, snap)).toContain("----- REPO CONTEXT -----\nBranch: turbo/feat/01-demo");
    expect(orchestratorPrompt([sampleTask], [sampleTask])).not.toContain("----- REPO CONTEXT -----");
    expect(orchestratorPrompt([sampleTask], [sampleTask], snap)).toContain("----- REPO CONTEXT -----\nBranch: turbo/feat/01-demo");
  });

  it("keeps ADR-0001 static-prefix invariants and shared rules intact across all four prompts", () => {
    const shellPattern = /\$|%\w+%|\||&&|\bgrep\b|\bjq\b|!`/;
    const impl = implementerPrompt(sampleTask, 'python "C:\\turbo\\harness\\cli.py" check');
    const fix = fixPrompt(sampleTask, [], 1, 3, 'python "C:\\turbo\\harness\\cli.py" check');
    const rev = reviewerPrompt(sampleTask, "main", 'python "C:\\turbo\\harness\\cli.py" check');
    const orch = orchestratorPrompt([sampleTask], [sampleTask]);

    for (const [text, marker] of [
      [impl, "----- TASK -----"],
      [fix, "----- GUARDRAIL FINDINGS -----"],
      [rev, "----- TASK -----"],
      [orch, "===== TASK"],
    ] as const) {
      const prefix = text.split(marker)[0]!;
      expect(prefix.replace(/<[^>]*>/g, "")).not.toMatch(shellPattern);
      expect(prefix).toContain("Do not call MCP tools");
    }

    for (const text of [impl, fix, rev]) {
      expect(text).toContain("Do not add code comments");
      expect(text).toContain("Do not look for or edit the task file");
    }
  });

  it("injects repo context into Implementer, Fix, and Reviewer invocations during a real task run", async () => {
    const ready: TaskFixture = {
      feature: "ctx",
      slug: "01-snapshot",
      title: "Snapshot integration",
      status: "ready-for-agent",
      body: "Write a clean file.",
    };
    const repo = buildTargetRepo([ready]);
    const implLog = path.join(realpathSync.native(mkdtempSync(path.join(tmpdir(), "turbo-ctx-impl-"))), "calls.jsonl");
    const revLog = path.join(realpathSync.native(mkdtempSync(path.join(tmpdir(), "turbo-ctx-rev-"))), "calls.jsonl");

    const result = await runTurbo({
      targetRepo: repo.root,
      agents: fakeAgents(
        fakeAgent(({ index }) => ({
          recordTo: implLog,
          ...(index === 0
            ? { writes: { "bad.py": "x = 1  # noqa\n" }, commitMessage: "first attempt" }
            : { writes: { "bad.py": "x = 1\n" }, commitMessage: "fix noqa" }),
        })),
        fakeAgent({ recordTo: revLog }),
      ),
      out: () => {},
      idleTimeoutSeconds: 60,
    });

    expect(result.exitCode).toBe(0);
    const implCalls = readFileSync(implLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { prompt: string });
    const revCalls = readFileSync(revLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { prompt: string });

    expect(implCalls).toHaveLength(2);
    expect(implCalls[0]!.prompt).toContain("----- REPO CONTEXT -----");
    expect(implCalls[0]!.prompt).toContain("Branch: turbo/ctx/01-snapshot");
    expect(implCalls[0]!.prompt).not.toContain("Changed files:");

    expect(implCalls[1]!.prompt).toContain("----- REPO CONTEXT -----");
    expect(implCalls[1]!.prompt).toContain("Commits since base:");
    expect(implCalls[1]!.prompt).toContain("first attempt");
    expect(implCalls[1]!.prompt).toContain("Changed files:");
    expect(implCalls[1]!.prompt).toContain("bad.py");

    expect(revCalls).toHaveLength(1);
    expect(revCalls[0]!.prompt).toContain("----- REPO CONTEXT -----");
    expect(revCalls[0]!.prompt).toContain("Commits since base:");
    expect(revCalls[0]!.prompt).toContain("fix noqa");
    expect(revCalls[0]!.prompt).toContain("Changed files:");
    expect(revCalls[0]!.prompt).toContain("bad.py");
  });
});
