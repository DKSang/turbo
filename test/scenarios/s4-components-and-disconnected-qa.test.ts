import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  DefaultAutomationRouter,
  DefaultBlueprintEngine,
  DefaultCronScheduler,
  DefaultHarnessRegistry,
  DefaultHookEngine,
  DefaultRunnerManager,
  FactoryCompiler,
  FileRunStore,
  type CompiledFactory,
  type InboundEvent,
} from "../../src/index.js";

const execFileAsync = promisify(execFile);
const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "..", "..");
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], { cwd });
  return stdout.trim();
}

async function writeTree(
  rootDir: string,
  files: Readonly<Record<string, string>>,
): Promise<void> {
  for (const [relPath, content] of Object.entries(files)) {
    const abs = join(rootDir, relPath);
    await mkdir(join(abs, ".."), { recursive: true });
    await writeFile(abs, content, "utf8");
  }
}

function attachLocalRepo(factory: CompiledFactory, localPath: string): CompiledFactory {
  return {
    ...factory,
    repositories: factory.repositories.map((repo) => ({ ...repo, localPath })),
  };
}

async function createS4ExtendsStandin(
  dir: string,
  traceFile: string,
): Promise<string> {
  const scriptPath = join(dir, "standin-s4-extends.mjs");
  const source = `
import { appendFileSync } from "node:fs";

const TRACE_FILE = ${JSON.stringify(traceFile)};

let rawStdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  rawStdin += chunk;
});
process.stdin.on("end", () => {
  const args = process.argv.slice(2);
  const modelIdx = args.indexOf("--model");
  const model = modelIdx >= 0 ? (args[modelIdx + 1] ?? "") : "";
  const sysIdx = args.indexOf("--append-system-prompt");
  const systemPrompt = sysIdx >= 0 ? (args[sysIdx + 1] ?? "") : "";
  const resumeIdx = args.indexOf("--resume");
  const resumedId = resumeIdx >= 0 ? args[resumeIdx + 1] : undefined;
  const sessionId = resumedId ?? ("s4-ext-" + Math.random().toString(36).slice(2, 10));

  let stage = "routing";
  const stageMatch = /Stage "([^"]+)" Instructions:/.exec(rawStdin);
  if (stageMatch && stageMatch[1]) {
    stage = stageMatch[1];
  }

  appendFileSync(
    TRACE_FILE,
    JSON.stringify({
      stage,
      model,
      systemPrompt,
      prompt: rawStdin,
    }) + "\\n",
    "utf8",
  );

  let outputText = "Done.";
  if (rawStdin.includes("Select next stage for blueprint start")) {
    outputText = '<factory-transition>{"toStage":"work","summary":"Route to work"}</factory-transition>';
  } else if (rawStdin.includes('Select next stage for scope "work" start')) {
    outputText = '<factory-transition>{"toStage":"triage","summary":"Start in triage"}</factory-transition>';
  } else if (rawStdin.includes('Select next stage for stage "work"')) {
    outputText = '<factory-transition>{"toStage":"end","summary":"Work scope completed"}</factory-transition>';
  } else if (stage === "triage") {
    outputText = '<factory-transition>{"toStage":"implement","summary":"Proceed to implement","outputs":{"goal":"change","next":"implement"}}</factory-transition>';
  } else if (stage === "implement") {
    outputText = '<factory-transition>{"toStage":"review","summary":"Implemented with custom instructions","outputs":{"security_surface":"none","review_decision":"review"}}</factory-transition>';
  } else if (stage === "review") {
    outputText = '<factory-transition>{"toStage":"end","summary":"Review accepted","outputs":{"verdict":"accepted"}}</factory-transition>';
  }

  process.stdout.write(
    JSON.stringify({ type: "system", subtype: "init", session_id: sessionId }) + "\\n",
  );
  process.stdout.write(
    JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "text", text: outputText }] },
    }) + "\\n",
  );
  process.stdout.write(
    JSON.stringify({
      type: "result",
      subtype: "success",
      result: outputText,
      usage: { input_tokens: 90, output_tokens: 30, total_cost_usd: 0.0015 },
    }) + "\\n",
  );
});
`;
  await writeFile(scriptPath, source, "utf8");
  return scriptPath;
}

