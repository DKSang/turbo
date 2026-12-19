import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { FileRunStore, runCli } from "../../src/index.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

async function git(
  cwd: string,
  args: readonly string[],
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  const { stdout, stderr } = await execFileAsync("git", [...args], { cwd });
  return { stdout: stdout ?? "", stderr: stderr ?? "" };
}

async function initTempFactoryGitRepo(options?: {
  readonly sensitiveGlob?: string;
}): Promise<{
  readonly repoDir: string;
  readonly baseCommit: string;
}> {
  const repoDir = await makeTempDir("turbo-swarm-repo-");
  await git(repoDir, ["init", "-b", "main"]);
  await git(repoDir, ["config", "user.email", "swarm-test@example.com"]);
  await git(repoDir, ["config", "user.name", "Swarm Test"]);

  await mkdir(join(repoDir, "workers", "foreman"), { recursive: true });
  await mkdir(join(repoDir, "workers", "task-worker"), { recursive: true });
  await mkdir(join(repoDir, "workers", "reviewer"), { recursive: true });
  await mkdir(join(repoDir, "runners"), { recursive: true });
  await mkdir(join(repoDir, ".cursor", "hooks"), { recursive: true });
  await mkdir(join(repoDir, "src"), { recursive: true });

  const hookGuardPath = join(repoDir, ".cursor", "hooks", "guard.mjs");
  await writeFile(
    hookGuardPath,
    [
      'import { readFileSync } from "node:fs";',
      'const raw = readFileSync(0, "utf8");',
      "const payload = JSON.parse(raw);",
      'const cmd = typeof payload.command === "string" ? payload.command : "";',
      'if (cmd.includes("rm -rf") || cmd.includes(".env")) {',
      '  process.stdout.write(JSON.stringify({ decision: "deny", reason: "Blocked dangerous command" }) + "\\n");',
      "} else {",
      '  process.stdout.write(JSON.stringify({ decision: "allow" }) + "\\n");',
      "}",
    ].join("\n") + "\n",
    "utf8",
  );

  await writeFile(
    join(repoDir, ".cursor", "hooks", "hooks.json"),
    JSON.stringify(
      {
        version: 1,
        hooks: {
          PreToolUse: [
            {
              type: "command",
              command: "node .cursor/hooks/guard.mjs",
              failClosed: true,
            },
          ],
        },
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );

  await writeFile(
    join(repoDir, "runners", "local-worktree.yaml"),
    [
      'description: "Local worktree runner"',
      "capabilities:",
      "  computerUse: false",
      "platform:",
      '  os: "windows"',
      '  arch: "x86_64"',
    ].join("\n") + "\n",
    "utf8",
  );

  await writeFile(
    join(repoDir, "workers", "foreman", "worker.md"),
    [
      "---",
      'description: "Foreman"',
      'workerRole: "foreman"',
      "---",
      "Coordinate factory work.",
    ].join("\n") + "\n",
    "utf8",
  );

  await writeFile(
    join(repoDir, "workers", "task-worker", "worker.md"),
    [
      "---",
      'description: "Task Worker"',
      'workerRole: "implement"',
      "---",
      "Implement tasks cleanly.",
    ].join("\n") + "\n",
    "utf8",
  );

  await writeFile(
    join(repoDir, "workers", "reviewer", "worker.md"),
    [
      "---",
      'description: "Reviewer"',
      'workerRole: "review"',
      "---",
      "Review diffs strictly.",
    ].join("\n") + "\n",
    "utf8",
  );

  const mergeGateYaml =
    options?.sensitiveGlob !== undefined
      ? [
          "x-turbo-mergeGate:",
          "  enabled: true",
          "  sensitiveGlobs:",
          `    - "${options.sensitiveGlob}"`,
          "  requirePassingChecks: false",
          "  requireBaseBranchHealthy: false",
          "  autoRebase: false",
        ]
      : [];

  await writeFile(
    join(repoDir, "factory.yaml"),
    [
      'schemaVersion: "0.2.0"',
      'name: "swarm-test-factory"',
      "codeForges:",
      '  - "github"',
      "repositories:",
      '  - owner: "acme"',
      '    name: "demo"',
      '    codeForge: "github"',
      "hooks:",
      '  - format: "cursor"',
      '    path: ".cursor/hooks"',
      "    repository:",
      '      owner: "acme"',
      '      name: "demo"',
      '      codeForge: "github"',
      "    strict: true",
      '    onAsk: "deny"',
      "workerDefaults:",
      "  harness:",
      '    type: "claude-code"',
      '    model: "claude-sonnet-4-5"',
      "    auth:",
      '      source: "environment"',
      '  runner: "local-worktree"',
      ...mergeGateYaml,
      "blueprint:",
      '  worker: "foreman"',
      "  start:",
      '    to: "work"',
      "  stages:",
      "    work:",
      '      worker: "task-worker"',
      "      start:",
      '        to: "triage"',
      "      stages:",
      "        triage:",
      '          description: "Triage incoming request"',
      '          worker: "task-worker"',
      "          outputs: |-",
      "            goal: one of answer or change.",
      "            next: for goal change, one of spec or implement.",
      "            findings: Discovery summary.",
      '          prompt: "Triage the request."',
      "          to:",
      '            - stage: "implement"',
      '              when: "next is implement"',
      '            - stage: "end"',
      '              when: "goal is answer"',
      "        implement:",
      '          description: "Implement requested change"',
      '          worker: "task-worker"',
      "          outputs: |-",
      "            review_decision: one of review or skip.",
      "            change: Summary of change.",
      '          prompt: "Implement the change."',
      "          to:",
      '            - stage: "review"',
      '              when: "review_decision is review"',
      '            - stage: "end"',
      '              when: "review_decision is skip"',
      "        review:",
      '          description: "Review implementation diff"',
      '          worker: "reviewer"',
      '          prompt: "Review diff."',
      '          to: "end"',
      '      to: "end"',
    ].join("\n") + "\n",
    "utf8",
  );

  await writeFile(join(repoDir, ".gitignore"), ".scratch/\n.factory-state/\n", "utf8");
  await writeFile(join(repoDir, "src", "app.ts"), "export const version = 1;\n", "utf8");
  await git(repoDir, ["add", "."]);
  await git(repoDir, ["commit", "-m", "initial commit"]);
  const head = await git(repoDir, ["rev-parse", "HEAD"]);
  return { repoDir, baseCommit: head.stdout.trim() };
}

async function runHookCommand(
  command: string,
  cwd: string,
  stdinPayload: Record<string, unknown>,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolveCmd) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("close", (code) => {
      resolveCmd({
        exitCode: code ?? 1,
        stdout,
        stderr,
      });
    });
    child.stdin?.end(JSON.stringify(stdinPayload), "utf8");
  });
}

