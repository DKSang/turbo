import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { pythonExe, turboRoot } from "../src/guardrail.js";
import { buildTargetRepo, type TargetRepo, type TaskFixture } from "./kit/target-repo.js";

const readyA: TaskFixture = { feature: "greet", slug: "01-add-greeting", title: "Add a greeting", status: "ready-for-agent" };
const readyB: TaskFixture = {
  feature: "greet",
  slug: "02-add-farewell",
  title: "Add a farewell",
  status: "ready-for-agent",
  blockedBy: "01",
};
const staleTask: TaskFixture = { feature: "greet", slug: "05-stale-work", title: "Stale work", status: "in-progress" };

interface ManifestJson {
  schemaVersion: number;
  runId: string | null;
  runDir: string | null;
  manifestPath: string | null;
  repoRoot: string;
  baseBranch: string;
  baseCommit: string;
  baselinePath: string | null;
  baselineCached: boolean;
  stale: { taskId: string }[];
  tasks: {
    taskId: string;
    branch: string;
    resolvedBlockers: string[];
    selfCheckSpecPath: string;
    selfCheckCommand: string;
    policyPath: string;
    denialLog: string;
  }[];
}

function invokePythonHook(
  scriptRel: string,
  policyPath: string,
  payload: unknown,
  denialLog?: string,
): { exitCode: number; stdout: string; stderr: string } {
  const script = path.join(turboRoot(), scriptRel);
  const denialArgs = denialLog ? ["--denial-log", denialLog] : [];
  const args = scriptRel.endsWith("turbo_hook.py")
    ? ["-I", script, "hook", "--policy", policyPath, ...denialArgs]
    : ["-I", script, "--policy", policyPath, ...denialArgs];
  try {
    const stdout = execFileSync(pythonExe(), args, {
      input: JSON.stringify(payload),
      encoding: "utf8",
      env: { ...process.env, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" },
    });
    return { exitCode: 0, stdout, stderr: "" };
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string };
    return { exitCode: err.status ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}

function validateRecordFile(filePath: string): { status: number | null; output: string } {
  const root = turboRoot();
  const res = spawnSync(pythonExe(), [path.join(root, "harness", "validate_run_record.py"), filePath], {
    cwd: root,
    encoding: "utf8",
  });
  return { status: res.status, output: res.stdout + res.stderr };
}

function createWorkerWorktree(repo: TargetRepo, branch: string, baseCommit: string): { worktreePath: string; cleanup: () => void } {
  const parent = realpathSync.native(mkdtempSync(path.join(tmpdir(), "turbo-swarm-wt-")));
  const worktreePath = path.join(parent, "worker");
  repo.git("worktree", "add", "-q", "-b", branch, worktreePath, baseCommit);
  return {
    worktreePath,
    cleanup: () => {
      try {
        repo.git("worktree", "remove", "--force", worktreePath);
      } catch {}
      rmSync(parent, { recursive: true, force: true });
    },
  };
}

function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

async function prepareRepo(repo: TargetRepo): Promise<{ exitCode: number; manifest: ManifestJson }> {
  const lines: string[] = [];
  const exitCode = await runCli(["swarm", "prepare", repo.root], { out: (l) => lines.push(l) });
  return { exitCode, manifest: JSON.parse(lines.join("\n")) as ManifestJson };
}

describe("swarm deterministic CLI bridge (Seam 4)", () => {
  it("prepares a protected run folder with baseline, compact self-check specs, hook policies, stale tasks, and parseable JSON manifest", async () => {
    const repo = buildTargetRepo([readyA, readyB, staleTask]);
    const staleBefore = readFileSync(repo.taskPath("greet", "05-stale-work"), "utf8");
    const lines: string[] = [];

    const code = await runCli(["swarm", "prepare", repo.root], { out: (l) => lines.push(l) });

    expect(code).toBe(0);
    const manifest = JSON.parse(lines.join("\n")) as {
      schemaVersion: number;
      runId: string;
      runDir: string;
      manifestPath: string;
      repoRoot: string;
      baseBranch: string;
      baseCommit: string;
      baselinePath: string;
      baselineCached: boolean;
      stale: { taskId: string }[];
      tasks: {
        taskId: string;
        branch: string;
        resolvedBlockers: string[];
        selfCheckSpecPath: string;
        selfCheckCommand: string;
        policyPath: string;
        denialLog: string;
      }[];
    };

    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.runId).toMatch(/^\d{8}T\d{6}Z$/);
    expect(manifest.repoRoot).toBe(repo.root);
    expect(manifest.baseBranch).toBe("main");
    expect(manifest.baseCommit).toBe(repo.git("rev-parse", "HEAD").trim());
    expect(existsSync(manifest.manifestPath)).toBe(true);
    expect(existsSync(manifest.baselinePath)).toBe(true);
    expect(manifest.baselineCached).toBe(false);
    expect(manifest.stale.map((s) => s.taskId)).toEqual(["greet/05-stale-work"]);
    expect(manifest.tasks.map((t) => t.taskId)).toEqual(["greet/01-add-greeting", "greet/02-add-farewell"]);
    expect(manifest.tasks[0]!.branch).toBe("turbo/greet/01-add-greeting");
    expect(manifest.tasks[1]!.resolvedBlockers).toEqual(["greet/01-add-greeting"]);

    expect(repo.readTask("greet", "01-add-greeting")).toContain("**Status:** in-progress");
    expect(repo.readTask("greet", "02-add-farewell")).toContain("**Status:** in-progress");
    expect(readFileSync(repo.taskPath("greet", "05-stale-work"), "utf8")).toBe(staleBefore);

    const task0 = manifest.tasks[0]!;
    expect(existsSync(task0.selfCheckSpecPath)).toBe(true);
    expect(existsSync(task0.policyPath)).toBe(true);
    expect(existsSync(task0.denialLog)).toBe(true);

    const claudeAllow = invokePythonHook("harness/core/turbo_hook.py", task0.policyPath, {
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: task0.selfCheckCommand },
      cwd: repo.root,
    });
    expect(claudeAllow.exitCode).toBe(0);

    const agyAllow = invokePythonHook("harness/core/agy_hook.py", task0.policyPath, {
      hookEventName: "PreToolUse",
      cwd: repo.root,
      toolCall: { id: "t1", name: "run_command", args: { CommandLine: task0.selfCheckCommand } },
    });
    expect(agyAllow.exitCode).toBe(0);
    expect(JSON.parse(agyAllow.stdout)).toEqual({ decision: "allow" });

    for (const protectedFile of [manifest.manifestPath, manifest.baselinePath, task0.selfCheckSpecPath, task0.policyPath, task0.denialLog]) {
      const claudeTamper = invokePythonHook("harness/core/turbo_hook.py", task0.policyPath, {
        hook_event_name: "PreToolUse",
        tool_name: "Write",
        tool_input: { file_path: protectedFile, content: "{}" },
        cwd: repo.root,
      });
      expect(claudeTamper.exitCode).toBe(2);

      const agyTamper = invokePythonHook("harness/core/agy_hook.py", task0.policyPath, {
        hookEventName: "PreToolUse",
        cwd: repo.root,
        toolCall: { id: "t2", name: "write_file", args: { Path: protectedFile, Content: "{}" } },
      });
      expect(agyTamper.exitCode).toBe(0);
      expect(JSON.parse(agyTamper.stdout).decision).toBe("deny");
    }

    rmSync(repo.root, { recursive: true, force: true });
  });

  it("hits the baseline cache on a second prepare for the same base commit and handles zero ready tasks cleanly", async () => {
    const repo = buildTargetRepo([readyA, staleTask]);
    try {
      const first = await prepareRepo(repo);
      expect(first.exitCode).toBe(0);
      expect(first.manifest.baselineCached).toBe(false);

      const noReady = await prepareRepo(repo);
      expect(noReady.exitCode).toBe(0);
      expect(noReady.manifest.tasks).toEqual([]);
      expect(noReady.manifest.runId).toBeNull();
      expect(noReady.manifest.stale.map((s) => s.taskId)).toContain("greet/05-stale-work");

      writeFileSync(
        repo.taskPath("greet", "01-add-greeting"),
        repo.readTask("greet", "01-add-greeting").replace("**Status:** in-progress", "**Status:** ready-for-agent"),
        "utf8",
      );
      const second = await prepareRepo(repo);
      expect(second.exitCode).toBe(0);
      expect(second.manifest.baselineCached).toBe(true);
    } finally {
      rmSync(repo.root, { recursive: true, force: true });
    }
  });

  it("hands off a clean branch with warm Reviewer-to-Implementer fix commits, summary commit, review findings, hook denials, and schema-valid Task run record", async () => {
    const repo = buildTargetRepo([readyA]);
    const wt = createWorkerWorktree(repo, "swarm-worker-greet-01", repo.git("rev-parse", "HEAD").trim());
    const reviewDir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "turbo-swarm-review-")));
    try {
      const { exitCode: prepCode, manifest } = await prepareRepo(repo);
      expect(prepCode).toBe(0);
      const task = manifest.tasks[0]!;

      writeFileSync(path.join(wt.worktreePath, "greet.py"), "x = 1  # noqa\n", "utf8");
      const selfFailLines: string[] = [];
      const selfFail = await runCli(["self-check", "--spec", task.selfCheckSpecPath, "--worktree", wt.worktreePath], {
        out: (l) => selfFailLines.push(l),
      });
      expect(selfFail).toBe(1);
      expect(selfFailLines.join("\n")).toContain("L2.ESC.BLANKET_SUPPRESSION");

      writeFileSync(path.join(wt.worktreePath, "greet.py"), "greeting = 'hi'\n", "utf8");
      const selfPassOut = execFileSync(
        process.execPath,
        [path.join(turboRoot(), "dist", "src", "bin.js"), "self-check", "--spec", task.selfCheckSpecPath, "--worktree", "."],
        { cwd: wt.worktreePath, encoding: "utf8" },
      );
      expect(selfPassOut).toContain("self-check: PASS");

      gitIn(wt.worktreePath, "add", "greet.py");
      gitIn(wt.worktreePath, "commit", "-q", "-m", "feat: add greeting");
      const firstSha = gitIn(wt.worktreePath, "rev-parse", "HEAD").trim();

      writeFileSync(path.join(wt.worktreePath, "greet.py"), "greeting = 'hi world'\n", "utf8");
      gitIn(wt.worktreePath, "add", "greet.py");
      gitIn(wt.worktreePath, "commit", "-q", "-m", "fix: address reviewer edge case");
      const fixSha = gitIn(wt.worktreePath, "rev-parse", "HEAD").trim();

      invokePythonHook(
        "harness/core/turbo_hook.py",
        task.policyPath,
        {
          hook_event_name: "PreToolUse",
          tool_name: "Write",
          tool_input: { file_path: task.policyPath, content: "{}" },
          cwd: wt.worktreePath,
        },
        task.denialLog,
      );

      const reviewFile = path.join(reviewDir, "review.txt");
      const reviewFindings = [
        { review: "correctness", severity: "important", path: "greet.py", line: 1, message: "support custom name", status: "fixed" },
        { review: "standards-and-spec", severity: "nit", path: "greet.py", line: 2, message: "consider punctuation", status: "open" },
      ];
      writeFileSync(reviewFile, `Looks solid.\n<review-findings>\n${JSON.stringify({ findings: reviewFindings })}\n</review-findings>\n`, "utf8");

      const handoffLines: string[] = [];
      const handoffCode = await runCli(
        [
          "swarm",
          "handoff",
          "--manifest",
          manifest.manifestPath!,
          "--task",
          task.taskId,
          "--worktree",
          wt.worktreePath,
          "--review-file",
          reviewFile,
        ],
        { out: (l) => handoffLines.push(l) },
      );

      expect(handoffCode).toBe(0);
      const handoff = JSON.parse(handoffLines.join("\n")) as {
        outcome: string;
        branch: string;
        handoffCommit: string;
        evidencePath: string;
        newErrors: number;
        hookDenials: number;
        validated: boolean;
      };
      expect(handoff.outcome).toBe("handed-off");
      expect(handoff.branch).toBe("turbo/greet/01-add-greeting");
      expect(handoff.newErrors).toBe(0);
      expect(handoff.hookDenials).toBe(1);
      expect(handoff.validated).toBe(true);

      const tip = repo.git("rev-parse", "turbo/greet/01-add-greeting").trim();
      expect(tip).toBe(handoff.handoffCommit);
      expect(repo.git("show", "--stat", "--format=", tip).trim()).toBe("");
      const commitBody = repo.git("log", "-1", "--format=%B", tip);
      expect(commitBody).toMatch(/^turbo: greet\/01-add-greeting handed off/);
      expect(commitBody).toContain("Outcome: handed-off");
      expect(commitBody).toContain("Guardrail layers passed: turbo");
      expect(commitBody).toContain("Review finding (standards-and-spec) greet.py:2: consider punctuation");

      const subjects = repo.git("log", "--format=%s", `main..turbo/greet/01-add-greeting`).trim().split("\n");
      expect(subjects.slice(1)).toEqual(["fix: address reviewer edge case", "feat: add greeting"]);

      const rootJsonFiles = readdirSync(manifest.runDir!).filter((f) => f.endsWith(".json"));
      expect(rootJsonFiles).toEqual(["greet__01-add-greeting.json"]);
      const record = JSON.parse(readFileSync(handoff.evidencePath, "utf8"));
      expect(record.outcome).toBe("handed-off");
      expect(record.handoff_commit).toBe(tip);
      expect(record.iterations[0].commits).toEqual([firstSha, fixSha]);
      expect(record.review.parsed).toBe(true);
      expect(record.review.counts_by_severity).toEqual({ important: 1, pre_existing: 0, nit: 1 });
      expect(record.hook_denials).toHaveLength(1);

      const validated = validateRecordFile(handoff.evidencePath);
      expect(validated.status).toBe(0);
      expect(validated.output).toContain("OK");

      const taskText = repo.readTask("greet", "01-add-greeting");
      expect(taskText).toContain("**Status:** handed-off");
      expect(taskText).toContain("handed-off on branch turbo/greet/01-add-greeting");
    } finally {
      wt.cleanup();
      rmSync(reviewDir, { recursive: true, force: true });
      rmSync(repo.root, { recursive: true, force: true });
    }
  });

  it("enforces two-layer differential guardrails unconditionally: rejects new repo-layer errors to ready-for-human while keeping the branch and ignores pre-existing baseline errors", async () => {
    const repo = buildTargetRepo([readyA, { feature: "greet", slug: "02-add-farewell", title: "Add a farewell", status: "ready-for-agent" }]);
    const repoHarness = [
      "schema_version: 1",
      "project:",
      "  name: sample-target",
      "extends:",
      "  - builtin:base",
      "layer1_arch:",
      "  banned_patterns:",
      "    - id: REPO.BAN.FOO",
      '      paths: ["**/*.py"]',
      "      regex: 'FORBIDDEN_FOO'",
      '      fix_hint: "Do not use FORBIDDEN_FOO."',
      "",
    ].join("\n");
    writeFileSync(path.join(repo.root, "harness.yaml"), repoHarness, "utf8");
    writeFileSync(path.join(repo.root, "legacy.py"), "x = 1  # noqa\n", "utf8");
    repo.git("add", "harness.yaml", "legacy.py");
    repo.git("commit", "-q", "-m", "add repo harness and pre-existing baseline error");

    const baseCommit = repo.git("rev-parse", "HEAD").trim();
    const wtFail = createWorkerWorktree(repo, "turbo/greet/01-add-greeting", baseCommit);
    const wtPass = createWorkerWorktree(repo, "turbo/greet/02-add-farewell", baseCommit);
    try {
      const { exitCode: prepCode, manifest } = await prepareRepo(repo);
      expect(prepCode).toBe(0);

      writeFileSync(path.join(wtFail.worktreePath, "bad.py"), "FORBIDDEN_FOO = 1\n", "utf8");
      gitIn(wtFail.worktreePath, "add", "bad.py");
      gitIn(wtFail.worktreePath, "commit", "-q", "-m", "feat: violate repo guardrail");
      const workerTip = gitIn(wtFail.worktreePath, "rev-parse", "HEAD").trim();

      const failLines: string[] = [];
      const failCode = await runCli(
        ["swarm", "handoff", "--manifest", manifest.manifestPath!, "--task", "greet/01-add-greeting", "--worktree", wtFail.worktreePath],
        { out: (l) => failLines.push(l) },
      );
      expect(failCode).toBe(2);
      const failResult = JSON.parse(failLines.join("\n")) as {
        outcome: string;
        branch: string;
        evidencePath: string;
        reason: string;
        newErrors: number;
        handoffCommit?: string;
      };
      expect(failResult.outcome).toBe("ready-for-human");
      expect(failResult.handoffCommit).toBeUndefined();
      expect(failResult.newErrors).toBeGreaterThan(0);
      expect(failResult.reason).toContain("REPO.BAN.FOO");

      expect(repo.git("rev-parse", "turbo/greet/01-add-greeting").trim()).toBe(workerTip);
      expect(repo.git("log", "-1", "--format=%s", "turbo/greet/01-add-greeting").trim()).toBe("feat: violate repo guardrail");

      const failRecord = JSON.parse(readFileSync(failResult.evidencePath, "utf8"));
      expect(failRecord.outcome).toBe("ready-for-human");
      expect(failRecord.handoff_commit).toBeUndefined();
      expect(failRecord.guardrail_runs.some((g: { layer: string; new_findings: { rule_id: string }[] }) => g.layer === "repo" && g.new_findings.some((f) => f.rule_id === "REPO.BAN.FOO"))).toBe(true);
      expect(validateRecordFile(failResult.evidencePath).status).toBe(0);
      expect(repo.readTask("greet", "01-add-greeting")).toContain("**Status:** ready-for-human");
      expect(repo.readTask("greet", "01-add-greeting")).toContain("Branch turbo/greet/01-add-greeting kept.");

      writeFileSync(path.join(wtPass.worktreePath, "farewell.py"), "farewell = 'bye'\n", "utf8");
      gitIn(wtPass.worktreePath, "add", "farewell.py");
      gitIn(wtPass.worktreePath, "commit", "-q", "-m", "feat: add clean farewell");

      const passLines: string[] = [];
      const passCode = await runCli(
        ["swarm", "handoff", "--manifest", manifest.manifestPath!, "--task", "greet/02-add-farewell", "--worktree", wtPass.worktreePath],
        { out: (l) => passLines.push(l) },
      );
      expect(passCode).toBe(0);
      const passResult = JSON.parse(passLines.join("\n")) as { outcome: string; evidencePath: string; handoffCommit: string };
      expect(passResult.outcome).toBe("handed-off");
      expect(validateRecordFile(passResult.evidencePath).status).toBe(0);
      const passMsg = repo.git("log", "-1", "--format=%B", passResult.handoffCommit);
      expect(passMsg).toContain("Guardrail layers passed: turbo, repo (no new findings vs base; 2 pre-existing)");
    } finally {
      wtFail.cleanup();
      wtPass.cleanup();
      rmSync(repo.root, { recursive: true, force: true });
    }
  });

  it("rejects dirty working trees and branches with zero commits beyond baseCommit to ready-for-human with valid records", async () => {
    const repo = buildTargetRepo([
      readyA,
      { feature: "greet", slug: "02-no-commits", title: "No commits", status: "ready-for-agent" },
    ]);
    const baseCommit = repo.git("rev-parse", "HEAD").trim();
    const wtDirty = createWorkerWorktree(repo, "turbo/greet/01-add-greeting", baseCommit);
    const wtEmpty = createWorkerWorktree(repo, "turbo/greet/02-no-commits", baseCommit);
    try {
      const { exitCode: prepCode, manifest } = await prepareRepo(repo);
      expect(prepCode).toBe(0);

      writeFileSync(path.join(wtDirty.worktreePath, "committed.txt"), "ok\n", "utf8");
      gitIn(wtDirty.worktreePath, "add", "committed.txt");
      gitIn(wtDirty.worktreePath, "commit", "-q", "-m", "feat: partial work");
      writeFileSync(path.join(wtDirty.worktreePath, "uncommitted.txt"), "draft\n", "utf8");

      const dirtyLines: string[] = [];
      const dirtyCode = await runCli(
        ["swarm", "handoff", "--manifest", manifest.manifestPath!, "--task", "greet/01-add-greeting", "--worktree", wtDirty.worktreePath],
        { out: (l) => dirtyLines.push(l) },
      );
      expect(dirtyCode).toBe(2);
      const dirtyResult = JSON.parse(dirtyLines.join("\n")) as { outcome: string; reason: string; evidencePath: string };
      expect(dirtyResult.outcome).toBe("ready-for-human");
      expect(dirtyResult.reason).toContain("uncommitted changes");
      expect(existsSync(path.join(wtDirty.worktreePath, "uncommitted.txt"))).toBe(true);
      expect(validateRecordFile(dirtyResult.evidencePath).status).toBe(0);
      expect(repo.readTask("greet", "01-add-greeting")).toContain("**Status:** ready-for-human");

      const emptyLines: string[] = [];
      const emptyCode = await runCli(
        ["swarm", "handoff", "--manifest", manifest.manifestPath!, "--task", "greet/02-no-commits", "--worktree", wtEmpty.worktreePath],
        { out: (l) => emptyLines.push(l) },
      );
      expect(emptyCode).toBe(2);
      const emptyResult = JSON.parse(emptyLines.join("\n")) as { outcome: string; reason: string; evidencePath: string };
      expect(emptyResult.outcome).toBe("ready-for-human");
      expect(emptyResult.reason).toContain("no commits");
      expect(validateRecordFile(emptyResult.evidencePath).status).toBe(0);
      expect(repo.readTask("greet", "02-no-commits")).toContain("**Status:** ready-for-human");
    } finally {
      wtDirty.cleanup();
      wtEmpty.cleanup();
      rmSync(repo.root, { recursive: true, force: true });
    }
  });

  it("stages .agents/hooks.json pinned to the worker worktree via stage-hooks, enforces agy_hook.py denials, cleans up on handoff, and records fix_rounds in the Task run record", async () => {
    const customerWs = "99999999-cccc-4ccc-8ccc-999999999999";
    const repo = buildTargetRepo([readyA]);
    const repoHarness = [
      "schema_version: 1",
      "project:",
      "  name: sample-target",
      "extends:",
      "  - builtin:base",
      "turbo:",
      "  customer_workspaces:",
      `    - "${customerWs}"`,
      "",
    ].join("\n");
    writeFileSync(path.join(repo.root, "harness.yaml"), repoHarness, "utf8");
    repo.git("add", "harness.yaml");
    repo.git("commit", "-q", "-m", "add customer workspace config");

    const baseCommit = repo.git("rev-parse", "HEAD").trim();
    const wt = createWorkerWorktree(repo, "swarm-staged-greet-01", baseCommit);
    try {
      const { exitCode: prepCode, manifest } = await prepareRepo(repo);
      expect(prepCode).toBe(0);
      const task = manifest.tasks[0]!;

      const stageLines: string[] = [];
      const stageCode = await runCli(
        [
          "swarm",
          "stage-hooks",
          "--manifest",
          manifest.manifestPath!,
          "--task",
          task.taskId,
          "--worktree",
          wt.worktreePath,
        ],
        { out: (l) => stageLines.push(l) },
      );
      expect(stageCode).toBe(0);
      const staged = JSON.parse(stageLines.join("\n")) as {
        schemaVersion: number;
        runId: string;
        taskId: string;
        worktreePath: string;
        policyPath: string;
        denialLog: string;
        hooksPath: string;
        settingsPath: string;
      };
      expect(staged.schemaVersion).toBe(1);
      expect(staged.taskId).toBe(task.taskId);
      expect(staged.worktreePath).toBe(wt.worktreePath);
      expect(staged.policyPath).toBe(task.policyPath);
      expect(staged.denialLog).toBe(task.denialLog);
      expect(existsSync(staged.hooksPath)).toBe(true);
      expect(existsSync(staged.settingsPath)).toBe(true);
      expect(gitIn(wt.worktreePath, "status", "--porcelain").trim()).toBe("");

      const hooksJson = JSON.parse(readFileSync(staged.hooksPath, "utf8")) as {
        "turbo-safety-gate": { PreToolUse: { hooks: { command: string }[] }[] };
      };
      const stagedCommand = hooksJson["turbo-safety-gate"].PreToolUse[0]!.hooks[0]!.command;
      expect(stagedCommand).toContain("agy_hook.py");
      expect(stagedCommand).toContain(staged.policyPath);
      expect(stagedCommand).toContain(staged.denialLog);

      const allowInWorktree = invokePythonHook(
        "harness/core/agy_hook.py",
        staged.policyPath,
        {
          hookEventName: "PreToolUse",
          cwd: wt.worktreePath,
          toolCall: { id: "a1", name: "write_file", args: { Path: path.join(wt.worktreePath, "greet.py"), Content: "greeting = 'ok'\n" } },
        },
        staged.denialLog,
      );
      expect(allowInWorktree.exitCode).toBe(0);
      expect(JSON.parse(allowInWorktree.stdout)).toEqual({ decision: "allow" });

      const denyOutside = invokePythonHook(
        "harness/core/agy_hook.py",
        staged.policyPath,
        {
          hookEventName: "PreToolUse",
          cwd: wt.worktreePath,
          toolCall: { id: "d1", name: "write_file", args: { Path: path.join(repo.root, "escaped.txt"), Content: "bad\n" } },
        },
        staged.denialLog,
      );
      expect(denyOutside.exitCode).toBe(0);
      expect(JSON.parse(denyOutside.stdout).decision).toBe("deny");
      expect(JSON.parse(denyOutside.stdout).reason).toContain("TURBO.WORKTREE.WRITE_OUTSIDE");

      const denyCustomer = invokePythonHook(
        "harness/core/agy_hook.py",
        staged.policyPath,
        {
          hookEventName: "PreToolUse",
          cwd: wt.worktreePath,
          toolCall: { id: "d2", name: "run_command", args: { CommandLine: `fab ls -w ${customerWs}` } },
        },
        staged.denialLog,
      );
      expect(denyCustomer.exitCode).toBe(0);
      expect(JSON.parse(denyCustomer.stdout).decision).toBe("deny");
      expect(JSON.parse(denyCustomer.stdout).reason).toContain("TURBO.FABRIC.CUSTOMER_WORKSPACE");

      writeFileSync(path.join(wt.worktreePath, "greet.py"), "greeting = 'hi'\n", "utf8");
      gitIn(wt.worktreePath, "add", "greet.py");
      gitIn(wt.worktreePath, "commit", "-q", "-m", "feat: add staged greeting");

      const handoffLines: string[] = [];
      const handoffCode = await runCli(
        [
          "swarm",
          "handoff",
          "--manifest",
          manifest.manifestPath!,
          "--task",
          task.taskId,
          "--worktree",
          wt.worktreePath,
          "--fix-rounds",
          "2",
        ],
        { out: (l) => handoffLines.push(l) },
      );
      expect(handoffCode).toBe(0);
      expect(existsSync(staged.hooksPath)).toBe(false);
      expect(existsSync(path.join(wt.worktreePath, ".agents"))).toBe(false);

      const handoff = JSON.parse(handoffLines.join("\n")) as {
        outcome: string;
        handoffCommit: string;
        evidencePath: string;
        hookDenials: number;
        fixRounds: number;
        validated: boolean;
      };
      expect(handoff.outcome).toBe("handed-off");
      expect(handoff.hookDenials).toBe(2);
      expect(handoff.fixRounds).toBe(2);
      expect(handoff.validated).toBe(true);

      const record = JSON.parse(readFileSync(handoff.evidencePath, "utf8"));
      expect(record.fix_rounds).toBe(2);
      expect(record.hook_denials.map((d: { rule_id: string }) => d.rule_id)).toEqual([
        "TURBO.WORKTREE.WRITE_OUTSIDE",
        "TURBO.FABRIC.CUSTOMER_WORKSPACE",
      ]);

      const commitBody = repo.git("log", "-1", "--format=%B", handoff.handoffCommit);
      expect(commitBody).toContain("Fix rounds: 2 of 3");
      expect(repo.git("ls-tree", "-r", "--name-only", "turbo/greet/01-add-greeting")).not.toContain(".agents/hooks.json");

      const validated = validateRecordFile(handoff.evidencePath);
      expect(validated.status).toBe(0);
      expect(validated.output).toContain("OK");
    } finally {
      wt.cleanup();
      rmSync(repo.root, { recursive: true, force: true });
    }
  });

  it("rejects invalid swarm CLI invocations without mutating tasks and preserves backwards-compatible CLI flags", async () => {
    const repo = buildTargetRepo([readyA]);
    const before = repo.readTask("greet", "01-add-greeting");
    try {
      expect(await runCli(["swarm"], { out: () => {} })).toBe(1);
      expect(await runCli(["swarm", "unknown"], { out: () => {} })).toBe(1);
      expect(await runCli(["swarm", "prepare"], { out: () => {} })).toBe(1);
      expect(await runCli(["swarm", "stage-hooks", "--manifest", "missing.json"], { out: () => {} })).toBe(1);
      expect(
        await runCli(["swarm", "stage-hooks", "--manifest", path.join(repo.root, "missing.json"), "--task", "greet/01-add-greeting", "--worktree", repo.root], {
          out: () => {},
        }),
      ).toBe(1);
      expect(await runCli(["swarm", "handoff", "--manifest", "missing.json"], { out: () => {} })).toBe(1);
      expect(
        await runCli(["swarm", "handoff", "--manifest", path.join(repo.root, "missing.json"), "--task", "greet/01-add-greeting", "--worktree", repo.root], {
          out: () => {},
        }),
      ).toBe(1);
      for (const badRounds of ["-1", "abc", "1.5", ""]) {
        expect(
          await runCli(
            ["swarm", "handoff", "--manifest", "m.json", "--task", "greet/01-add-greeting", "--worktree", repo.root, "--fix-rounds", badRounds],
            { out: () => {} },
          ),
        ).toBe(1);
      }
      expect(repo.readTask("greet", "01-add-greeting")).toBe(before);

      expect(await runCli(["--agent", "unknown", repo.root], { out: () => {} })).toBe(1);
      expect(await runCli(["self-check"], { out: () => {} })).toBe(2);
    } finally {
      rmSync(repo.root, { recursive: true, force: true });
    }
  });
});
