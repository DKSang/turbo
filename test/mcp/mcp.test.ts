import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type {
  CreateIssueParams,
  IssueCommentParams,
  IssueRecord,
  IssueSearchParams,
  IssueTrackerAdapter,
  IssueTrackerProvider,
  IssueTrackerRegistry,
} from "../../src/contracts/index.js";
import {
  FactoryMcpServer,
  createFactoryMcpServer,
  type JsonRpcResponse,
} from "../../src/mcp/index.js";
import { FileRunStore } from "../../src/store/index.js";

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

function createMockTrackerRegistry(): IssueTrackerRegistry {
  const issues = new Map<string, IssueRecord>([
    [
      "LIN-42",
      {
        provider: "linear",
        id: "uuid-lin-42",
        key: "LIN-42",
        title: "Harden MCP stdio framing",
        description: "Support Content-Length and NDJSON",
        state: "In Progress",
        url: "https://linear.app/acme/issue/LIN-42",
        labels: ["mcp", "runtime"],
      },
    ],
  ]);

  const comments: Array<{ readonly issueIdOrKey: string; readonly body: string }> = [];

  const linearAdapter: IssueTrackerAdapter = {
    provider: "linear",
    async searchIssues(params: IssueSearchParams): Promise<readonly IssueRecord[]> {
      const q = params.query?.toLowerCase() ?? "";
      return [...issues.values()].filter((issue) => {
        if (q.length > 0 && !issue.title.toLowerCase().includes(q)) {
          return false;
        }
        if (params.state !== undefined && issue.state !== params.state) {
          return false;
        }
        return true;
      });
    },
    async getIssue(issueIdOrKey: string): Promise<IssueRecord | undefined> {
      return issues.get(issueIdOrKey);
    },
    async createIssue(params: CreateIssueParams): Promise<IssueRecord> {
      if (params.title === "BOOM") {
        throw new Error("Upstream tracker outage");
      }
      const key = `LIN-${issues.size + 42}`;
      const record: IssueRecord = {
        provider: params.provider,
        id: `uuid-${key}`,
        key,
        title: params.title,
        description: params.description,
        state: "Todo",
        labels: params.labels,
        assignee: params.assignee,
      };
      issues.set(key, record);
      return record;
    },
    async commentIssue(params: IssueCommentParams) {
      comments.push({ issueIdOrKey: params.issueIdOrKey, body: params.body });
      return {
        commentId: `comment-${comments.length}`,
        url:
          "https://linear.app/acme/issue/" +
          params.issueIdOrKey +
          "#comment-" +
          String(comments.length),
      };
    },
  };

  return {
    has(provider: IssueTrackerProvider): boolean {
      return provider === "linear";
    },
    get(provider: IssueTrackerProvider): IssueTrackerAdapter {
      if (provider !== "linear") {
        throw new Error(`Unsupported provider: ${provider}`);
      }
      return linearAdapter;
    },
    listProviders(): readonly IssueTrackerProvider[] {
      return ["linear"];
    },
  };
}

function parseContentLengthResponses(raw: string): JsonRpcResponse[] {
  const buf = Buffer.from(raw, "utf8");
  const responses: JsonRpcResponse[] = [];
  let offset = 0;
  while (offset < buf.length) {
    const sep = buf.indexOf("\r\n\r\n", offset);
    if (sep === -1) {
      throw new Error(`Missing header separator in response buffer at ${offset}`);
    }
    const header = buf.subarray(offset, sep).toString("ascii");
    const match = /content-length:\s*(\d+)/i.exec(header);
    if (match?.[1] === undefined) {
      throw new Error(`Missing Content-Length header: ${header}`);
    }
    const len = Number.parseInt(match[1], 10);
    const bodyStart = sep + 4;
    const body = buf.subarray(bodyStart, bodyStart + len).toString("utf8");
    responses.push(JSON.parse(body) as JsonRpcResponse);
    offset = bodyStart + len;
  }
  return responses;
}

