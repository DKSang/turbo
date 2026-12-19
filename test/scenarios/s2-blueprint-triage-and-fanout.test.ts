import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  DefaultAutomationRouter,
  DefaultBlueprintEngine,
  DefaultHarnessRegistry,
  DefaultHookEngine,
  DefaultRunnerManager,
  FactoryCompiler,
  FileRunStore,
  type CompiledFactory,
  type InboundEvent,
} from "../../src/index.js";

const execFileAsync = promisify(execFile);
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

async function createS2StandinHarness(
  dir: string,
  traceFile: string,
): Promise<string> {
  const scriptPath = join(dir, "standin-s2.mjs");
  const source = `
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
  const sessionId = resumedId ?? ("s2-sess-" + Math.random().toString(36).slice(2, 10));

  let stage = "unknown";
  const stageMatch = /Stage "([^"]+)" Instructions:/.exec(rawStdin);
  if (stageMatch && stageMatch[1]) {
    stage = stageMatch[1];
  } else if (rawStdin.includes('Select next stage for scope "work" start')) {
    stage = "scope-start";
  }

  appendFileSync(
    TRACE_FILE,
    JSON.stringify({
      stage,
      cwd: process.cwd(),
      branch: git(["rev-parse", "--abbrev-ref", "HEAD"]),
      sessionId,
      resumeSession: resumedId !== undefined,
    }) + "\\n",
    "utf8",
  );

  let outputText = "Stage completed.";

  if (stage === "scope-start") {
    outputText = '<factory-transition>{"toStage":"triage","summary":"Start in triage"}</factory-transition>';
  } else if (stage === "triage") {
    if (rawStdin.includes("[DUPLICATE_ISSUE]")) {
      outputText = '<factory-transition>{"toStage":"end","summary":"Duplicate of #101; closed without implementation","outputs":{"goal":"answer","duplicateOf":101}}</factory-transition>';
    } else if (rawStdin.includes("[CLEAR_BUG_CMD_N]")) {
      outputText = '<factory-transition>{"toStage":"implement","summary":"Clear tab bug reproduced; skip spec","outputs":{"goal":"change","next":"implement"}}</factory-transition>';
    } else if (rawStdin.includes("[EPIC_MARKDOWN_SUITE]")) {
      outputText = '<factory-transition>{"toStage":"spec","summary":"Large feature epic requires specification","outputs":{"goal":"change","next":"spec"}}</factory-transition>';
    }
  } else if (stage === "spec") {
    mkdirSync(join(process.cwd(), "docs", "specs"), { recursive: true });
    writeFileSync(
      join(process.cwd(), "docs", "specs", "markdown-suite.md"),
      "# Markdown App Suite Spec\\n1. split-pane\\n2. table-fmt\\n3. outline-tree\\n4. pdf-export\\n5. word-count\\n",
      "utf8",
    );
    git(["add", "docs/specs/markdown-suite.md"]);
    git(["commit", "-m", "docs: add markdown suite spec"]);
    const subTickets = [
      { id: "sub-1", title: "Split pane preview", file: "src/features/split-pane.mjs" },
      { id: "sub-2", title: "Table formatting", file: "src/features/table-fmt.mjs" },
      { id: "sub-3", title: "Outline sidebar", file: "src/features/outline-tree.mjs" },
      { id: "sub-4", title: "PDF export", file: "src/features/pdf-export.mjs" },
      { id: "sub-5", title: "Word count bar", file: "src/features/word-count.mjs" },
    ];
    outputText = '<factory-transition>' + JSON.stringify({
      toStage: "end",
      summary: "Spec committed and 5 sub-tickets emitted for parallel execution",
      outputs: {
        artifact: {
          kind: "PLAN",
          title: "Markdown App Epic Spec (5 sub-tickets)",
          path: "docs/specs/markdown-suite.md",
          metadata: { subTickets },
        },
      },
    }) + "</factory-transition>";
  } else if (stage === "implement") {
    if (rawStdin.includes("[CLEAR_BUG_CMD_N]")) {
      const fixedTabs = [
        "export function createTabs(initial = ['untitled.md']) {",
        "  return [...initial];",
        "}",
        "export function openNewTab(tabs, activeIndex, fileName) {",
        "  const nextTabs = [...tabs, fileName];",
        "  return { tabs: nextTabs, activeIndex: nextTabs.length - 1 };",
        "}",
        "",
      ].join("\\n");
      writeFileSync(join(process.cwd(), "src", "tabs.mjs"), fixedTabs, "utf8");
      git(["add", "src/tabs.mjs"]);
      git(["commit", "-m", "fix(tabs): open Cmd+N in a new tab instead of overwriting active tab"]);
      outputText = '<factory-transition>{"toStage":"security-check","summary":"Fixed Cmd+N tab creation and verified security surface","outputs":{"security_surface":"touched","review_decision":"review"}}</factory-transition>';
    } else {
      const subMatch = /\\[SUBTICKET:(sub-\\d+):([^\\]]+)\\]/.exec(rawStdin);
      if (subMatch && subMatch[1] && subMatch[2]) {
        const ticketId = subMatch[1];
        const targetFile = subMatch[2];
        mkdirSync(join(process.cwd(), "src", "features"), { recursive: true });
        writeFileSync(
          join(process.cwd(), targetFile),
          "export const featureId = " + JSON.stringify(ticketId) + ";\\n",
          "utf8",
        );
        git(["add", targetFile]);
        git(["commit", "-m", "feat(" + ticketId + "): implement feature"]);
        outputText = '<factory-transition>{"toStage":"review","summary":"Implemented ' + ticketId + '","outputs":{"security_surface":"none","review_decision":"review"}}</factory-transition>';
      }
    }
  } else if (stage === "security-check") {
    outputText = '<factory-transition>{"toStage":"review","summary":"Security check clean","outputs":{"verdict":"clean"}}</factory-transition>';
  } else if (stage === "review") {
    const diffNames = git(["diff", "--name-only", "main...HEAD"]);
    outputText = '<factory-transition>' + JSON.stringify({
      toStage: "end",
      summary: "Reviewed diff cleanly: " + diffNames,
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
      usage: { input_tokens: 100, output_tokens: 40, total_cost_usd: 0.002 },
    }) + "\\n",
  );
});
`;
  await writeFile(scriptPath, source, "utf8");
  return scriptPath;
}

