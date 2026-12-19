import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FileRunStore,
  createForgeRegistry,
  createMergeGateEvaluator,
  runCli,
  type BlueprintEngine,
  type ForgeAdapter,
  type WorkItemRecord,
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

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe("Turbo / Factory CLI & packaging workflows", () => {
  it("detects binary name (turbo vs factory) in --help usage text", async () => {
    const turboHelp = await runCli(["--help"], { binaryName: "turbo" });
    expect(turboHelp.exitCode).toBe(0);
    expect(turboHelp.stdout).toContain("Usage: turbo <command> [options]");
    expect(turboHelp.stdout).toContain("visualize");
    expect(turboHelp.stdout).toContain("component");
    expect(turboHelp.stdout).toContain("mcp");

    const factoryHelp = await runCli(["--help"], { binaryName: "factory" });
    expect(factoryHelp.exitCode).toBe(0);
    expect(factoryHelp.stdout).toContain("Usage: factory <command> [options]");
  });

  it("scaffolds and validates all 3 starter templates with preset and forge options", async () => {
    const cases = [
      {
        template: "engineering",
        preset: "high-quality",
        forge: "github",
        expectedModel: "claude-opus-4-6",
        expectedSecret: "GITHUB_TOKEN",
      },
      {
        template: "growth",
        preset: "cost-efficient",
        forge: "azure-devops",
        expectedModel: "claude-haiku-4-5",
        expectedSecret: "AZURE_DEVOPS_EXT_PAT",
      },
      {
        template: "markdown-app",
        preset: "high-quality",
        forge: "github",
        expectedModel: "claude-opus-4-6",
        expectedSecret: "GITHUB_TOKEN",
      },
    ] as const;

    for (const tc of cases) {
      const targetDir = await makeTempDir(`turbo-init-${tc.template}-`);
      const factorySlug = `demo-${tc.template}`;

      const initRes = await runCli([
        "init",
        targetDir,
        "--name",
        factorySlug,
        "--template",
        tc.template,
        "--preset",
        tc.preset,
        "--forge",
        tc.forge,
        "--json",
      ]);
      expect(initRes.exitCode).toBe(0);
      const initPayload = JSON.parse(initRes.stdout) as {
        readonly factoryName: string;
        readonly template: string;
        readonly preset: string;
        readonly forge: string;
        readonly filesCreated: readonly string[];
      };
      expect(initPayload.factoryName).toBe(factorySlug);
      expect(initPayload.template).toBe(tc.template);
      expect(initPayload.preset).toBe(tc.preset);
      expect(initPayload.forge).toBe(tc.forge);
      expect(initPayload.filesCreated).toContain("factory.yaml");
      expect(initPayload.filesCreated.some((f) => f.endsWith(".ts"))).toBe(false);

      const manifestRaw = await readFile(join(targetDir, "factory.yaml"), "utf8");
      expect(manifestRaw).toContain(tc.expectedModel);
      expect(manifestRaw).toContain(tc.expectedSecret);
      expect(manifestRaw).toContain("microsoft-teams");
      expect(manifestRaw.toLowerCase()).not.toContain("slack");
      expect(manifestRaw.toLowerCase()).not.toContain("gitlab");

      const valRes = await runCli(["validate", targetDir, "--json"]);
      expect(valRes.exitCode).toBe(0);
      const valPayload = JSON.parse(valRes.stdout) as {
        readonly valid: boolean;
        readonly factoryName: string;
        readonly diagnostics: readonly unknown[];
      };
      expect(valPayload.valid).toBe(true);
      expect(valPayload.factoryName).toBe(factorySlug);
      expect(valPayload.diagnostics).toHaveLength(0);

      if (tc.template === "markdown-app") {
        const { stdout } = await execFileAsync(
          process.execPath,
          ["--test", "test/app.test.mjs"],
          { cwd: targetDir },
        );
        expect(stdout).toContain("pass");
      }
    }
  }, 30_000);

  it("renders Blueprint visualizations in mermaid, dot, and json formats", async () => {
    const outDir = await makeTempDir("turbo-viz-");
    const dotPath = join(outDir, "graph.dot");

    const mermaidRes = await runCli([
      "visualize",
      "--factory",
      REPO_ROOT,
      "--format",
      "mermaid",
    ]);
    expect(mermaidRes.exitCode).toBe(0);
    expect(mermaidRes.stdout).toContain("flowchart TD");
    expect(mermaidRes.stdout).toContain("research");
    expect(mermaidRes.stdout).toContain("implement");

    const dotRes = await runCli([
      "visualize",
      "--factory",
      REPO_ROOT,
      "--format",
      "dot",
      "--output",
      dotPath,
      "--json",
    ]);
    expect(dotRes.exitCode).toBe(0);
    const dotMeta = JSON.parse(dotRes.stdout) as {
      readonly format: string;
      readonly outputPath: string;
      readonly nodes: number;
    };
    expect(dotMeta.format).toBe("dot");
    expect(dotMeta.nodes).toBeGreaterThan(0);
    const dotContent = await readFile(dotPath, "utf8");
    expect(dotContent).toContain("digraph");

    const jsonRes = await runCli([
      "visualize",
      "--factory",
      REPO_ROOT,
      "--format",
      "json",
    ]);
    expect(jsonRes.exitCode).toBe(0);
    const graph = JSON.parse(jsonRes.stdout) as {
      readonly factoryName: string;
      readonly scopes: readonly unknown[];
      readonly nodes: readonly unknown[];
      readonly edges: readonly unknown[];
    };
    expect(graph.factoryName).toBe("turbo-open-factory");
    expect(graph.scopes.length).toBeGreaterThan(1);
    expect(graph.nodes.length).toBeGreaterThan(5);
    expect(graph.edges.length).toBeGreaterThan(5);
  });

  it("lists, validates, and ejects Factory components", async () => {
    const scratch = await makeTempDir("turbo-comp-");
    const ejectedDir = join(scratch, "my-core");

    const listRes = await runCli([
      "component",
      "list",
      "--factory",
      REPO_ROOT,
      "--json",
    ]);
    expect(listRes.exitCode).toBe(0);
    const listPayload = JSON.parse(listRes.stdout) as {
      readonly components: ReadonlyArray<{
        readonly name: string;
        readonly source: string;
      }>;
    };
    expect(
      listPayload.components.some(
        (c) => c.name === "warp/core" && c.source === "bundled",
      ),
    ).toBe(true);

    const valRes = await runCli([
      "component",
      "validate",
      join(REPO_ROOT, "components", "core"),
      "--json",
    ]);
    expect(valRes.exitCode).toBe(0);
    const valPayload = JSON.parse(valRes.stdout) as {
      readonly valid: boolean;
      readonly bundles: readonly string[];
      readonly diagnostics: readonly unknown[];
    };
    expect(valPayload.valid).toBe(true);
    expect(valPayload.bundles).toContain("core");
    expect(valPayload.diagnostics).toHaveLength(0);

    const ejectRes = await runCli([
      "component",
      "eject",
      ejectedDir,
      "--json",
    ]);
    expect(ejectRes.exitCode).toBe(0);
    expect(existsSync(join(ejectedDir, "warp-factory-component-exports.yaml"))).toBe(
      true,
    );

    const ejectedVal = await runCli([
      "component",
      "validate",
      ejectedDir,
      "--json",
    ]);
    expect(ejectedVal.exitCode).toBe(0);
    const ejectedValPayload = JSON.parse(ejectedVal.stdout) as {
      readonly valid: boolean;
    };
    expect(ejectedValPayload.valid).toBe(true);
  });

  it("curates completed historical work items via turbo bench curate", async () => {
    const workDir = await makeTempDir("turbo-curate-");
    const factoryDir = join(workDir, "factory");
    const stateDir = join(workDir, "state");

    const initRes = await runCli([
      "init",
      factoryDir,
      "--name",
      "curate-demo",
      "--template",
      "markdown-app",
    ]);
    expect(initRes.exitCode).toBe(0);

    const store = new FileRunStore(stateDir);
    const item = await store.createWorkItem({
      id: "wi-curate-1",
      factoryName: "curate-demo",
      title: "Support fenced code blocks in markdown renderer",
      prompt: "Add fenced code block support in src/app.mjs with tests.",
      status: "completed",
      entryType: "foreman",
      entryTarget: "foreman",
      context: {},
      artifacts: [
        {
          id: "art-diff-1",
          kind: "DIFF",
          title: "Diff",
          path: "diff.patch",
          createdAt: new Date().toISOString(),
        },
      ],
      completedAt: new Date().toISOString(),
    });
    await store.recordWorkerRun({
      runId: "run-curate-1",
      workItemId: item.id,
      workerName: "task-worker",
      driver: "claude-code",
      model: "claude-opus-4-6",
      sessionId: "sess-curate-1",
      status: "completed",
      startedAt: new Date(Date.now() - 4000).toISOString(),
      finishedAt: new Date().toISOString(),
      usage: { inputTokens: 100, outputTokens: 50, totalCostUsd: 0.05 },
    });

    const sha40 = "79a146bc8328d9d9c7c8e27e04d6489f29b62b87";
    const curateRes = await runCli(
      [
        "bench",
        "curate",
        "--factory",
        factoryDir,
        "--state-dir",
        stateDir,
        "--suite",
        "curated-regression",
        "--sample",
        "5",
        "--limit",
        "2",
        "--commit-sha",
        sha40,
        "--json",
      ],
      { store },
    );
    expect(curateRes.exitCode).toBe(0);
    const curated = JSON.parse(curateRes.stdout) as {
      readonly suiteSlug: string;
      readonly selectedCount: number;
      readonly suiteFilePath: string;
      readonly taskFilePaths: readonly string[];
    };
    expect(curated.suiteSlug).toBe("curated-regression");
    expect(curated.selectedCount).toBe(1);
    expect(existsSync(curated.suiteFilePath)).toBe(true);
    expect(curated.taskFilePaths).toHaveLength(1);

    const revalRes = await runCli(["validate", factoryDir, "--json"]);
    expect(revalRes.exitCode).toBe(0);
    const reval = JSON.parse(revalRes.stdout) as {
      readonly valid: boolean;
      readonly counts: { readonly benchmarks: number };
    };
    expect(reval.valid).toBe(true);
    expect(reval.counts.benchmarks).toBe(1);
  });

  it("answers read-only foreman queries via turbo ask and evaluates merge gates via pr-merge --evaluate-gate", async () => {
    const workDir = await makeTempDir("turbo-ask-gate-");
    const factoryDir = join(workDir, "factory");
    await runCli([
      "init",
      factoryDir,
      "--name",
      "ask-gate-demo",
      "--template",
      "engineering",
    ]);

    const fakeEngine: BlueprintEngine = {
      startWorkItem: vi.fn(),
      resumeGate: vi.fn(),
      sendFollowup: vi.fn(),
      cancelWorkItem: vi.fn(),
      askForeman: vi.fn(async ({ workItemId, question }) => ({
        answer: `Status for ${workItemId}: implementing tests (${question})`,
        status: "running",
        currentStage: "implement",
        activeWorker: "task-worker",
      })),
    };

    const askRes = await runCli(
      [
        "ask",
        "--factory",
        factoryDir,
        "--work-item",
        "wi-123",
        "--question",
        "What stage is active?",
        "--json",
      ],
      { engine: fakeEngine },
    );
    expect(askRes.exitCode).toBe(0);
    const askOut = JSON.parse(askRes.stdout) as {
      readonly workItemId: string;
      readonly answer: string;
      readonly status: string;
      readonly currentStage: string;
    };
    expect(askOut.workItemId).toBe("wi-123");
    expect(askOut.status).toBe("running");
    expect(askOut.currentStage).toBe("implement");
    expect(askOut.answer).toContain("implementing tests");

    const mockGitHubAdapter: ForgeAdapter = {
      forge: "github",
      pushBranch: vi.fn(),
      openOrUpdatePullRequest: vi.fn(),
      getPullRequest: vi.fn(async () => ({
        id: 101,
        number: 12,
        url: "https://github.com/acme/app/pull/12",
        title: "fix: minor update",
        state: "open",
        headBranch: "feat/minor",
        baseBranch: "main",
        headSha: "79a146bc8328d9d9c7c8e27e04d6489f29b62b87",
        mergeable: true,
        checksStatus: "passing",
      })),
      getBranchHealth: vi.fn(async (_repo, branch) => ({
        branch,
        headSha: "79a146bc8328d9d9c7c8e27e04d6489f29b62b87",
        status: "passing",
      })),
      postComment: vi.fn(),
      mergePullRequest: vi.fn(async () => ({
        merged: true,
        sha: "abcdef0123456789abcdef0123456789abcdef01",
      })),
    };
    const forges = createForgeRegistry({ adapters: [mockGitHubAdapter] });
    const mergeGateEvaluator = createMergeGateEvaluator({
      forgeRegistry: forges,
      diffProvider: async () => ({
        changedFiles: ["README.md"],
        changedLines: 12,
      }),
    });

    const gateMergeRes = await runCli(
      [
        "pr-merge",
        "--factory",
        factoryDir,
        "--forge",
        "github",
        "--owner",
        "acme",
        "--repo",
        "app",
        "--pr",
        "12",
        "--evaluate-gate",
        "--json",
      ],
      { forges, mergeGateEvaluator },
    );
    expect(gateMergeRes.exitCode).toBe(0);
    const gateMergeOut = JSON.parse(gateMergeRes.stdout) as {
      readonly prNumber: number;
      readonly merged: boolean;
      readonly evaluation: { readonly decision: string };
    };
    expect(gateMergeOut.prNumber).toBe(12);
    expect(gateMergeOut.merged).toBe(true);
    expect(gateMergeOut.evaluation.decision).toBe("auto_merge");

    const badRepoPathRes = await runCli([
      "validate",
      factoryDir,
      "--repo-path",
      "missing-equals",
      "--json",
    ]);
    expect(badRepoPathRes.exitCode).toBe(1);
    expect(badRepoPathRes.stdout).toContain("--repo-path");

    const goodRepoPathRes = await runCli([
      "visualize",
      "--factory",
      factoryDir,
      "--repo-path",
      `acme/app=${factoryDir}`,
      "--format",
      "json",
    ]);
    expect(goodRepoPathRes.exitCode).toBe(0);
  });

  it("serves stdio JSON-RPC MCP tools via turbo mcp", async () => {
    const workDir = await makeTempDir("turbo-mcp-cli-");
    const stateDir = join(workDir, "state");
    const store = new FileRunStore(stateDir);
    const record: WorkItemRecord = await store.createWorkItem({
      id: "wi-mcp-cli-1",
      factoryName: "turbo-open-factory",
      title: "Sample MCP item",
      prompt: "Inspect item",
      status: "completed",
      entryType: "foreman",
      entryTarget: "foreman",
      context: {},
      artifacts: [],
    });
    expect(record.id).toBe("wi-mcp-cli-1");

    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: Buffer[] = [];
    output.on("data", (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8"));
    });

    const cliPromise = runCli(
      ["mcp", "--factory", REPO_ROOT, "--state-dir", stateDir],
      {
        store,
        mcpInput: input,
        mcpOutput: output,
      },
    );

    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {} },
      })}\n`,
    );
    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
      })}\n`,
    );
    input.end();

    const result = await cliPromise;
    expect(result.exitCode).toBe(0);

    const lines = Buffer.concat(chunks)
      .toString("utf8")
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as { readonly id: number; readonly result: Record<string, unknown> });

    expect(lines).toHaveLength(2);
    expect(lines[0]?.id).toBe(1);
    expect(lines[1]?.id).toBe(2);
    const tools = lines[1]?.result["tools"] as ReadonlyArray<{ readonly name: string }>;
    expect(tools.some((t) => t.name === "factory_list_runs")).toBe(true);
    expect(tools.some((t) => t.name === "factory_get_metrics")).toBe(true);
  });

  it("supports serve startup with auth token and interrupted run recovery", async () => {
    const workDir = await makeTempDir("turbo-serve-");
    const stateDir = join(workDir, "state");
    const store = new FileRunStore(stateDir);
    await store.createWorkItem({
      id: "wi-interrupted-1",
      factoryName: "turbo-open-factory",
      title: "Interrupted item",
      prompt: "Recover on restart",
      status: "running",
      entryType: "foreman",
      entryTarget: "foreman",
      context: {},
      artifacts: [],
    });

    const controller = new AbortController();
    let stdoutCaptured = "";
    const servePromise = runCli(
      [
        "serve",
        "--factory",
        REPO_ROOT,
        "--state-dir",
        stateDir,
        "--port",
        "0",
        "--json",
      ],
      {
        store,
        env: { ...process.env, TURBO_API_TOKEN: "test-serve-token" },
        signal: controller.signal,
        writeStdout: (chunk) => {
          stdoutCaptured += chunk;
          if (stdoutCaptured.includes('"url"')) {
            controller.abort();
          }
        },
      },
    );

    const res = await servePromise;
    expect(res.exitCode).toBe(0);
    const started = JSON.parse(res.stdout) as {
      readonly url: string;
      readonly port: number;
    };
    expect(started.url).toContain("http://127.0.0.1:");

    const recovered = await store.getWorkItem("wi-interrupted-1");
    expect(recovered?.status).toBe("failed");
    expect(recovered?.error).toContain("Interrupted");
  });
});