async function seedStoreFixture(stateDir: string): Promise<FileRunStore> {
  const store = new FileRunStore(stateDir);
  await store.createWorkItem({
    id: "wi-mcp-1",
    factoryName: "turbo-mcp-factory",
    title: "Implement MCP server — 🚀",
    prompt: "Build zero-dependency MCP server",
    status: "completed",
    entryType: "foreman",
    entryTarget: "foreman",
    context: {},
    artifacts: [
      {
        id: "pr-101",
        kind: "PULL_REQUEST",
        title: "feat(mcp): add stdio server",
        metadata: { state: "merged", merged: true },
        createdAt: "2026-06-15T10:00:00.000Z",
      },
    ],
    completedAt: "2026-06-15T11:00:00.000Z",
  });

  await store.recordWorkerRun({
    runId: "run-mcp-1",
    workItemId: "wi-mcp-1",
    stageName: "implement",
    workerName: "task-worker",
    driver: "claude-code",
    model: "claude-sonnet-4-5",
    sessionId: "sess-mcp-1",
    status: "completed",
    startedAt: "2026-06-15T10:00:00.000Z",
    finishedAt: "2026-06-15T10:05:00.000Z",
    usage: { inputTokens: 1500, outputTokens: 300, totalCostUsd: 0.42 },
  });

  await store.saveRunTranscript(
    "wi-mcp-1",
    "run-mcp-1",
    "{\"type\":\"assistant\",\"text\":\"hello — 🚀\"}\n",
  );
  await store.saveRunDiff(
    "wi-mcp-1",
    "run-mcp-1",
    "diff --git a/a.ts b/a.ts\n+export const ok = true;\n",
  );
  await store.appendEvent({
    id: "ev-mcp-1",
    workItemId: "wi-mcp-1",
    runId: "run-mcp-1",
    timestamp: "2026-06-15T10:00:01.000Z",
    type: "stage_completed",
    stageName: "implement",
    workerName: "task-worker",
    payload: { toStage: "end" },
  });
  await store.recordScore({
    id: "score-mcp-1",
    scorerSlug: "mcp-quality",
    scorerName: "MCP Quality",
    workItemId: "wi-mcp-1",
    workerRunId: "run-mcp-1",
    label: "pass",
    score: 1,
    passed: true,
    rationale: "Passed all checks",
    durationMs: 120,
    createdAt: "2026-06-15T11:01:00.000Z",
  });

  return store;
}