async function createS4QaLoopStandin(
  dir: string,
  traceFile: string,
): Promise<string> {
  const scriptPath = join(dir, "standin-s4-qa.mjs");
  const source = `
import { execFileSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const TRACE_FILE = ${JSON.stringify(traceFile)};

function git(args) {
  return execFileSync("git", args, {
    cwd: process.cwd(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

let rawStdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  rawStdin += chunk;
});
process.stdin.on("end", () => {
  const args = process.argv.slice(2);
  const resumeIdx = args.indexOf("--resume");
  const resumedId = resumeIdx >= 0 ? args[resumeIdx + 1] : undefined;
  const sessionId = resumedId ?? ("s4-qa-" + Math.random().toString(36).slice(2, 10));

  let stage = "unknown";
  const stageMatch = /Stage "([^"]+)" Instructions:/.exec(rawStdin);
  if (stageMatch && stageMatch[1]) {
    stage = stageMatch[1];
  } else if (rawStdin.includes('Select next stage for scope "work" start')) {
    stage = "work-start";
  }

  appendFileSync(
    TRACE_FILE,
    JSON.stringify({
      stage,
      cwd: process.cwd(),
      sessionId,
      resumeSession: resumedId !== undefined,
    }) + "\\n",
    "utf8",
  );

  let outputText = "Done.";
  if (stage === "qa_staging") {
    let testPassed = true;
    let failureDetail = "";
    try {
      execFileSync(process.execPath, ["test/calculator.test.mjs"], {
        cwd: process.cwd(),
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      testPassed = false;
      failureDetail = err instanceof Error ? err.message : String(err);
    }

    outputText = '<factory-transition>' + JSON.stringify({
      toStage: "end",
      summary: testPassed ? "QA staging passed" : "QA staging uncovered regression in calculator.multiply",
      outputs: {
        status: testPassed ? "pass" : "fail",
        artifact: {
          kind: "FILE",
          title: "QA Staging Regression Report",
          path: "test/calculator.test.mjs",
          metadata: {
            regressionDetected: !testPassed,
            failingTest: "test/calculator.test.mjs",
            detail: failureDetail.slice(0, 300),
          },
        },
      },
    }) + "</factory-transition>";
  } else if (stage === "work-start") {
    outputText = '<factory-transition>{"toStage":"triage","summary":"Start regression fix triage"}</factory-transition>';
  } else if (stage === "triage") {
    outputText = '<factory-transition>{"toStage":"implement","summary":"Confirmed multiply uses + instead of *","outputs":{"goal":"change","next":"implement"}}</factory-transition>';
  } else if (stage === "implement") {
    writeFileSync(
      join(process.cwd(), "src", "calculator.mjs"),
      "export function multiply(a, b) {\\n  return a * b;\\n}\\n",
      "utf8",
    );
    execFileSync(process.execPath, ["test/calculator.test.mjs"], {
      cwd: process.cwd(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    git(["add", "src/calculator.mjs"]);
    git(["commit", "-m", "fix(calculator): multiply operands instead of adding"]);
    outputText = '<factory-transition>{"toStage":"review","summary":"Fixed multiply bug and verified test passes","outputs":{"review_decision":"review"}}</factory-transition>';
  } else if (stage === "review") {
    const diffOut = git(["diff", "main...HEAD"]);
    outputText = '<factory-transition>' + JSON.stringify({
      toStage: "end",
      summary: "Verified fix diff cleanly (" + diffOut.length + " bytes)",
      outputs: { verdict: "accepted" },
    }) + "</factory-transition>";
  }

  process.stdout.write(
    JSON.stringify({ type: "system", subtype: "init", session_id: sessionId }) + "\\n",
  );
  process.stdout.write(
    JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "text", text: outputText }] },
    }) + "\\n",
  );
  process.stdout.write(
    JSON.stringify({
      type: "result",
      subtype: "success",
      result: outputText,
      usage: { input_tokens: 100, output_tokens: 35, total_cost_usd: 0.0018 },
    }) + "\\n",
  );
});
`;
  await writeFile(scriptPath, source, "utf8");
  return scriptPath;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe("Scenario 4: Factory Component extends/Overrides & Disconnected Scheduled QA -> Engineering Bug Loop", () => {
  it("compiles warp/core extends with <choice>/<slot> params, staffing models, and gateOverrides reflected in executed prompts", async () => {
    const workspace = await makeTempDir("of-s4-extends-");
    const repoDir = join(workspace, "consumer-repo");
    const scratchDir = join(workspace, "runtime");
    const stateDir = join(scratchDir, "state");
    const traceFile = join(scratchDir, "s4-extends-trace.jsonl");
    await mkdir(scratchDir, { recursive: true });

    await writeTree(repoDir, {
      "README.md": "# Warp Core Consumer\n",
      "factory.yaml": `
schemaVersion: "0.2.0"
name: "warp-core-customized-factory"
codeForges:
  - "github"
repositories:
  - owner: "acme"
    name: "consumer"
    codeForge: "github"
workerDefaults:
  harness:
    type: "claude-code"
    model: "claude-sonnet-4-5"
  runner: "local-worktree"
blueprint:
  extends: "warp/core@^1"
  staffing:
    foreman: "custom-foreman"
    triage: "custom-implementer"
    implement: "custom-implementer"
    review: "custom-implementer"
  params:
    triage:
      visual_verification: "never"
      bug_reproduction: "always"
    implement:
      visual_verification: "never"
      verification_instructions:
        text: "Run Vitest suite and strict TypeScript check."
    review:
      visual_verification: "never"
  gateOverrides:
    triage:
      scoping: null
    work:
      handoff: null
    implement:
      qa_signoff:
        when: "Conditional QA signoff requested"
        prompt: "Confirm Vitest and typecheck outputs are attached."
        outputs: "approved or revision"
`,
      "runners/local-worktree.yaml": `
description: "Local worktree runner"
platform:
  os: "windows"
  arch: "x86_64"
setupCommands: []
capabilities:
  computerUse: false
`,
      "workers/custom-foreman/worker.md": `---
extends: "warp/core/foreman@^1"
harness:
  type: "claude-code"
  model: "claude-haiku-4-5"
params:
  autonomy: "always_decide"
---
`,
      "workers/custom-implementer/worker.md": `---
extends: "warp/core/task-worker@^1"
harness:
  type: "claude-code"
  model: "claude-opus-4-5"
params:
  merge_policy: "user_authorized"
  autonomy: "always_decide"
  additional_instructions:
    text: "Always run node --test before delivering."
---
`,
      "skills/code-quality/SKILL.md": "---\nname: code-quality\n---\nKeep code concise.\n",
      "skills/code-review/SKILL.md": "---\nname: code-review\n---\nVerify behavior.\n",
      "skills/pre-work-checks/SKILL.md": "---\nname: pre-work-checks\n---\nCheck existing work.\n",
      "skills/ui-verification/SKILL.md": "---\nname: ui-verification\n---\nCheck UI.\n",
    });

    await runGit(repoDir, ["init", "-b", "main"]);
    await runGit(repoDir, ["config", "user.name", "S4 Test"]);
    await runGit(repoDir, ["config", "user.email", "s4@example.com"]);
    await runGit(repoDir, ["add", "."]);
    await runGit(repoDir, ["commit", "-m", "chore: seed consumer factory"]);

    const compiler = new FactoryCompiler();
    const compiledRaw = await compiler.compile(repoDir, {
      sharedSourceRoots: { "warp/core": join(REPO_ROOT, "components", "core") },
    });
    const factory = attachLocalRepo(compiledRaw, repoDir);

    expect(factory.foremanWorker).toBe("custom-foreman");
    expect(factory.workers["custom-foreman"]?.harness?.model).toBe("claude-haiku-4-5");
    expect(factory.workers["custom-implementer"]?.harness?.model).toBe("claude-opus-4-5");
    expect(factory.workers["custom-implementer"]?.prompt).toContain(
      "Always run node --test before delivering.",
    );
    expect(factory.workers["custom-implementer"]?.prompt).toContain(
      "Merge only when the user explicitly asks you to merge the PR",
    );

    const standinBinary = await createS4ExtendsStandin(scratchDir, traceFile);
    const store = new FileRunStore(stateDir);
    const runners = new DefaultRunnerManager({ stateRoots: [stateDir] });
    const hooks = new DefaultHookEngine();
    const harnesses = new DefaultHarnessRegistry({
      claude: { binaryPath: standinBinary },
    });
    const engine = new DefaultBlueprintEngine({
      store,
      runners,
      harnesses,
      hooks,
    });

    const completed = await engine.startWorkItem({
      factory,
      prompt: "Fix caching key normalization bug.",
      title: "Customized warp/core execution",
    });
    expect(completed.error).toBeUndefined();
    expect(completed.status).toBe("completed");
    expect(completed.openGateId).toBeUndefined();

    const traces = (await readFile(traceFile, "utf8"))
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as {
        readonly stage: string;
        readonly model: string;
        readonly systemPrompt: string;
        readonly prompt: string;
      });

    const foremanTrace = traces.find((t) => t.stage === "routing");
    expect(foremanTrace?.model).toBe("claude-haiku-4-5");

    const triageTrace = traces.find((t) => t.stage === "triage");
    expect(triageTrace?.model).toBe("claude-opus-4-5");
    expect(triageTrace?.prompt).toContain(
      "attempt to reproduce each reported bug",
    );
    expect(triageTrace?.prompt).toContain("without computer-use proof");
    expect(triageTrace?.prompt).not.toContain("Declared Gates:");

    const implementTrace = traces.find((t) => t.stage === "implement");
    expect(implementTrace?.model).toBe("claude-opus-4-5");
    expect(implementTrace?.systemPrompt).toContain(
      "Always run node --test before delivering.",
    );
    expect(implementTrace?.prompt).toContain(
      "Run Vitest suite and strict TypeScript check.",
    );
    expect(implementTrace?.prompt).toContain(
      "Verify UI changes with ordinary tests and checks; do not use computer use to capture proof.",
    );
    expect(implementTrace?.prompt).toContain(
      "qa_signoff (when: Conditional QA signoff requested): Confirm Vitest and typecheck outputs are attached.",
    );
  }, 45_000);

  it("runs disconnected scheduled qa_staging via cron, detects a real regression, and dispatches engineering autofix loop", async () => {
    const workspace = await makeTempDir("of-s4-qa-loop-");
    const repoDir = join(workspace, "calc-repo");
    const scratchDir = join(workspace, "runtime");
    const stateDir = join(scratchDir, "state");
    const traceFile = join(scratchDir, "s4-qa-trace.jsonl");
    await mkdir(scratchDir, { recursive: true });

    await writeTree(repoDir, {
      "src/calculator.mjs": "export function multiply(a, b) {\n  return a + b;\n}\n",
      "test/calculator.test.mjs": [
        'import assert from "node:assert/strict";',
        'import { multiply } from "../src/calculator.mjs";',
        "assert.equal(multiply(3, 4), 12);",
        "",
      ].join("\n"),
      "factory.yaml": `
schemaVersion: "0.2.0"
name: "qa-feedback-factory"
codeForges:
  - "github"
repositories:
  - owner: "acme"
    name: "calc"
    codeForge: "github"
workerDefaults:
  harness:
    type: "claude-code"
    model: "claude-sonnet-4-5"
  runner: "local-worktree"
blueprint:
  worker: "foreman"
  start:
    to: "work"
  stages:
    work:
      worker: "task-worker"
      start:
        to: "triage"
      stages:
        triage:
          worker: "task-worker"
          prompt: "Investigate regression report."
          to: "implement"
        implement:
          worker: "task-worker"
          prompt: "Fix failing test and commit."
          to: "review"
        review:
          worker: "task-worker"
          prompt: "Verify diff and test proof."
          to: "end"
      to: "end"
    qa_staging:
      description: "Disconnected scheduled staging QA pipeline."
      worker: "qa-worker"
      prompt: "Execute regression tests on staging HEAD without mutating repo files."
      to: "end"
`,
      "runners/local-worktree.yaml": `
description: "Local worktree runner"
platform:
  os: "windows"
  arch: "x86_64"
setupCommands: []
capabilities:
  computerUse: false
`,
      "workers/foreman/worker.md": `---
workerRole: "foreman"
---
Foreman.
`,
      "workers/task-worker/worker.md": `---
workerRole: "implement"
---
Engineering task-worker.
`,
      "workers/qa-worker/worker.md": `---
workerRole: "verify"
---
Disconnected QA staging worker.
`,
      "automations/qa-staging/automation.md": `---
displayName: "Scheduled Staging QA"
enabled: true
stage: "qa_staging"
triggers:
  - provider: "schedule"
    event: "cron_fired"
    filter:
      automationName: "qa-staging"
    schedule:
      name: "staging-qa-15m"
      cron: "*/15 * * * *"
---
Run staging regression checks and report failures.
`,
      "automations/qa-regression-autofix/automation.md": `---
displayName: "QA Regression Engineering Autofix"
enabled: true
stage: "work"
triggers:
  - provider: "factory"
    event: "qa.regression_detected"
    filter:
      regressionDetected: true
---
Investigate the staging QA regression and deliver a tested fix branch.
`,
    });

    await runGit(repoDir, ["init", "-b", "main"]);
    await runGit(repoDir, ["config", "user.name", "S4 QA"]);
    await runGit(repoDir, ["config", "user.email", "s4-qa@example.com"]);
    await runGit(repoDir, ["add", "."]);
    await runGit(repoDir, ["commit", "-m", "chore: seed repo with calculator regression"]);

    const standinBinary = await createS4QaLoopStandin(scratchDir, traceFile);
    const compiler = new FactoryCompiler();
    const factory = attachLocalRepo(await compiler.compile(repoDir), repoDir);

    const store = new FileRunStore(stateDir);
    const runners = new DefaultRunnerManager({ stateRoots: [stateDir] });
    const hooks = new DefaultHookEngine();
    const harnesses = new DefaultHarnessRegistry({
      claude: { binaryPath: standinBinary },
    });
    const engine = new DefaultBlueprintEngine({
      store,
      runners,
      harnesses,
      hooks,
    });
    const router = new DefaultAutomationRouter({ engine, store });
    const scheduler = new DefaultCronScheduler({
      router,
      pollIntervalMs: 0,
    });

    await scheduler.start(factory);
    const cronItems = await scheduler.tick(new Date("2026-12-19T00:15:00.000Z"));
    await scheduler.stop();

    expect(cronItems).toHaveLength(1);
    const qaItem = cronItems[0]!;
    expect(qaItem.entryType).toBe("automation");
    expect(qaItem.entryTarget).toBe("qa-staging");
    expect(qaItem.currentStage).toBe("qa_staging");
    expect(qaItem.error).toBeUndefined();
    expect(qaItem.status).toBe("completed");

    const qaEvents = await store.listEvents(qaItem.id);
    const qaStages = qaEvents
      .filter((e) => e.type === "stage_entered")
      .map((e) => e.stageName);
    expect(qaStages).toEqual(["qa_staging"]);
    expect(qaStages).not.toContain("work");
    expect(qaStages).not.toContain("triage");
    expect(qaStages).not.toContain("implement");

    const reportArtifact = qaItem.artifacts.find((a) => a.kind === "FILE");
    expect(reportArtifact).toBeDefined();
    expect(reportArtifact?.metadata?.["regressionDetected"]).toBe(true);

    const regressionEvent: InboundEvent = {
      id: "evt-qa-reg-1",
      provider: "factory",
      event: "qa.regression_detected",
      receivedAt: new Date().toISOString(),
      payload: {
        regressionDetected: true,
        sourceWorkItemId: qaItem.id,
        failingTest: reportArtifact?.metadata?.["failingTest"],
        detail: reportArtifact?.metadata?.["detail"],
      },
    };

    const engItems = await router.dispatch(factory, regressionEvent);
    expect(engItems).toHaveLength(1);
    const engItem = engItems[0]!;
    expect(engItem.id).not.toBe(qaItem.id);
    expect(engItem.entryType).toBe("automation");
    expect(engItem.entryTarget).toBe("qa-regression-autofix");
    expect(engItem.status).toBe("completed");

    const engEvents = await store.listEvents(engItem.id);
    const engStages = engEvents
      .filter((e) => e.type === "stage_entered")
      .map((e) => e.stageName);
    expect(engStages).toEqual(["work", "triage", "implement", "review"]);

    const fixedCalc = await runGit(repoDir, [
      "show",
      `factory/${engItem.id}:src/calculator.mjs`,
    ]);
    expect(fixedCalc).toContain("return a * b;");

    const mainCalc = await runGit(repoDir, ["show", "main:src/calculator.mjs"]);
    expect(mainCalc).toContain("return a + b;");
  }, 45_000);
});