function attachLocalRepo(factory: CompiledFactory, localPath: string): CompiledFactory {
  return {
    ...factory,
    repositories: factory.repositories.map((repo) => ({ ...repo, localPath })),
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe("Scenario 2: Blueprint Judgment Branching & 1-Spec-to-5-Parallel-Sandboxes Fan-Out", () => {
  it("handles duplicate closure, clear bug fast-path with security-check, and 5-way parallel worktree fan-out", async () => {
    const workspace = await makeTempDir("of-s2-");
    const repoDir = join(workspace, "markdown-app");
    const scratchDir = join(workspace, "runtime");
    const stateDir = join(scratchDir, "state");
    const traceFile = join(scratchDir, "s2-trace.jsonl");
    await mkdir(scratchDir, { recursive: true });

    await writeTree(repoDir, {
      "src/tabs.mjs": [
        "export function createTabs(initial = ['untitled.md']) {",
        "  return [...initial];",
        "}",
        "export function openNewTab(tabs, activeIndex, fileName) {",
        "  const nextTabs = [...tabs];",
        "  nextTabs[activeIndex] = fileName;",
        "  return { tabs: nextTabs, activeIndex };",
        "}",
        "",
      ].join("\n"),
      "factory.yaml": `
schemaVersion: "0.2.0"
name: "markdown-app-factory"
codeForges:
  - "github"
repositories:
  - owner: "acme"
    name: "markdown-app"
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
        to:
          - stage: "triage"
            when: "Default entry for new issues"
          - stage: "implement"
            when: "Pre-spec'd sub-ticket"
      stages:
        triage:
          worker: "task-worker"
          prompt: "Triage issue: detect duplicates, clear bugs, or large epics."
          to:
            - stage: "end"
              when: "Duplicate issue detected"
            - stage: "implement"
              when: "Clear bug with no ambiguity"
            - stage: "spec"
              when: "Large feature epic"
        spec:
          worker: "task-worker"
          prompt: "Author specification and emit sub-tickets."
          to:
            - stage: "implement"
              when: "Single PR implementation"
            - stage: "end"
              when: "Epic fanned out to sub-tickets"
        implement:
          worker: "task-worker"
          prompt: "Implement fix or sub-ticket feature."
          to:
            - stage: "security-check"
              when: "security_surface is touched"
            - stage: "review"
              when: "Default review path"
        security-check:
          worker: "task-worker"
          prompt: "Run security verification pass."
          to:
            - stage: "review"
              when: "Security pass complete"
        review:
          worker: "task-worker"
          prompt: "Review diff and deliver branch."
          to:
            - stage: "end"
              when: "Review accepted"
      gates:
        handoff:
          when: "Manual PR merge required"
          prompt: "Await merge"
          outputs: "merged or closed"
      to: "end"
`,
      "runners/local-worktree.yaml": `
description: "Local git worktree runner"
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
Foreman coordinating Markdown App Factory.
`,
      "workers/task-worker/worker.md": `---
workerRole: "implement"
---
Markdown App task-worker.
`,
      "automations/subticket-implement/automation.md": `---
displayName: "Implement Sub-Ticket"
enabled: true
stage: "implement"
triggers:
  - provider: "factory"
    event: "subticket.created"
---
Implement the dispatched sub-ticket on an isolated branch and pass review.
`,
    });

    await runGit(repoDir, ["init", "-b", "main"]);
    await runGit(repoDir, ["config", "user.name", "S2 Test"]);
    await runGit(repoDir, ["config", "user.email", "s2@example.com"]);
    await runGit(repoDir, ["add", "."]);
    await runGit(repoDir, ["commit", "-m", "chore: seed markdown app"]);

    const standinBinary = await createS2StandinHarness(scratchDir, traceFile);
    const compiler = new FactoryCompiler();
    const compiledRaw = await compiler.compile(repoDir);
    const factory = attachLocalRepo(compiledRaw, repoDir);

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

    const duplicateItem = await engine.startWorkItem({
      factory,
      prompt: "[DUPLICATE_ISSUE] Markdown preview blank on empty heading (same as #101)",
      title: "Duplicate issue check",
    });
    expect(duplicateItem.status).toBe("completed");
    const dupStages = (await store.listEvents(duplicateItem.id))
      .filter((e) => e.type === "stage_entered")
      .map((e) => e.stageName);
    expect(dupStages).toEqual(["work", "triage"]);
    expect(dupStages).not.toContain("implement");
    expect(dupStages).not.toContain("spec");

    const bugItem = await engine.startWorkItem({
      factory,
      prompt: "[CLEAR_BUG_CMD_N] Cmd+N opens file in same tab instead of new tab",
      title: "Fix Cmd+N tab behavior",
    });
    expect(bugItem.status).toBe("completed");
    const bugStages = (await store.listEvents(bugItem.id))
      .filter((e) => e.type === "stage_entered")
      .map((e) => e.stageName);
    expect(bugStages).toEqual([
      "work",
      "triage",
      "implement",
      "security-check",
      "review",
    ]);
    expect(bugStages).not.toContain("spec");

    const bugBranch = `factory/${bugItem.id}`;
    const fixedCode = await runGit(repoDir, ["show", `${bugBranch}:src/tabs.mjs`]);
    expect(fixedCode).toContain("const nextTabs = [...tabs, fileName];");
    const mainCode = await runGit(repoDir, ["show", "main:src/tabs.mjs"]);
    expect(mainCode).toContain("nextTabs[activeIndex] = fileName;");

    const verifyBugFix = await execFileAsync(
      "node",
      [
        "--input-type=module",
        "-e",
        `${fixedCode}\nconst res = openNewTab(createTabs(['a.md']), 0, 'b.md'); if (res.tabs.length !== 2 || res.activeIndex !== 1) process.exit(1);`,
      ],
      { cwd: repoDir },
    );
    expect(verifyBugFix.stderr).toBe("");

    const epicItem = await engine.startWorkItem({
      factory,
      prompt: "[EPIC_MARKDOWN_SUITE] Build split-pane, table-fmt, outline-tree, pdf-export, and word-count",
      title: "Markdown App Feature Epic",
    });
    expect(epicItem.status).toBe("completed");
    const epicStages = (await store.listEvents(epicItem.id))
      .filter((e) => e.type === "stage_entered")
      .map((e) => e.stageName);
    expect(epicStages).toEqual(["work", "triage", "spec"]);

    const planArtifact = epicItem.artifacts.find((a) => a.kind === "PLAN");
    expect(planArtifact).toBeDefined();
    const subTickets = (planArtifact?.metadata?.["subTickets"] ?? []) as ReadonlyArray<{
      readonly id: string;
      readonly title: string;
      readonly file: string;
    }>;
    expect(subTickets).toHaveLength(5);

    const subTicketEvents: InboundEvent[] = subTickets.map((ticket, index) => ({
      id: `evt-sub-${index + 1}`,
      provider: "factory",
      event: "subticket.created",
      receivedAt: new Date().toISOString(),
      payload: {
        ticketId: ticket.id,
        title: ticket.title,
        file: ticket.file,
        instruction: `[SUBTICKET:${ticket.id}:${ticket.file}] ${ticket.title}`,
      },
    }));

    const dispatchedLists = await Promise.all(
      subTicketEvents.map((ev) => router.dispatch(factory, ev)),
    );
    const fanoutItems = dispatchedLists.flat();
    expect(fanoutItems).toHaveLength(5);

    const branchNames = new Set<string>();
    for (let i = 0; i < fanoutItems.length; i += 1) {
      const item = fanoutItems[i]!;
      expect(item.status).toBe("completed");
      expect(item.error).toBeUndefined();

      const stages = (await store.listEvents(item.id))
        .filter((e) => e.type === "stage_entered")
        .map((e) => e.stageName);
      expect(stages).toEqual(["implement", "review"]);

      const branch = `factory/${item.id}`;
      branchNames.add(branch);
      const changedFiles = (
        await runGit(repoDir, ["diff", "--name-only", `main...${branch}`])
      )
        .split(/\r?\n/)
        .filter((line) => line.length > 0);
      const expectedFile = subTickets[i]!.file;
      expect(changedFiles).toEqual([expectedFile]);

      const fileContent = await runGit(repoDir, ["show", `${branch}:${expectedFile}`]);
      expect(fileContent).toContain(subTickets[i]!.id);
    }

    expect(branchNames.size).toBe(5);
    const mainFiles = await runGit(repoDir, ["ls-tree", "-r", "--name-only", "main"]);
    expect(mainFiles).not.toContain("src/features/");
  }, 60_000);
});