describe("FactoryMcpServer", () => {
  it("handles initialize, ping, tools/list, and all factory + tracker tools in memory", async () => {
    const stateDir = await makeTempDir("of-mcp-mem-");
    const store = await seedStoreFixture(stateDir);
    const trackers = createMockTrackerRegistry();

    const serverNoTrackers = createFactoryMcpServer({
      store,
      factoryName: "turbo-core",
    });
    const listNoTrackers = await serverNoTrackers.handleRequest({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/list",
    });
    const toolsNoTrackers = (
      listNoTrackers?.result as { readonly tools: ReadonlyArray<{ readonly name: string }> }
    ).tools.map((t) => t.name);
    expect(toolsNoTrackers).toEqual([
      "factory_list_runs",
      "factory_get_run",
      "factory_get_transcript",
      "factory_get_diff",
      "factory_list_scores",
      "factory_get_metrics",
      "factory_get_metrics_timeseries",
    ]);

    const unknownTrackerCall = await serverNoTrackers.handleRequest({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "tracker_search_issues", arguments: { provider: "linear" } },
    });
    expect(unknownTrackerCall?.error?.code).toBe(-32602);

    const server = new FactoryMcpServer({
      store,
      trackers,
      factoryName: "turbo-full",
    });

    const initResp = await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {} },
    });
    expect(initResp).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "turbo-full", version: "0.2.0" },
      },
    });

    const notifResp = await server.handleRequest({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(notifResp).toBeUndefined();

    const pingResp = await server.handleRequest({
      jsonrpc: "2.0",
      id: 2,
      method: "ping",
    });
    expect(pingResp?.result).toEqual({});

    const listResp = await server.handleRequest({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/list",
    });
    const toolNames = (
      listResp?.result as { readonly tools: ReadonlyArray<{ readonly name: string }> }
    ).tools.map((t) => t.name);
    expect(toolNames).toHaveLength(11);
    expect(toolNames).toContain("tracker_search_issues");
    expect(toolNames).toContain("tracker_get_issue");
    expect(toolNames).toContain("tracker_create_issue");
    expect(toolNames).toContain("tracker_comment_issue");

    const callTool = async (name: string, args?: Record<string, unknown>) => {
      const resp = await server.handleRequest({
        jsonrpc: "2.0",
        id: name,
        method: "tools/call",
        params: { name, arguments: args },
      });
      expect(resp?.error).toBeUndefined();
      const result = resp?.result as {
        readonly content: ReadonlyArray<{ readonly type: string; readonly text: string }>;
        readonly isError?: boolean;
      };
      return {
        isError: result.isError === true,
        data: JSON.parse(result.content[0]!.text) as Record<string, unknown>,
      };
    };

    const listRuns = await callTool("factory_list_runs", { status: "completed", limit: 5 });
    expect(listRuns.isError).toBe(false);
    expect(listRuns.data["total"]).toBe(1);

    const getRun = await callTool("factory_get_run", { workItemId: "wi-mcp-1" });
    expect(getRun.isError).toBe(false);
    expect((getRun.data["runs"] as unknown[]).length).toBe(1);
    expect((getRun.data["events"] as unknown[]).length).toBe(1);

    const getTranscript = await callTool("factory_get_transcript", {
      workItemId: "wi-mcp-1",
      runId: "run-mcp-1",
    });
    expect(getTranscript.data["transcript"]).toContain("hello — 🚀");

    const getDiff = await callTool("factory_get_diff", {
      workItemId: "wi-mcp-1",
      runId: "run-mcp-1",
    });
    expect(getDiff.data["diff"]).toContain("export const ok = true;");

    const listScores = await callTool("factory_list_scores", {
      workItemId: "wi-mcp-1",
      passed: true,
    });
    expect(listScores.data["total"]).toBe(1);

    const metrics = await callTool("factory_get_metrics");
    expect(metrics.data["mergedPullRequests"]).toBe(1);
    expect(metrics.data["mergeRate"]).toBe(1);
    expect(metrics.data["scorerPassRate"]).toBe(1);

    const timeseries = await callTool("factory_get_metrics_timeseries", {
      bucket: "week",
      limit: 4,
    });
    expect(timeseries.data["bucket"]).toBe("week");
    expect((timeseries.data["points"] as Array<{ bucketStart: string }>)[0]?.bucketStart).toBe(
      "2026-06-15",
    );

    const searchIssues = await callTool("tracker_search_issues", {
      provider: "linear",
      query: "stdio",
    });
    expect(searchIssues.data["total"]).toBe(1);

    const getIssue = await callTool("tracker_get_issue", {
      provider: "linear",
      issueIdOrKey: "LIN-42",
    });
    expect((getIssue.data["issue"] as { key: string }).key).toBe("LIN-42");

    const createIssue = await callTool("tracker_create_issue", {
      provider: "linear",
      projectOrRepo: "acme/turbo",
      title: "Sub-task 1",
      parentIssueId: "LIN-42",
      labels: ["subtask"],
    });
    expect((createIssue.data["issue"] as { key: string }).key).toBe("LIN-43");

    const commentIssue = await callTool("tracker_comment_issue", {
      provider: "linear",
      issueIdOrKey: "LIN-42",
      body: "Verified over MCP",
    });
    expect(commentIssue.data["commentId"]).toBe("comment-1");
  });

  it("fails closed with -32601/-32602 JSON-RPC errors and isError: true on domain failures", async () => {
    const stateDir = await makeTempDir("of-mcp-err-");
    const store = await seedStoreFixture(stateDir);
    const trackers = createMockTrackerRegistry();
    const server = createFactoryMcpServer({ store, trackers });

    const invalidReq = await server.handleRequest({ jsonrpc: "1.0", id: 1, method: "ping" });
    expect(invalidReq?.error?.code).toBe(-32600);

    const unknownMethod = await server.handleRequest({
      jsonrpc: "2.0",
      id: 2,
      method: "resources/read",
    });
    expect(unknownMethod?.error?.code).toBe(-32601);

    const missingToolName = await server.handleRequest({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {},
    });
    expect(missingToolName?.error?.code).toBe(-32602);

    const missingArg = await server.handleRequest({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "factory_get_run", arguments: {} },
    });
    expect(missingArg?.error?.code).toBe(-32602);

    const invalidBucket = await server.handleRequest({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "factory_get_metrics_timeseries", arguments: { bucket: "month" } },
    });
    expect(invalidBucket?.error?.code).toBe(-32602);

    const missingItem = await server.handleRequest({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "factory_get_run", arguments: { workItemId: "does-not-exist" } },
    });
    expect(missingItem?.error).toBeUndefined();
    expect((missingItem?.result as { isError?: boolean }).isError).toBe(true);

    const missingDiff = await server.handleRequest({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name: "factory_get_diff",
        arguments: { workItemId: "wi-mcp-1", runId: "missing-run" },
      },
    });
    expect((missingDiff?.result as { isError?: boolean }).isError).toBe(true);

    const unknownProvider = await server.handleRequest({
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "tracker_search_issues", arguments: { provider: "jira" } },
    });
    expect((unknownProvider?.result as { isError?: boolean }).isError).toBe(true);

    const missingIssue = await server.handleRequest({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: {
        name: "tracker_get_issue",
        arguments: { provider: "linear", issueIdOrKey: "LIN-999" },
      },
    });
    expect((missingIssue?.result as { isError?: boolean }).isError).toBe(true);

    const adapterThrows = await server.handleRequest({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: "tracker_create_issue",
        arguments: { provider: "linear", projectOrRepo: "acme/turbo", title: "BOOM" },
      },
    });
    expect((adapterThrows?.result as { isError?: boolean }).isError).toBe(true);
  });

  it("completes initialize -> tools/list -> tools/call over newline-delimited JSON-RPC stdio", async () => {
    const stateDir = await makeTempDir("of-mcp-ndjson-");
    const store = await seedStoreFixture(stateDir);
    const server = createFactoryMcpServer({ store, factoryName: "ndjson-factory" });

    const input = new PassThrough();
    const output = new PassThrough();
    const outChunks: Buffer[] = [];
    output.on("data", (chunk: Buffer | string) => {
      outChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8"));
    });

    const serving = server.serveStdio(input, output);

    input.write(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n",
    );
    input.write(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n",
    );
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
    input.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "factory_get_transcript",
          arguments: { workItemId: "wi-mcp-1", runId: "run-mcp-1" },
        },
      }) + "\n",
    );
    input.write("{bad json\n");
    input.end();

    await serving;

    const lines = Buffer.concat(outChunks)
      .toString("utf8")
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as JsonRpcResponse);

    expect(lines).toHaveLength(4);
    expect(lines[0]?.id).toBe(1);
    expect((lines[0]?.result as { protocolVersion: string }).protocolVersion).toBe(
      "2024-11-05",
    );
    expect(lines[1]?.id).toBe(2);
    expect((lines[1]?.result as { tools: unknown[] }).tools).toHaveLength(7);
    expect(lines[2]?.id).toBe(3);
    const transcriptPayload = JSON.parse(
      (lines[2]?.result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as { transcript: string };
    expect(transcriptPayload.transcript).toContain("hello — 🚀");
    expect(lines[3]?.error?.code).toBe(-32700);
  });

  it("completes initialize -> tools/list -> tools/call over Content-Length framed stdio with chunked UTF-8 reads", async () => {
    const stateDir = await makeTempDir("of-mcp-cl-");
    const store = await seedStoreFixture(stateDir);
    const trackers = createMockTrackerRegistry();
    const server = createFactoryMcpServer({
      store,
      trackers,
      factoryName: "cl-factory",
    });

    const input = new PassThrough();
    const output = new PassThrough();
    const outChunks: Buffer[] = [];
    output.on("data", (chunk: Buffer | string) => {
      outChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8"));
    });

    const serving = server.serveStdio(input, output);

    const frame = (msg: unknown) => {
      const json = JSON.stringify(msg);
      const bytes = Buffer.byteLength(json, "utf8");
      return `Content-Length: ${bytes}\r\nContent-Type: application/vscode-jsonrpc; charset=utf-8\r\n\r\n${json}`;
    };

    const payload = Buffer.from(
      [
        frame({ jsonrpc: "2.0", id: "init-1", method: "initialize" }),
        frame({ jsonrpc: "2.0", method: "notifications/initialized" }),
        frame({ jsonrpc: "2.0", id: "list-2", method: "tools/list" }),
        frame({
          jsonrpc: "2.0",
          id: "call-3",
          method: "tools/call",
          params: {
            name: "factory_get_run",
            arguments: { workItemId: "wi-mcp-1" },
          },
        }),
        frame({
          jsonrpc: "2.0",
          id: "call-4",
          method: "tools/call",
          params: {
            name: "tracker_create_issue",
            arguments: {
              provider: "linear",
              projectOrRepo: "acme/turbo",
              title: "UTF-8 title — 日本語 🚀",
            },
          },
        }),
      ].join(""),
      "utf8",
    );

    for (let offset = 0; offset < payload.length; offset += 7) {
      input.write(payload.subarray(offset, offset + 7));
    }
    input.end();

    await serving;

    const responses = parseContentLengthResponses(
      Buffer.concat(outChunks).toString("utf8"),
    );
    expect(responses).toHaveLength(4);
    expect(responses[0]?.id).toBe("init-1");
    expect((responses[0]?.result as { serverInfo: { name: string } }).serverInfo.name).toBe(
      "cl-factory",
    );
    expect(responses[1]?.id).toBe("list-2");
    expect((responses[1]?.result as { tools: unknown[] }).tools).toHaveLength(11);
    expect(responses[2]?.id).toBe("call-3");
    const runPayload = JSON.parse(
      (responses[2]?.result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as { workItem: { title: string } };
    expect(runPayload.workItem.title).toBe("Implement MCP server — 🚀");
    expect(responses[3]?.id).toBe("call-4");
    const createdIssue = JSON.parse(
      (responses[3]?.result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as { issue: { title: string } };
    expect(createdIssue.issue.title).toBe("UTF-8 title — 日本語 🚀");
  });
});