describe("turbo swarm CLI bridge", () => {
  it("prints swarm help and supports Blueprint --prompt mode with --plan-out", async () => {
    const helpRes = await runCli(["swarm", "prepare", "--help"]);
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain("Usage: turbo swarm prepare");

    const { repoDir, baseCommit } = await initTempFactoryGitRepo();
    const stateDir = await makeTempDir("turbo-swarm-state-");
    const planOut = join(stateDir, "ui", "plan.json");

    const badEntry = await runCli([
      "swarm",
      "prepare",
      repoDir,
      "--prompt",
      "Implement dark mode",
      "--entry-stage",
      "nonexistent-stage",
      "--state-dir",
      stateDir,
      "--json",
    ]);
    expect(badEntry.exitCode).toBe(1);

    const prepRes = await runCli([
      "swarm",
      "prepare",
      repoDir,
      "--prompt",
      "Test native swarm plan",
      "--plan-out",
      planOut,
      "--state-dir",
      stateDir,
      "--json",
    ]);
    expect(prepRes.exitCode).toBe(0);

    const manifest = JSON.parse(prepRes.stdout) as {
      readonly schemaVersion: string;
      readonly mode: string;
      readonly runId: string;
      readonly workItemId: string;
      readonly manifestPath: string;
      readonly baseBranch: string;
      readonly baseCommit: string;
      readonly stages: readonly { readonly name: string; readonly path: string }[];
      readonly blueprintGraph: { readonly nodes: readonly unknown[] };
      readonly planJson: {
        readonly goal: { readonly title: string; readonly line: string };
        readonly tasks: Readonly<Record<string, string>>;
        readonly threads: readonly {
          readonly id: string;
          readonly title: string;
          readonly goal: string;
          readonly tasks: readonly string[];
        }[];
      };
    };

    expect(manifest.schemaVersion).toBe("0.2.0");
    expect(manifest.mode).toBe("blueprint");
    expect(manifest.baseBranch).toBe("main");
    expect(manifest.baseCommit).toBe(baseCommit);
    expect(existsSync(manifest.manifestPath)).toBe(true);
    expect(existsSync(planOut)).toBe(true);
    expect(manifest.stages.map((s) => s.name)).toEqual(
      expect.arrayContaining(["triage", "implement", "review"]),
    );
    expect(manifest.blueprintGraph.nodes.length).toBeGreaterThan(0);

    const plan = JSON.parse(await readFile(planOut, "utf8")) as typeof manifest.planJson;
    const titleWords = plan.goal.title.trim().split(/\s+/);
    const lineWords = plan.goal.line.trim().split(/\s+/);
    expect(titleWords.length).toBeGreaterThanOrEqual(4);
    expect(titleWords.length).toBeLessThanOrEqual(8);
    expect(lineWords.length).toBeLessThanOrEqual(12);
    expect(plan.threads.length).toBeGreaterThanOrEqual(1);
    expect(plan.threads.length).toBeLessThanOrEqual(6);

    const threadedTaskKeys = new Set(plan.threads.flatMap((t) => t.tasks));
    for (const key of Object.keys(plan.tasks)) {
      expect(threadedTaskKeys.has(key)).toBe(true);
    }

    const store = new FileRunStore(stateDir);
    const workItem = await store.getWorkItem(manifest.workItemId);
    expect(workItem?.status).toBe("running");
  });

  it("supports .scratch batch mode reporting stale items, blocking unresolved dependencies, and creating ready tasks", async () => {
    const { repoDir } = await initTempFactoryGitRepo();
    const stateDir = await makeTempDir("turbo-swarm-batch-state-");
    const issuesDir = join(repoDir, ".scratch", "feature-a", "issues");
    await mkdir(issuesDir, { recursive: true });

    const stalePath = join(issuesDir, "01-stale.md");
    await writeFile(
      stalePath,
      [
        "# Stale in-progress item",
        "**Status:** in-progress",
        "**Branch:** feat/stale",
        "Work already started.",
      ].join("\n") + "\n",
      "utf8",
    );

    const blockedPath = join(issuesDir, "02-blocked.md");
    await writeFile(
      blockedPath,
      [
        "# Blocked item",
        "**Status:** ready-for-agent",
        "**Blocked-By:** feature-a/01-stale",
        "Wait for 01-stale.",
      ].join("\n") + "\n",
      "utf8",
    );

    const emptyPrep = await runCli([
      "swarm",
      "prepare",
      repoDir,
      "--state-dir",
      stateDir,
      "--json",
    ]);
    expect(emptyPrep.exitCode).toBe(0);
    const emptyPayload = JSON.parse(emptyPrep.stdout) as {
      readonly schemaVersion: string;
      readonly runId: string | null;
      readonly stale: readonly { readonly taskId: string }[];
      readonly tasks: readonly unknown[];
    };
    expect(emptyPayload.schemaVersion).toBe("0.2.0");
    expect(emptyPayload.runId).toBeNull();
    expect(emptyPayload.stale.map((s) => s.taskId)).toEqual(["feature-a/01-stale"]);
    expect(emptyPayload.tasks).toEqual([]);
    expect(await readFile(stalePath, "utf8")).toContain("**Status:** in-progress");

    const doneDepPath = join(issuesDir, "00-done.md");
    await writeFile(
      doneDepPath,
      ["# Done prereq", "**Status:** handed-off", "Completed."].join("\n") + "\n",
      "utf8",
    );
    const readyPath = join(issuesDir, "03-ready.md");
    await writeFile(
      readyPath,
      [
        "# Add telemetry counter",
        "**Status:** ready-for-agent",
        "**Branch:** feat/telemetry-counter",
        "**Blocked-By:** feature-a/00-done",
        "Implement telemetry counter.",
      ].join("\n") + "\n",
      "utf8",
    );

    const planOut = join(stateDir, "batch-plan.json");
    const batchPrep = await runCli([
      "swarm",
      "prepare",
      repoDir,
      "--plan-out",
      planOut,
      "--state-dir",
      stateDir,
      "--json",
    ]);
    expect(batchPrep.exitCode).toBe(0);
    const batchManifest = JSON.parse(batchPrep.stdout) as {
      readonly runId: string | null;
      readonly stale: readonly { readonly taskId: string }[];
      readonly tasks: readonly {
        readonly taskId: string;
        readonly branch: string;
        readonly workItemId: string;
        readonly resolvedBlockers: readonly string[];
      }[];
      readonly planJson: {
        readonly tasks: Readonly<Record<string, string>>;
        readonly threads: readonly { readonly tasks: readonly string[] }[];
      };
    };

    expect(batchManifest.runId).not.toBeNull();
    expect(batchManifest.stale).toHaveLength(1);
    expect(batchManifest.tasks).toHaveLength(1);
    expect(batchManifest.tasks[0]?.taskId).toBe("feature-a/03-ready");
    expect(batchManifest.tasks[0]?.branch).toBe("feat/telemetry-counter");
    expect(batchManifest.tasks[0]?.resolvedBlockers).toEqual(["feature-a/00-done"]);
    expect(batchManifest.planJson.tasks["reviewer"]).toBeDefined();
    expect(existsSync(planOut)).toBe(true);

    const store = new FileRunStore(stateDir);
    const wi = await store.getWorkItem(batchManifest.tasks[0]!.workItemId);
    expect(wi?.status).toBe("running");
  });

  it("stages live executable PreToolUse hooks and validates stage outputs and transitions", async () => {
    const { repoDir, baseCommit } = await initTempFactoryGitRepo();
    const stateDir = await makeTempDir("turbo-swarm-hooks-state-");
    const worktreeDir = join(await makeTempDir("turbo-swarm-wt-"), "wt1");
    await git(repoDir, ["worktree", "add", "-b", "swarm/task-hooks", worktreeDir, baseCommit]);

    const prepRes = await runCli([
      "swarm",
      "prepare",
      repoDir,
      "--prompt",
      "Test hook staging and stage checks",
      "--state-dir",
      stateDir,
      "--json",
    ]);
    expect(prepRes.exitCode).toBe(0);
    const manifest = JSON.parse(prepRes.stdout) as {
      readonly manifestPath: string;
      readonly workItemId: string;
    };

    const stageHooksRes = await runCli([
      "swarm",
      "stage-hooks",
      "--factory",
      repoDir,
      "--manifest",
      manifest.manifestPath,
      "--worktree",
      worktreeDir,
      "--state-dir",
      stateDir,
      "--json",
    ]);
    expect(stageHooksRes.exitCode).toBe(0);

    const gitStatusAfterStage = await git(worktreeDir, ["status", "--porcelain"]);
    expect(gitStatusAfterStage.stdout.trim()).toBe("");

    const hooksJson = JSON.parse(
      await readFile(join(worktreeDir, ".agents", "hooks.json"), "utf8"),
    ) as {
      readonly "open-factory-hooks": {
        readonly PreToolUse: readonly {
          readonly hooks: readonly { readonly command: string }[];
        }[];
      };
    };
    const hookCmd = hooksJson["open-factory-hooks"]?.PreToolUse[0]?.hooks[0]?.command;
    expect(hookCmd).toBeDefined();

    const allowRes = await runHookCommand(hookCmd!, worktreeDir, {
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
      cwd: worktreeDir,
    });
    expect(allowRes.exitCode).toBe(0);
    expect(JSON.parse(allowRes.stdout)).toEqual({ decision: "allow" });

    const denyGuardRes = await runHookCommand(hookCmd!, worktreeDir, {
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "rm -rf /tmp/x" },
      cwd: worktreeDir,
    });
    expect(denyGuardRes.exitCode).toBe(0);
    expect(JSON.parse(denyGuardRes.stdout)).toMatchObject({ decision: "deny" });

    const denyMcpRes = await runHookCommand(hookCmd!, worktreeDir, {
      hook_event_name: "PreToolUse",
      tool_name: "mcp__github__create_issue",
      cwd: worktreeDir,
    });
    expect(denyMcpRes.exitCode).toBe(0);
    expect(JSON.parse(denyMcpRes.stdout)).toMatchObject({ decision: "deny" });

    const checkPass = await runCli([
      "swarm",
      "check-stage",
      "--factory",
      repoDir,
      "--state-dir",
      stateDir,
      "--stage",
      "work.triage",
      "--outputs",
      '{"goal":"change","next":"implement","findings":"Located root cause"}',
      "--next-stage",
      "implement",
      "--worktree",
      worktreeDir,
      "--work-item",
      manifest.workItemId,
      "--verify-cmd",
      "node -e \"process.exit(0)\"",
      "--json",
    ]);
    expect(checkPass.exitCode).toBe(0);
    expect(JSON.parse(checkPass.stdout)).toMatchObject({
      valid: true,
      stagePath: "work.triage",
    });

    const store = new FileRunStore(stateDir);
    const events = await store.listEvents(manifest.workItemId);
    expect(events.some((e) => e.type === "stage_checked")).toBe(true);

    const checkBadEnum = await runCli([
      "swarm",
      "check-stage",
      "--factory",
      repoDir,
      "--state-dir",
      stateDir,
      "--stage",
      "triage",
      "--outputs",
      '{"goal":"bogus","findings":"x"}',
      "--json",
    ]);
    expect(checkBadEnum.exitCode).toBe(1);

    const checkMissingRequired = await runCli([
      "swarm",
      "check-stage",
      "--factory",
      repoDir,
      "--state-dir",
      stateDir,
      "--stage",
      "triage",
      "--outputs",
      '{"goal":"answer"}',
      "--json",
    ]);
    expect(checkMissingRequired.exitCode).toBe(1);

    const checkBadTransition = await runCli([
      "swarm",
      "check-stage",
      "--factory",
      repoDir,
      "--state-dir",
      stateDir,
      "--stage",
      "triage",
      "--outputs",
      '{"goal":"answer","findings":"done"}',
      "--next-stage",
      "review",
      "--json",
    ]);
    expect(checkBadTransition.exitCode).toBe(1);

    const checkBadVerify = await runCli([
      "swarm",
      "check-stage",
      "--factory",
      repoDir,
      "--state-dir",
      stateDir,
      "--stage",
      "triage",
      "--outputs",
      '{"goal":"answer","findings":"done"}',
      "--worktree",
      worktreeDir,
      "--verify-cmd",
      "node -e \"process.exit(1)\"",
      "--json",
    ]);
    expect(checkBadVerify.exitCode).toBe(1);
  });

  it("handoff unstages hooks cleanly, records diff in FileRunStore, evaluates sensitive globs, syncs local branch, and fails closed with exit 2 on unfixed important findings", async () => {
    const { repoDir, baseCommit } = await initTempFactoryGitRepo({
      sensitiveGlob: "src/**",
    });
    const stateDir = await makeTempDir("turbo-swarm-handoff-state-");
    const issuesDir = join(repoDir, ".scratch", "demo", "issues");
    await mkdir(issuesDir, { recursive: true });
    const issueFile = join(issuesDir, "01-feature.md");
    await writeFile(
      issueFile,
      [
        "# Update src/app.ts",
        "**Status:** ready-for-agent",
        "**Branch:** feat/app-v2",
        "Bump version in src/app.ts.",
      ].join("\n") + "\n",
      "utf8",
    );
    const committedBase = baseCommit;

    const prepRes = await runCli([
      "swarm",
      "prepare",
      repoDir,
      "--state-dir",
      stateDir,
      "--json",
    ]);
    expect(prepRes.exitCode).toBe(0);
    const manifest = JSON.parse(prepRes.stdout) as {
      readonly manifestPath: string;
      readonly tasks: readonly {
        readonly taskId: string;
        readonly branch: string;
        readonly workItemId: string;
      }[];
    };
    const task = manifest.tasks[0]!;

    const worktreeDir = join(await makeTempDir("turbo-swarm-handoff-wt-"), "wt");
    await git(repoDir, ["worktree", "add", "-b", "swarm/tmp-wt", worktreeDir, committedBase]);

    const stageRes = await runCli([
      "swarm",
      "stage-hooks",
      "--factory",
      repoDir,
      "--manifest",
      manifest.manifestPath,
      "--task",
      task.taskId,
      "--worktree",
      worktreeDir,
      "--state-dir",
      stateDir,
      "--json",
    ]);
    expect(stageRes.exitCode).toBe(0);

    const hooksJsonPath = join(worktreeDir, ".agents", "hooks.json");
    const stagedHooks = JSON.parse(await readFile(hooksJsonPath, "utf8")) as Record<
      string,
      unknown
    >;
    stagedHooks["sibling-plugin"] = { PreToolUse: [] };
    await writeFile(hooksJsonPath, JSON.stringify(stagedHooks, null, 2) + "\n", "utf8");

    await writeFile(join(worktreeDir, "src", "app.ts"), "export const version = 2;\n", "utf8");
    await git(worktreeDir, ["add", "src/app.ts"]);
    await git(worktreeDir, ["commit", "-m", "bump version to 2"]);

    const failReviewFile = join(stateDir, "fail-review.txt");
    await writeFile(
      failReviewFile,
      [
        "Notes",
        "<review-findings>",
        JSON.stringify({
          findings: [
            {
              review: "correctness",
              severity: "important",
              path: "src/app.ts",
              line: 1,
              message: "Missing export JSDoc",
              status: "open",
            },
          ],
        }),
        "</review-findings>",
      ].join("\n"),
      "utf8",
    );

    const failHandoff = await runCli([
      "swarm",
      "handoff",
      "--factory",
      repoDir,
      "--manifest",
      manifest.manifestPath,
      "--task",
      task.taskId,
      "--worktree",
      worktreeDir,
      "--review-file",
      failReviewFile,
      "--fix-rounds",
      "1",
      "--state-dir",
      stateDir,
      "--json",
    ]);
    expect(failHandoff.exitCode).toBe(2);
    const failPayload = JSON.parse(failHandoff.stdout) as {
      readonly outcome: string;
      readonly openGateId: string;
      readonly requiresHumanApproval: boolean;
      readonly runId: string;
    };
    expect(failPayload.outcome).toBe("ready-for-human");
    expect(failPayload.requiresHumanApproval).toBe(true);
    expect(failPayload.openGateId).toBeDefined();
    expect(await readFile(issueFile, "utf8")).toContain("**Status:** ready-for-human");

    const remainingHooks = JSON.parse(await readFile(hooksJsonPath, "utf8")) as Record<
      string,
      unknown
    >;
    expect(remainingHooks["open-factory-hooks"]).toBeUndefined();
    expect(remainingHooks["sibling-plugin"]).toBeDefined();

    const store = new FileRunStore(stateDir);
    const pausedItem = await store.getWorkItem(task.workItemId);
    expect(pausedItem?.status).toBe("waiting_human");
    expect(pausedItem?.openGateId).toBe(failPayload.openGateId);
    const savedDiff = await store.getRunDiff(task.workItemId, failPayload.runId);
    expect(savedDiff).toContain("export const version = 2;");

    const passReviewFile = join(stateDir, "pass-review.txt");
    await writeFile(
      passReviewFile,
      [
        "<review-findings>",
        JSON.stringify({
          findings: [
            {
              review: "correctness",
              severity: "important",
              path: "src/app.ts",
              line: 1,
              message: "Missing export JSDoc",
              status: "fixed",
            },
          ],
        }),
        "</review-findings>",
      ].join("\n"),
      "utf8",
    );

    const passHandoff = await runCli([
      "swarm",
      "handoff",
      "--factory",
      repoDir,
      "--manifest",
      manifest.manifestPath,
      "--task",
      task.taskId,
      "--worktree",
      worktreeDir,
      "--review-file",
      passReviewFile,
      "--fix-rounds",
      "1",
      "--verify-cmd",
      "node -e \"process.exit(0)\"",
      "--state-dir",
      stateDir,
      "--json",
    ]);
    expect(passHandoff.exitCode).toBe(0);
    const passPayload = JSON.parse(passHandoff.stdout) as {
      readonly outcome: string;
      readonly branch: string;
      readonly headSha: string;
      readonly requiresHumanApproval: boolean;
    };
    expect(passPayload.outcome).toBe("handed-off");
    expect(passPayload.branch).toBe("feat/app-v2");
    expect(passPayload.requiresHumanApproval).toBe(true);
    expect(await readFile(issueFile, "utf8")).toContain("**Status:** handed-off");

    const completedItem = await store.getWorkItem(task.workItemId);
    expect(completedItem?.status).toBe("completed");

    const syncedBranchSha = (
      await git(repoDir, ["rev-parse", "refs/heads/feat/app-v2"])
    ).stdout.trim();
    expect(syncedBranchSha).toBe(passPayload.headSha);

    const repoBranch = (
      await git(repoDir, ["rev-parse", "--abbrev-ref", "HEAD"])
    ).stdout.trim();
    expect(repoBranch).toBe("main");
    const repoStatus = (await git(repoDir, ["status", "--porcelain"])).stdout.trim();
    expect(repoStatus).toBe("");
    expect(baseCommit).not.toBe(passPayload.headSha);

    const cleanWtDir = join(await makeTempDir("turbo-swarm-clean-wt-"), "wt2");
    await git(repoDir, ["worktree", "add", "-b", "swarm/clean-wt", cleanWtDir, committedBase]);
    const stageCleanRes = await runCli([
      "swarm",
      "stage-hooks",
      "--factory",
      repoDir,
      "--worktree",
      cleanWtDir,
      "--state-dir",
      stateDir,
      "--json",
    ]);
    expect(stageCleanRes.exitCode).toBe(0);
    expect(existsSync(join(cleanWtDir, ".agents", "hooks.json"))).toBe(true);

    await writeFile(join(cleanWtDir, "README.md"), "clean wt\n", "utf8");
    await git(cleanWtDir, ["add", "README.md"]);
    await git(cleanWtDir, ["commit", "-m", "clean wt commit"]);

    const cleanHandoff = await runCli([
      "swarm",
      "handoff",
      "--factory",
      repoDir,
      "--target-repo",
      repoDir,
      "--worktree",
      cleanWtDir,
      "--branch",
      "feat/clean-wt",
      "--base-commit",
      committedBase,
      "--state-dir",
      stateDir,
      "--json",
    ]);
    expect(cleanHandoff.exitCode).toBe(0);
    expect(existsSync(join(cleanWtDir, ".agents", "hooks.json"))).toBe(false);
    expect(existsSync(join(cleanWtDir, ".agents"))).toBe(false);
    expect((await git(cleanWtDir, ["status", "--porcelain"])).stdout.trim()).toBe("");
  });
});
