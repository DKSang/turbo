import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { changeSummaryInWorkingTree, pythonExe, runBaseline, turboRoot } from "../src/guardrail.js";
import { installSafetyHooks } from "../src/hooks.js";
import { formatSelfCheckCommand, runSelfCheck, writeSelfCheckSpec } from "../src/self-check.js";
import { runTurbo } from "../src/turbo.js";
import { fakeAgent, fakeAgents } from "./kit/fake-agent.js";
import { buildTargetRepo, type TaskFixture } from "./kit/target-repo.js";

const ready: TaskFixture = { feature: "greet", slug: "01-add-greeting", title: "Add a greeting", status: "ready-for-agent" };

function invokePythonHook(scriptRel: string, policyPath: string, payload: unknown): { exitCode: number; stdout: string; stderr: string } {
  const script = path.join(turboRoot(), scriptRel);
  const args = scriptRel.endsWith("turbo_hook.py")
    ? ["-I", script, "hook", "--policy", policyPath]
    : ["-I", script, "--policy", policyPath];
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

describe("read-only self-check command (ticket 09)", () => {
  it("checks uncommitted working-tree files, stays strictly read-only, and hooks allow running it while blocking tampering", async () => {
    const repo = buildTargetRepo([ready]);
    const runDir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "turbo-self-check-run-")));
    try {
      const baseCommit = repo.git("rev-parse", "HEAD").trim();
      const baselines = await runBaseline(repo.root, { repoRoot: repo.root });
      const session = await installSafetyHooks({
        repoRoot: repo.root,
        worktreePath: repo.root,
        runDir,
        taskId: "greet/01-add-greeting",
      });
      const specPath = writeSelfCheckSpec(runDir, "greet/01-add-greeting", {
        schema_version: 1,
        repoRoot: repo.root,
        worktreePath: repo.root,
        baseCommit,
        baselines,
      });
      const specBefore = readFileSync(specPath, "utf8");
      const cmd = formatSelfCheckCommand(specPath);

      const claudeAllow = invokePythonHook("harness/core/turbo_hook.py", session.policyPath, {
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: cmd },
        cwd: repo.root,
      });
      expect(claudeAllow.exitCode).toBe(0);

      const agyAllow = invokePythonHook("harness/core/agy_hook.py", session.policyPath, {
        hookEventName: "PreToolUse",
        cwd: repo.root,
        toolCall: { id: "t1", name: "run_command", args: { CommandLine: cmd } },
      });
      expect(agyAllow.exitCode).toBe(0);
      expect(JSON.parse(agyAllow.stdout)).toEqual({ decision: "allow" });

      const claudeTamper = invokePythonHook("harness/core/turbo_hook.py", session.policyPath, {
        hook_event_name: "PreToolUse",
        tool_name: "Write",
        tool_input: { file_path: specPath, content: "{}" },
        cwd: repo.root,
      });
      expect(claudeTamper.exitCode).toBe(2);
      expect(claudeTamper.stderr).toContain("TURBO.TAMPER.ENGINE");

      const agyTamper = invokePythonHook("harness/core/agy_hook.py", session.policyPath, {
        hookEventName: "PreToolUse",
        cwd: repo.root,
        toolCall: { id: "t2", name: "write_file", args: { Path: specPath, Content: "{}" } },
      });
      expect(agyTamper.exitCode).toBe(0);
      expect(JSON.parse(agyTamper.stdout).decision).toBe("deny");
      expect(JSON.parse(agyTamper.stdout).reason).toContain("TURBO.TAMPER.ENGINE");

      writeFileSync(path.join(repo.root, "draft.py"), "x = 1  # noqa\n", "utf8");
      const failLines: string[] = [];
      const failCode = await runCli(["self-check", "--spec", specPath], { out: (l) => failLines.push(l) });
      expect(failCode).toBe(1);
      expect(failLines.join("\n")).toContain("self-check: FAIL");
      expect(failLines.join("\n")).toContain("L2.ESC.BLANKET_SUPPRESSION");
      expect(failLines.join("\n")).toContain("Fix hint:");

      writeFileSync(path.join(repo.root, "draft.py"), "x = 1\n", "utf8");
      const passLines: string[] = [];
      const passOutcome = await runSelfCheck(specPath, { out: (l) => passLines.push(l) });
      expect(passOutcome.exitCode).toBe(0);
      expect(passLines.join("\n")).toContain("self-check: PASS");

      expect(readFileSync(specPath, "utf8")).toBe(specBefore);
      expect(existsSync(path.join(repo.root, ".turbo", "cache"))).toBe(false);
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  });

  it("seam test: an Implementer that runs self-check from its prompt and fixes what it reports passes the first gate with zero fix rounds", async () => {
    const repo = buildTargetRepo([ready]);
    const selfCheckInvocations: number[] = [];

    const fixingImplementer = fakeAgent(({ prompt }) => {
      const match = prompt.match(/self-check --spec "([^"]+)"/);
      expect(match).not.toBeNull();
      const specPath = match![1]!;
      const cwd = (JSON.parse(readFileSync(specPath, "utf8")) as { worktreePath: string }).worktreePath;
      const binPath = path.join(turboRoot(), "dist", "src", "bin.js");
      const filePath = path.join(cwd, "feature.py");

      writeFileSync(filePath, "value = 1  # noqa\n", "utf8");
      let firstExit = 0;
      let firstOut = "";
      try {
        firstOut = execFileSync(process.execPath, [binPath, "self-check", "--spec", specPath], { cwd, encoding: "utf8" });
      } catch (e) {
        const err = e as { status?: number; stdout?: string };
        firstExit = err.status ?? 1;
        firstOut = err.stdout ?? "";
      }
      selfCheckInvocations.push(firstExit);
      expect(firstExit).toBe(1);
      expect(firstOut).toContain("L2.ESC.BLANKET_SUPPRESSION");

      writeFileSync(filePath, "value = 1\n", "utf8");
      const secondOut = execFileSync(process.execPath, [binPath, "self-check", "--spec", specPath], { cwd, encoding: "utf8" });
      selfCheckInvocations.push(0);
      expect(secondOut).toContain("self-check: PASS");

      return { writes: { "feature.py": "value = 1\n" }, commitMessage: "feat: add clean feature after self-check" };
    });

    const result = await runTurbo({
      targetRepo: repo.root,
      agents: fakeAgents(fixingImplementer),
      out: () => {},
      idleTimeoutSeconds: 60,
    });

    expect(result.exitCode).toBe(0);
    expect(selfCheckInvocations).toEqual([1, 0]);
    const runsDir = path.join(repo.root, ".turbo", "runs");
    const runDir = path.join(runsDir, readdirSync(runsDir)[0]!);
    const recordFile = readdirSync(runDir).find((f) => f.endsWith(".json"))!;
    const record = JSON.parse(readFileSync(path.join(runDir, recordFile), "utf8"));
    expect(record.outcome).toBe("handed-off");
    expect(record.fix_rounds).toBe(0);
    expect(record.iterations.map((i: { role: string }) => i.role)).toEqual(["implementer", "reviewer"]);
    expect(record.guardrail_runs.every((g: { new_errors: number }) => g.new_errors === 0)).toBe(true);
    const validateOut = execFileSync(pythonExe(), [path.join(turboRoot(), "harness", "validate_run_record.py"), path.join(runDir, recordFile)], {
      encoding: "utf8",
    });
    expect(validateOut).toContain("OK");
  });

  it("writes compact self-check specs keeping only unwaived baseline error keys and classifies added vs modified vs deleted files", async () => {
    const repo = buildTargetRepo([ready]);
    const runDir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "turbo-compact-spec-")));
    try {
      const baseCommit = repo.git("rev-parse", "HEAD").trim();
      const specPath = writeSelfCheckSpec(runDir, "greet/01-add-greeting", {
        schema_version: 1,
        repoRoot: repo.root,
        worktreePath: repo.root,
        baseCommit,
        baselines: [
          {
            ran_at: "2026-12-16T00:00:00.000Z",
            result: {
              layer: "turbo",
              status: "fail",
              exit_code: 1,
              findings: [
                { rule_id: "R1", severity: "error", path: "a.py", line: 10, message: "bad", fix_hint: "long hint", invariant: "inv", waived_by: null },
                { rule_id: "R2", severity: "error", path: "b.py", message: "waived", fix_hint: "hint", waived_by: "EXC-1" },
                { rule_id: "R3", severity: "warn", path: "c.py", message: "warn only", fix_hint: "hint" },
              ],
            },
          },
        ],
      });
      const raw = readFileSync(specPath, "utf8");
      expect(raw.trim().split("\n")).toHaveLength(1);
      const parsed = JSON.parse(raw) as { baselines: { result: { findings: { rule_id: string; fix_hint: string }[] } }[] };
      expect(parsed.baselines[0]!.result.findings).toEqual([{ rule_id: "R1", severity: "error", path: "a.py", message: "bad", fix_hint: "" }]);

      writeFileSync(path.join(repo.root, "new-doc.md"), "# New\n", "utf8");
      repo.git("add", "new-doc.md");
      repo.git("commit", "-q", "-m", "add new doc");
      writeFileSync(path.join(repo.root, "new-doc.md"), "# New edited\n", "utf8");
      const addedOnly = await changeSummaryInWorkingTree(repo.root, baseCommit);
      expect(addedOnly).toEqual({ files: ["new-doc.md"], modifiedExisting: [], deleted: [] });
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  });
});
