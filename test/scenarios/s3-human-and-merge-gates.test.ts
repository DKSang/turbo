import { execFile } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  DefaultAutomationRouter,
  DefaultBlueprintEngine,
  DefaultFactoryApiServer,
  DefaultForgeRegistry,
  DefaultHarnessRegistry,
  DefaultHookEngine,
  DefaultRunnerManager,
  DefaultWebhookIngress,
  FactoryCompiler,
  FileRunStore,
  GitHubForgeAdapter,
  type CompiledFactory,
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

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

function writeJsonResponse(
  res: ServerResponse,
  status: number,
  body: unknown,
): void {
  const serialized = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(serialized, "utf8"),
  });
  res.end(serialized);
}

async function createS3StandinHarness(
  dir: string,
  traceFile: string,
): Promise<string> {
  const scriptPath = join(dir, "standin-s3.mjs");
  const source = `
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
  const sessionId = resumedId ?? ("s3-sess-" + Math.random().toString(36).slice(2, 10));

  let mode = "unknown";
  if (rawStdin.includes("Human Follow-up")) {
    mode = "followup";
  } else if (rawStdin.includes('Gate "scoping" on stage "triage" answered.')) {
    mode = "gate-resume-scoping";
  } else if (rawStdin.includes('Gate "handoff" on stage ')) {
    mode = "gate-resume-handoff";
  } else if (rawStdin.includes('Select next stage for scope "work" start')) {
    mode = "scope-start";
  } else {
    const stageMatch = /Stage "([^"]+)" Instructions:/.exec(rawStdin);
    if (stageMatch && stageMatch[1]) {
      mode = "stage:" + stageMatch[1];
    }
  }

  appendFileSync(
    TRACE_FILE,
    JSON.stringify({
      mode,
      sessionId,
      resumeSession: resumedId !== undefined,
      cwd: process.cwd(),
      promptSnippet: rawStdin.slice(0, 180),
    }) + "\\n",
    "utf8",
  );

  let outputText = "Done.";

  if (mode === "scope-start") {
    outputText = '<factory-transition>{"toStage":"triage","summary":"Start in triage"}</factory-transition>';
  } else if (mode === "stage:triage") {
    if (rawStdin.includes("[AMBIGUOUS_PERF]")) {
      outputText = '<factory-gate>{"gateName":"scoping","prompt":"Should we target startup latency or typing lag?","outputs":"chosen_focus"}</factory-gate>';
    } else if (rawStdin.includes("[LOW_RISK_DOCS]")) {
      outputText = '<factory-transition>{"toStage":"implement","summary":"Low risk docs update; skip spec","outputs":{"goal":"change","next":"implement"}}</factory-transition>';
    } else if (rawStdin.includes("[HIGH_RISK_AUTH]")) {
      outputText = '<factory-transition>{"toStage":"implement","summary":"Auth token update affects security surface","outputs":{"goal":"change","next":"implement"}}</factory-transition>';
    }
  } else if (mode === "gate-resume-scoping") {
    outputText = '<factory-transition>{"toStage":"implement","summary":"Scoping resolved; proceed to implement typing-lag fix","outputs":{"goal":"change","next":"implement"}}</factory-transition>';
  } else if (mode === "stage:implement") {
    if (rawStdin.includes("[AMBIGUOUS_PERF]")) {
      writeFileSync(
        join(process.cwd(), "src", "editor.ts"),
        "export function render(text: string): string { return text.trim(); }\\n",
        "utf8",
      );
      git(["add", "src/editor.ts"]);
      git(["commit", "-m", "perf: optimize typing render path"]);
      outputText = '<factory-transition>{"toStage":"security-check","summary":"Implemented typing lag fix","outputs":{"security_surface":"touched","review_decision":"review"}}</factory-transition>';
    } else if (rawStdin.includes("[LOW_RISK_DOCS]")) {
      mkdirSync(join(process.cwd(), "docs"), { recursive: true });
      writeFileSync(
        join(process.cwd(), "docs", "shortcuts.md"),
        "# Keyboard Shortcuts\\n- Cmd+N: Open new tab\\n",
        "utf8",
      );
      git(["add", "docs/shortcuts.md"]);
      git(["commit", "-m", "docs: add Cmd+N shortcut"]);
      outputText = '<factory-transition>{"toStage":"review","summary":"Updated docs","outputs":{"security_surface":"none","review_decision":"review","risk":"low"}}</factory-transition>';
    } else if (rawStdin.includes("[HIGH_RISK_AUTH]")) {
      mkdirSync(join(process.cwd(), "src", "auth"), { recursive: true });
      writeFileSync(
        join(process.cwd(), "src", "auth", "token-verify.ts"),
        "export function verifyToken(sig: string): boolean { return sig.startsWith('v2.'); }\\n",
        "utf8",
      );
      git(["add", "src/auth/token-verify.ts"]);
      git(["commit", "-m", "feat(auth): enforce v2 token signature prefix"]);
      outputText = '<factory-transition>{"toStage":"security-check","summary":"Updated auth token verification","outputs":{"security_surface":"touched","review_decision":"review","risk":"high"}}</factory-transition>';
    }
  } else if (mode === "stage:security-check") {
    outputText = '<factory-transition>{"toStage":"review","summary":"Deterministic security pass completed","outputs":{"verdict":"clean"}}</factory-transition>';
  } else if (mode === "stage:review") {
    if (rawStdin.includes("[AMBIGUOUS_PERF]")) {
      outputText = '<factory-gate>' + JSON.stringify({
        gateName: "handoff",
        prompt: "Review complete; awaiting merge or follow-up steering",
        outputs: "merged or feedback",
        context: {
          artifact: {
            kind: "PULL_REQUEST",
            title: "PR #100: Typing lag optimization",
            uri: "https://github.com/acme/editor/pull/100",
            metadata: { prNumber: 100, state: "open" },
          },
        },
      }) + "</factory-gate>";
    } else if (rawStdin.includes("[LOW_RISK_DOCS]")) {
      outputText = '<factory-transition>' + JSON.stringify({
        toStage: "end",
        summary: "Low-risk docs PR approved for auto-merge",
        outputs: {
          verdict: "accepted",
          risk: "low",
          artifact: {
            kind: "PULL_REQUEST",
            title: "PR #101: Add Cmd+N shortcut docs",
            uri: "https://github.com/acme/editor/pull/101",
            metadata: { prNumber: 101, state: "open", risk: "low" },
          },
        },
      }) + "</factory-transition>";
    } else if (rawStdin.includes("[HIGH_RISK_AUTH]")) {
      outputText = '<factory-gate>' + JSON.stringify({
        gateName: "handoff",
        prompt: "High-risk security-surface PR #202 requires human review and merge",
        outputs: "merged or closed",
        context: {
          artifact: {
            kind: "PULL_REQUEST",
            title: "PR #202: Auth token check",
            uri: "https://github.com/acme/editor/pull/202",
            metadata: { prNumber: 202, state: "open", risk: "high" },
          },
        },
      }) + "</factory-gate>";
    }
  } else if (mode === "followup") {
    const renameMatch = /rename helper to ([A-Za-z0-9_]+)/i.exec(rawStdin);
    const fnName = renameMatch && renameMatch[1] ? renameMatch[1] : "renderDebounced";
    writeFileSync(
      join(process.cwd(), "src", "editor.ts"),
      "export function " + fnName + "(text: string): string { return text.length === 0 ? '' : text.trim(); }\\n",
      "utf8",
    );
    git(["add", "src/editor.ts"]);
    git(["commit", "-m", "refactor: apply live steering followup"]);
    outputText = "Applied follow-up steering in warm session: renamed helper to " + fnName + ".";
  } else if (mode === "gate-resume-handoff") {
    outputText = '<factory-transition>{"toStage":"end","summary":"PR merged; work item completed"}</factory-transition>';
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
      usage: { input_tokens: 110, output_tokens: 35, total_cost_usd: 0.002 },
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

describe("Scenario 3: Human Pause/Follow-up Steering, Risk-Classified Merge Gates, and Conflict Rebase", () => {
  it("supports scoping gate resume, deterministic security-check, live warm-session follow-up, low-risk auto-merge, and webhook PR-merge resume", async () => {
    const workspace = await makeTempDir("of-s3-gates-");
    const repoDir = join(workspace, "editor-repo");
    const scratchDir = join(workspace, "runtime");
    const stateDir = join(scratchDir, "state");
    const traceFile = join(scratchDir, "s3-trace.jsonl");
    await mkdir(scratchDir, { recursive: true });

    await writeTree(repoDir, {
      "src/editor.ts": "export function render(text: string): string { return text; }\n",
      "factory.yaml": `
schemaVersion: "0.2.0"
name: "editor-factory"
codeForges:
  - "github"
repositories:
  - owner: "acme"
    name: "editor"
    codeForge: "github"
secrets:
  - "GITHUB_WEBHOOK_SECRET"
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
          prompt: "Investigate request; pause at scoping gate if ambiguous."
          gates:
            scoping:
              when: "The request is ambiguous"
              prompt: "Clarify scope before implementation."
              outputs: "chosen_focus"
          to:
            - stage: "implement"
              when: "Scope resolved"
            - stage: "end"
              when: "Declined"
        implement:
          worker: "task-worker"
          prompt: "Implement requested change."
          to:
            - stage: "security-check"
              when: "security_surface is touched"
            - stage: "review"
              when: "Low risk change"
        security-check:
          worker: "task-worker"
          prompt: "Run deterministic security checks without human gate."
          to:
            - stage: "review"
              when: "Security checks complete"
        review:
          worker: "task-worker"
          prompt: "Review PR and classify merge risk."
          gates:
            handoff:
              when: "High risk PR awaits human merge"
              prompt: "Approve and merge PR."
              outputs: "merged or closed"
          to:
            - stage: "end"
              when: "Review accepted"
      gates:
        handoff:
          when: "Delivered PR awaits human merge"
          prompt: "Present delivered PR for merge."
          outputs: "merged or closed"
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
Editor factory foreman.
`,
      "workers/task-worker/worker.md": `---
workerRole: "implement"
---
Editor factory task-worker.
`,
      "webhooks/github-events.yaml": `
authMode: "signature"
signatureScheme: "github"
secretName: "GITHUB_WEBHOOK_SECRET"
deliveryIdHeader: "X-GitHub-Delivery"
enabled: true
`,
    });

    await runGit(repoDir, ["init", "-b", "main"]);
    await runGit(repoDir, ["config", "user.name", "S3 Test"]);
    await runGit(repoDir, ["config", "user.email", "s3@example.com"]);
    await runGit(repoDir, ["add", "."]);
    await runGit(repoDir, ["commit", "-m", "chore: seed editor repo"]);
    const baseSha = await runGit(repoDir, ["rev-parse", "HEAD"]);

    const standinBinary = await createS3StandinHarness(scratchDir, traceFile);
    const compiler = new FactoryCompiler();
    const compiledRaw = await compiler.compile(repoDir);
    const factory = attachLocalRepo(compiledRaw, repoDir);

    const workStage = factory.blueprint?.stages["work"];
    expect(workStage?.kind).toBe("scope");
    if (workStage?.kind === "scope") {
      expect(workStage.scope.stages["security-check"]?.gates).toHaveLength(0);
    }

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
    const automationRouter = new DefaultAutomationRouter({ engine, store });
    const ghWebhookSecret = "s3-gh-webhook-secret";
    const webhookIngress = new DefaultWebhookIngress({
      resolveSecret: (name) =>
        name === "GITHUB_WEBHOOK_SECRET" ? ghWebhookSecret : undefined,
    });
    const apiServer = new DefaultFactoryApiServer({
      factory,
      store,
      engine,
      webhookIngress,
      automationRouter,
      port: 0,
    });

    const mergeCalls: { readonly prNumber: number; readonly method?: string }[] = [];
    const prs = new Map<number, { state: string; head: string; base: string; sha: string }>([
      [101, { state: "open", head: "feat/docs", base: "main", sha: baseSha }],
      [202, { state: "open", head: "feat/auth", base: "main", sha: baseSha }],
    ]);

    const ghMockServer = createServer(async (req, res) => {
      const url = req.url ?? "/";
      const method = req.method ?? "GET";
      if (method === "GET" && url.includes("/pulls?")) {
        writeJsonResponse(res, 200, []);
        return;
      }
      if (method === "POST" && url.endsWith("/pulls")) {
        const body = await readJsonBody(req);
        writeJsonResponse(res, 201, {
          id: 5101,
          number: 101,
          html_url: "https://github.com/acme/editor/pull/101",
          title: body["title"],
          state: "open",
          head: { ref: body["head"], sha: baseSha },
          base: { ref: body["base"] },
        });
        return;
      }
      const mergeMatch = /\/pulls\/(\d+)\/merge$/.exec(url);
      if (method === "PUT" && mergeMatch && mergeMatch[1]) {
        const prNumber = Number(mergeMatch[1]);
        const body = await readJsonBody(req);
        mergeCalls.push({
          prNumber,
          method: typeof body["merge_method"] === "string" ? body["merge_method"] : undefined,
        });
        const entry = prs.get(prNumber);
        if (entry) {
          entry.state = "closed";
        }
        writeJsonResponse(res, 200, {
          sha: baseSha,
          merged: true,
          message: "Auto-merged low-risk PR",
        });
        return;
      }
      writeJsonResponse(res, 404, { message: "Not found" });
    });

    await new Promise<void>((resolveListen) => {
      ghMockServer.listen(0, "127.0.0.1", () => resolveListen());
    });
    const ghAddr = ghMockServer.address() as { readonly port: number };
    const serverAddr = await apiServer.start();

    try {
      const forges = new DefaultForgeRegistry([
        new GitHubForgeAdapter({
          apiBaseUrl: "http://127.0.0.1:" + String(ghAddr.port),
          tokenProvider: () => "ghp_s3_token",
        }),
      ]);

      const ambiguousItem = await engine.startWorkItem({
        factory,
        prompt: "[AMBIGUOUS_PERF] Improve editor performance",
        title: "Ambiguous performance task",
      });
      expect(ambiguousItem.status).toBe("waiting_human");
      expect(ambiguousItem.currentStage).toBe("triage");
      expect(ambiguousItem.openGateId).toBeDefined();

      const scopingResumeRes = await fetch(
        `${serverAddr.url}/api/v1/work-items/${encodeURIComponent(ambiguousItem.id)}/gates/${encodeURIComponent(ambiguousItem.openGateId!)}/resume`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            answer: "Target typing lag in large documents",
            answeredBy: "alex",
          }),
        },
      );
      expect(scopingResumeRes.status).toBe(200);
      const afterScoping = (await scopingResumeRes.json()) as {
        readonly status: string;
        readonly currentStage?: string;
        readonly openGateId?: string;
      };
      expect(afterScoping.status).toBe("waiting_human");
      expect(afterScoping.currentStage).toBe("review");
      expect(afterScoping.openGateId).toBeDefined();

      const perfEvents = await store.listEvents(ambiguousItem.id);
      const perfStages = perfEvents
        .filter((e) => e.type === "stage_entered")
        .map((e) => e.stageName);
      expect(perfStages).toEqual([
        "work",
        "triage",
        "implement",
        "security-check",
        "review",
      ]);

      const followupRes = await fetch(
        `${serverAddr.url}/api/v1/work-items/${encodeURIComponent(ambiguousItem.id)}/followups`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            prompt: "Also rename helper to debounceRender and guard empty strings",
            author: "alex",
          }),
        },
      );
      expect(followupRes.status).toBe(200);
      const afterFollowup = (await followupRes.json()) as {
        readonly status: string;
        readonly activeSessionId?: string;
      };
      expect(afterFollowup.status).toBe("waiting_human");

      const steeredCode = await runGit(repoDir, [
        "show",
        `factory/${ambiguousItem.id}:src/editor.ts`,
      ]);
      expect(steeredCode).toContain("export function debounceRender");

      const traces = (await readFile(traceFile, "utf8"))
        .trim()
        .split(/\r?\n/)
        .map((l) => JSON.parse(l) as {
          readonly mode: string;
          readonly sessionId: string;
          readonly resumeSession: boolean;
        });
      const followupTrace = traces.find((t) => t.mode === "followup");
      expect(followupTrace).toBeDefined();
      expect(followupTrace!.resumeSession).toBe(true);
      expect(followupTrace!.sessionId).toBe(afterFollowup.activeSessionId);

      const lowRiskItem = await engine.startWorkItem({
        factory,
        prompt: "[LOW_RISK_DOCS] Update docs/shortcuts.md with Cmd+N shortcut",
        title: "Low-risk docs PR",
      });
      expect(lowRiskItem.status).toBe("completed");
      const lowRiskPrArtifact = lowRiskItem.artifacts.find((a) => a.kind === "PULL_REQUEST");
      expect(lowRiskPrArtifact?.metadata?.["prNumber"]).toBe(101);
      expect(lowRiskPrArtifact?.metadata?.["risk"]).toBe("low");

      const openedPr = await forges.get("github").openOrUpdatePullRequest({
        repo: { forge: "github", owner: "acme", repo: "editor" },
        headBranch: `factory/${lowRiskItem.id}`,
        baseBranch: "main",
        title: lowRiskPrArtifact!.title,
        body: "Low-risk docs update; all checks green.",
      });
      expect(openedPr.number).toBe(101);

      const autoMergeRes = await forges.get("github").mergePullRequest({
        repo: { forge: "github", owner: "acme", repo: "editor" },
        prNumber: openedPr.number,
        mergeMethod: "squash",
        commitTitle: "docs: auto-merge Cmd+N shortcut docs (#101)",
      });
      expect(autoMergeRes).toEqual({ merged: true, sha: baseSha });
      expect(mergeCalls).toEqual([{ prNumber: 101, method: "squash" }]);

      const highRiskItem = await engine.startWorkItem({
        factory,
        prompt: "[HIGH_RISK_AUTH] Update src/auth/token-verify.ts signature check",
        title: "High-risk security PR",
      });
      expect(highRiskItem.status).toBe("waiting_human");
      expect(highRiskItem.currentStage).toBe("review");
      expect(highRiskItem.openGateId).toBeDefined();
      const highRiskPr = highRiskItem.artifacts.find((a) => a.kind === "PULL_REQUEST");
      expect(highRiskPr?.metadata?.["prNumber"]).toBe(202);

      const prMergedPayload = JSON.stringify({
        action: "closed",
        number: 202,
        pull_request: {
          number: 202,
          html_url: "https://github.com/acme/editor/pull/202",
          merged: true,
          state: "closed",
        },
      });
      const prMergedSig = `sha256=${createHmac("sha256", ghWebhookSecret)
        .update(prMergedPayload)
        .digest("hex")}`;

      const webhookRes = await fetch(`${serverAddr.url}/webhooks/github-events`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "pull_request",
          "x-github-delivery": "s3-pr-merged-202",
          "x-hub-signature-256": prMergedSig,
        },
        body: prMergedPayload,
      });
      expect(webhookRes.status).toBe(202);
      const webhookJson = (await webhookRes.json()) as {
        readonly ok: boolean;
        readonly dispatchedWorkItemIds: readonly string[];
      };
      expect(webhookJson.ok).toBe(true);
      expect(webhookJson.dispatchedWorkItemIds).toContain(highRiskItem.id);

      const completedHighRisk = await store.getWorkItem(highRiskItem.id);
      expect(completedHighRisk?.status).toBe("completed");
      expect(completedHighRisk?.openGateId).toBeUndefined();
      const answeredGate = await store.getGateCheckpoint(highRiskItem.openGateId!);
      expect(answeredGate?.status).toBe("answered");
      expect(answeredGate?.answer).toBe("merged");
      expect(answeredGate?.answeredBy).toBe("forge-webhook");

      const metricsRes = await fetch(`${serverAddr.url}/api/v1/metrics`);
      expect(metricsRes.status).toBe(200);
      const metrics = (await metricsRes.json()) as {
        readonly mergedPullRequests: number;
      };
      expect(metrics.mergedPullRequests).toBe(1);
    } finally {
      await apiServer.stop();
      await new Promise<void>((resolveClose) =>
        ghMockServer.close(() => resolveClose()),
      );
    }
  }, 60_000);

  it("detects main advancement & merge conflict in Agent 2, rebases onto latest main inside runner lease, verifies tests, and pushes clean branch", async () => {
    const workspace = await makeTempDir("of-s3-rebase-");
    const bareRemote = join(workspace, "remote.git");
    const repoDir = join(workspace, "app-repo");
    const stateDir = join(workspace, "state");

    await mkdir(bareRemote, { recursive: true });
    await runGit(bareRemote, ["init", "--bare", "-b", "main"]);

    await writeTree(repoDir, {
      "app.ts": [
        "export const APP_CONFIG = {",
        "  name: 'open-factory',",
        "  version: '1.0.0',",
        "  features: ['core'],",
        "};",
        "",
      ].join("\n"),
      "factory.yaml": `
schemaVersion: "0.2.0"
name: "rebase-factory"
codeForges:
  - "github"
repositories:
  - owner: "acme"
    name: "app"
    codeForge: "github"
workerDefaults:
  model: "claude-sonnet-4-5"
  runner: "local-worktree"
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
    });

    await runGit(repoDir, ["init", "-b", "main"]);
    await runGit(repoDir, ["config", "user.name", "S3 Rebase"]);
    await runGit(repoDir, ["config", "user.email", "rebase@example.com"]);
    await runGit(repoDir, ["add", "."]);
    await runGit(repoDir, ["commit", "-m", "chore: initial app.ts"]);
    await runGit(repoDir, ["remote", "add", "origin", bareRemote]);
    await runGit(repoDir, ["push", "-u", "origin", "main"]);

    const compiler = new FactoryCompiler();
    const compiled = attachLocalRepo(await compiler.compile(repoDir), repoDir);
    const runners = new DefaultRunnerManager({ stateRoots: [stateDir] });
    const runnerDef = compiled.runners["local-worktree"]!;
    const githubForge = new GitHubForgeAdapter();

    const [lease1, lease2] = await Promise.all([
      runners.acquire({
        factory: compiled,
        runner: runnerDef,
        workItemId: "agent-1",
        requiredRepos: compiled.repositories,
        branchName: "factory/agent-1",
      }),
      runners.acquire({
        factory: compiled,
        runner: runnerDef,
        workItemId: "agent-2",
        requiredRepos: compiled.repositories,
        branchName: "factory/agent-2",
      }),
    ]);

    try {
      const checkout1 = lease1.repos[0]!.checkoutPath;
      const checkout2 = lease2.repos[0]!.checkoutPath;

      await writeFile(
        join(checkout1, "app.ts"),
        [
          "export const APP_CONFIG = {",
          "  name: 'open-factory',",
          "  version: '1.1.0',",
          "  features: ['core', 'agent-1-telemetry'],",
          "};",
          "",
        ].join("\n"),
        "utf8",
      );
      await runGit(checkout1, ["add", "app.ts"]);
      await runGit(checkout1, ["commit", "-m", "feat(agent-1): bump version and add telemetry"]);

      await writeFile(
        join(checkout2, "app.ts"),
        [
          "export const APP_CONFIG = {",
          "  name: 'open-factory',",
          "  version: '1.0.0',",
          "  features: ['core', 'agent-2-billing'],",
          "};",
          "",
        ].join("\n"),
        "utf8",
      );
      await runGit(checkout2, ["add", "app.ts"]);
      await runGit(checkout2, ["commit", "-m", "feat(agent-2): add billing feature"]);

      await lease1.dispose();
      await runGit(repoDir, ["merge", "--ff-only", "factory/agent-1"]);
      await runGit(repoDir, ["push", "origin", "main"]);
      const newMainSha = await runGit(repoDir, ["rev-parse", "main"]);

      const fetchRes = await lease2.exec("git fetch origin main");
      expect(fetchRes.exitCode).toBe(0);

      const ancestorRes = await lease2.exec("git merge-base --is-ancestor origin/main HEAD");
      expect(ancestorRes.exitCode).not.toBe(0);

      const rebaseAttempt = await lease2.exec("git rebase origin/main");
      expect(rebaseAttempt.exitCode).not.toBe(0);
      const conflictedText = await readFile(join(checkout2, "app.ts"), "utf8");
      expect(conflictedText).toContain("<<<<<<<");

      await writeFile(
        join(checkout2, "app.ts"),
        [
          "export const APP_CONFIG = {",
          "  name: 'open-factory',",
          "  version: '1.1.0',",
          "  features: ['core', 'agent-1-telemetry', 'agent-2-billing'],",
          "};",
          "",
        ].join("\n"),
        "utf8",
      );
      const stageRes = await lease2.exec("git add app.ts");
      expect(stageRes.exitCode).toBe(0);

      const continueRes = await lease2.exec("git rebase --continue", {
        env: { GIT_EDITOR: "true" },
      });
      expect(continueRes.exitCode).toBe(0);

      const testVerify = await lease2.exec(
        `node --input-type=module -e "import { readFileSync } from 'node:fs'; const s = readFileSync('app.ts','utf8'); if (!s.includes('1.1.0') || !s.includes('agent-1-telemetry') || !s.includes('agent-2-billing')) process.exit(1);"`,
      );
      expect(testVerify.exitCode).toBe(0);

      const postRebaseAncestor = await lease2.exec(
        `git merge-base --is-ancestor ${newMainSha} HEAD`,
      );
      expect(postRebaseAncestor.exitCode).toBe(0);

      const pushResult = await githubForge.pushBranch({
        repo: { forge: "github", owner: "acme", repo: "app" },
        checkoutDir: checkout2,
        branch: "factory/agent-2",
      });
      expect(pushResult.pushed).toBe(true);

      const remoteContent = await runGit(bareRemote, [
        "show",
        "factory/agent-2:app.ts",
      ]);
      expect(remoteContent).toContain("1.1.0");
      expect(remoteContent).toContain("agent-1-telemetry");
      expect(remoteContent).toContain("agent-2-billing");
    } finally {
      await lease1.dispose().catch(() => undefined);
      await lease2.dispose().catch(() => undefined);
    }
  }, 45_000);
});
