import { stdin as processStdin, stdout as processStdout } from "node:process";
import type {
  IssueTrackerAdapter,
  IssueTrackerProvider,
  IssueTrackerRegistry,
  RunStore,
  WorkItemStatus,
} from "../contracts/index.js";

const MCP_PROTOCOL_VERSION = "2024-11-05";
const SERVER_VERSION = "0.2.0";

const JSON_RPC_PARSE_ERROR = -32700;
const JSON_RPC_INVALID_REQUEST = -32600;
const JSON_RPC_METHOD_NOT_FOUND = -32601;
const JSON_RPC_INVALID_PARAMS = -32602;
const JSON_RPC_INTERNAL_ERROR = -32603;

const VALID_WORK_ITEM_STATUSES: ReadonlySet<string> = new Set<WorkItemStatus>([
  "queued",
  "running",
  "waiting_human",
  "completed",
  "failed",
  "cancelled",
]);

export type JsonRpcId = string | number | null;

export interface JsonRpcErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id?: JsonRpcId;
  readonly method: string;
  readonly params?: unknown;
}

export interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId;
  readonly result?: unknown;
  readonly error?: JsonRpcErrorObject;
}

export interface McpToolTextContent {
  readonly type: "text";
  readonly text: string;
}

export interface McpToolCallResult {
  readonly content: readonly McpToolTextContent[];
  readonly isError?: boolean;
}

export interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export interface FactoryMcpServerDeps {
  readonly store: RunStore;
  readonly trackers?: IssueTrackerRegistry;
  readonly factoryName?: string;
}

type StdioFraming = "content-length" | "newline";

interface RegisteredTool {
  readonly definition: McpToolDefinition;
  readonly execute: (
    args: Readonly<Record<string, unknown>>,
  ) => Promise<McpToolCallResult>;
}

class InvalidParamsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidParamsError";
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidJsonRpcId(value: unknown): value is JsonRpcId {
  return (
    value === null ||
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function readOptionalString(
  args: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const value = args[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new InvalidParamsError(`Argument "${key}" must be a string`);
  }
  return value;
}

function requireNonEmptyString(
  args: Readonly<Record<string, unknown>>,
  key: string,
): string {
  const value = args[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new InvalidParamsError(
      `Argument "${key}" must be a non-empty string`,
    );
  }
  return value;
}

function readOptionalBoolean(
  args: Readonly<Record<string, unknown>>,
  key: string,
): boolean | undefined {
  const value = args[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    throw new InvalidParamsError(`Argument "${key}" must be a boolean`);
  }
  return value;
}

function readOptionalNonNegativeInt(
  args: Readonly<Record<string, unknown>>,
  key: string,
  min = 0,
): number | undefined {
  const value = args[key];
  if (value === undefined) {
    return undefined;
  }
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < min
  ) {
    throw new InvalidParamsError(
      `Argument "${key}" must be an integer >= ${min}`,
    );
  }
  return value;
}

function readOptionalStringArray(
  args: Readonly<Record<string, unknown>>,
  key: string,
): readonly string[] | undefined {
  const value = args[key];
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new InvalidParamsError(`Argument "${key}" must be an array of strings`);
  }
  for (const item of value) {
    if (typeof item !== "string") {
      throw new InvalidParamsError(
        `Argument "${key}" must be an array of strings`,
      );
    }
  }
  return value as readonly string[];
}

function toolSuccess(payload: unknown): McpToolCallResult {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(payload),
      },
    ],
  };
}

function toolError(message: string): McpToolCallResult {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({ error: message }),
      },
    ],
    isError: true,
  };
}

function jsonRpcError(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: data !== undefined ? { code, message, data } : { code, message },
  };
}

function jsonRpcSuccess(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    result,
  };
}

function resolveTrackerAdapter(
  trackers: IssueTrackerRegistry,
  provider: IssueTrackerProvider,
): IssueTrackerAdapter {
  if (!trackers.has(provider)) {
    throw new Error(`Issue tracker provider "${provider}" is not configured`);
  }
  return trackers.get(provider);
}

function findHeaderSeparator(
  buf: Buffer,
): { readonly index: number; readonly length: number } | undefined {
  const crlf = buf.indexOf("\r\n\r\n");
  const lf = buf.indexOf("\n\n");
  if (crlf === -1 && lf === -1) {
    return undefined;
  }
  if (crlf !== -1 && (lf === -1 || crlf < lf)) {
    return { index: crlf, length: 4 };
  }
  return { index: lf, length: 2 };
}

function parseContentLengthHeader(headerBlock: string): number | undefined {
  const lines = headerBlock.split(/\r?\n/);
  for (const line of lines) {
    const match = /^\s*content-length\s*:\s*(\d+)\s*$/i.exec(line);
    if (match?.[1] !== undefined) {
      const parsed = Number.parseInt(match[1], 10);
      if (Number.isSafeInteger(parsed) && parsed >= 0) {
        return parsed;
      }
    }
  }
  return undefined;
}

function encodeStdioFrame(
  response: JsonRpcResponse,
  framing: StdioFraming,
): string {
  const json = JSON.stringify(response);
  if (framing === "content-length") {
    const byteLength = Buffer.byteLength(json, "utf8");
    return `Content-Length: ${byteLength}\r\n\r\n${json}`;
  }
  return `${json}\n`;
}

/**
 * Zero-dependency MCP JSON-RPC 2.0 server exposing Open Factory run introspection and issue tracker tools.
 */
export class FactoryMcpServer {
  private readonly deps: FactoryMcpServerDeps;
  private readonly tools = new Map<string, RegisteredTool>();

  constructor(deps: FactoryMcpServerDeps) {
    this.deps = deps;
    this.registerFactoryTools();
    if (deps.trackers !== undefined) {
      this.registerTrackerTools(deps.trackers);
    }
  }

  private registerFactoryTools(): void {
    const { store } = this.deps;

    this.tools.set("factory_list_runs", {
      definition: {
        name: "factory_list_runs",
        description:
          "List factory work items (runs) optionally filtered by status and limit.",
        inputSchema: {
          type: "object",
          properties: {
            status: {
              type: "string",
              enum: [...VALID_WORK_ITEM_STATUSES],
            },
            limit: {
              type: "integer",
              minimum: 0,
            },
          },
          additionalProperties: false,
        },
      },
      execute: async (args) => {
        const status = readOptionalString(args, "status");
        if (status !== undefined && !VALID_WORK_ITEM_STATUSES.has(status)) {
          throw new InvalidParamsError(`Invalid work item status "${status}"`);
        }
        const limit = readOptionalNonNegativeInt(args, "limit", 0);
        const workItems = await store.listWorkItems({
          status: status as WorkItemStatus | undefined,
          limit,
        });
        return toolSuccess({ workItems, total: workItems.length });
      },
    });

    this.tools.set("factory_get_run", {
      definition: {
        name: "factory_get_run",
        description:
          "Get full details for a work item including child worker runs, events, and open gates.",
        inputSchema: {
          type: "object",
          properties: {
            workItemId: { type: "string" },
          },
          required: ["workItemId"],
          additionalProperties: false,
        },
      },
      execute: async (args) => {
        const workItemId = requireNonEmptyString(args, "workItemId");
        const workItem = await store.getWorkItem(workItemId);
        if (workItem === undefined) {
          return toolError(`Work item "${workItemId}" not found`);
        }
        const [runs, events, openGates] = await Promise.all([
          store.listWorkerRuns(workItemId),
          store.listEvents(workItemId),
          store.listOpenGates(workItemId),
        ]);
        return toolSuccess({ workItem, runs, events, openGates });
      },
    });

    this.tools.set("factory_get_transcript", {
      definition: {
        name: "factory_get_transcript",
        description: "Retrieve the persisted NDJSON transcript for a worker run.",
        inputSchema: {
          type: "object",
          properties: {
            workItemId: { type: "string" },
            runId: { type: "string" },
          },
          required: ["workItemId", "runId"],
          additionalProperties: false,
        },
      },
      execute: async (args) => {
        const workItemId = requireNonEmptyString(args, "workItemId");
        const runId = requireNonEmptyString(args, "runId");
        if (typeof store.getRunTranscript !== "function") {
          return toolError("RunStore does not support getRunTranscript");
        }
        const transcript = await store.getRunTranscript(workItemId, runId);
        if (transcript === undefined) {
          return toolError(
            `Transcript not found for work item "${workItemId}" run "${runId}"`,
          );
        }
        return toolSuccess({ workItemId, runId, transcript });
      },
    });

    this.tools.set("factory_get_diff", {
      definition: {
        name: "factory_get_diff",
        description: "Retrieve the persisted unified Git diff for a worker run.",
        inputSchema: {
          type: "object",
          properties: {
            workItemId: { type: "string" },
            runId: { type: "string" },
          },
          required: ["workItemId", "runId"],
          additionalProperties: false,
        },
      },
      execute: async (args) => {
        const workItemId = requireNonEmptyString(args, "workItemId");
        const runId = requireNonEmptyString(args, "runId");
        if (typeof store.getRunDiff !== "function") {
          return toolError("RunStore does not support getRunDiff");
        }
        const diff = await store.getRunDiff(workItemId, runId);
        if (diff === undefined) {
          return toolError(
            `Diff not found for work item "${workItemId}" run "${runId}"`,
          );
        }
        return toolSuccess({ workItemId, runId, diff });
      },
    });

    this.tools.set("factory_list_scores", {
      definition: {
        name: "factory_list_scores",
        description:
          "List scorer evaluations filtered by workItemId, scorerSlug, or pass/fail outcome.",
        inputSchema: {
          type: "object",
          properties: {
            workItemId: { type: "string" },
            scorerSlug: { type: "string" },
            passed: { type: "boolean" },
          },
          additionalProperties: false,
        },
      },
      execute: async (args) => {
        const workItemId = readOptionalString(args, "workItemId");
        const scorerSlug = readOptionalString(args, "scorerSlug");
        const passed = readOptionalBoolean(args, "passed");
        const scores = await store.listScores({
          workItemId,
          scorerSlug,
          passed,
        });
        return toolSuccess({ scores, total: scores.length });
      },
    });

    this.tools.set("factory_get_metrics", {
      definition: {
        name: "factory_get_metrics",
        description:
          "Get aggregate factory ROI metrics, merge rate, scorer pass rate, and per-worker breakdown.",
        inputSchema: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
      },
      execute: async () => {
        const metrics = await store.getMetricsSummary();
        return toolSuccess(metrics);
      },
    });

    this.tools.set("factory_get_metrics_timeseries", {
      definition: {
        name: "factory_get_metrics_timeseries",
        description:
          "Get chronological daily or weekly UTC ROI time-series buckets.",
        inputSchema: {
          type: "object",
          properties: {
            bucket: {
              type: "string",
              enum: ["day", "week"],
            },
            limit: {
              type: "integer",
              minimum: 0,
            },
          },
          additionalProperties: false,
        },
      },
      execute: async (args) => {
        const bucket = readOptionalString(args, "bucket");
        if (bucket !== undefined && bucket !== "day" && bucket !== "week") {
          throw new InvalidParamsError(
            `Argument "bucket" must be "day" or "week"`,
          );
        }
        const limit = readOptionalNonNegativeInt(args, "limit", 0);
        if (typeof store.getMetricsTimeseries !== "function") {
          return toolError("RunStore does not support getMetricsTimeseries");
        }
        const points = await store.getMetricsTimeseries({ bucket, limit });
        return toolSuccess({ bucket: bucket ?? "day", points });
      },
    });
  }

  private registerTrackerTools(trackers: IssueTrackerRegistry): void {
    this.tools.set("tracker_search_issues", {
      definition: {
        name: "tracker_search_issues",
        description: "Search issues across a configured issue tracker provider.",
        inputSchema: {
          type: "object",
          properties: {
            provider: { type: "string" },
            query: { type: "string" },
            state: { type: "string" },
            projectOrRepo: { type: "string" },
            labels: {
              type: "array",
              items: { type: "string" },
            },
            limit: {
              type: "integer",
              minimum: 1,
            },
          },
          required: ["provider"],
          additionalProperties: false,
        },
      },
      execute: async (args) => {
        const provider = requireNonEmptyString(args, "provider");
        const query = readOptionalString(args, "query");
        const state = readOptionalString(args, "state");
        const projectOrRepo = readOptionalString(args, "projectOrRepo");
        const labels = readOptionalStringArray(args, "labels");
        const limit = readOptionalNonNegativeInt(args, "limit", 1);
        const adapter = resolveTrackerAdapter(trackers, provider);
        const issues = await adapter.searchIssues({
          provider,
          query,
          state,
          projectOrRepo,
          labels,
          limit,
        });
        return toolSuccess({ issues, total: issues.length });
      },
    });

    this.tools.set("tracker_get_issue", {
      definition: {
        name: "tracker_get_issue",
        description: "Fetch a single issue by ID or key from an issue tracker.",
        inputSchema: {
          type: "object",
          properties: {
            provider: { type: "string" },
            issueIdOrKey: { type: "string" },
            projectOrRepo: { type: "string" },
          },
          required: ["provider", "issueIdOrKey"],
          additionalProperties: false,
        },
      },
      execute: async (args) => {
        const provider = requireNonEmptyString(args, "provider");
        const issueIdOrKey = requireNonEmptyString(args, "issueIdOrKey");
        const projectOrRepo = readOptionalString(args, "projectOrRepo");
        const adapter = resolveTrackerAdapter(trackers, provider);
        const issue = await adapter.getIssue(issueIdOrKey, projectOrRepo);
        if (issue === undefined) {
          return toolError(
            `Issue "${issueIdOrKey}" not found on provider "${provider}"`,
          );
        }
        return toolSuccess({ issue });
      },
    });

    this.tools.set("tracker_create_issue", {
      definition: {
        name: "tracker_create_issue",
        description: "Create a new issue or sub-task on an issue tracker.",
        inputSchema: {
          type: "object",
          properties: {
            provider: { type: "string" },
            projectOrRepo: { type: "string" },
            title: { type: "string" },
            description: { type: "string" },
            labels: {
              type: "array",
              items: { type: "string" },
            },
            parentIssueId: { type: "string" },
            assignee: { type: "string" },
          },
          required: ["provider", "projectOrRepo", "title"],
          additionalProperties: false,
        },
      },
      execute: async (args) => {
        const provider = requireNonEmptyString(args, "provider");
        const projectOrRepo = requireNonEmptyString(args, "projectOrRepo");
        const title = requireNonEmptyString(args, "title");
        const description = readOptionalString(args, "description");
        const labels = readOptionalStringArray(args, "labels");
        const parentIssueId = readOptionalString(args, "parentIssueId");
        const assignee = readOptionalString(args, "assignee");
        const adapter = resolveTrackerAdapter(trackers, provider);
        const issue = await adapter.createIssue({
          provider,
          projectOrRepo,
          title,
          description,
          labels,
          parentIssueId,
          assignee,
        });
        return toolSuccess({ issue });
      },
    });

    this.tools.set("tracker_comment_issue", {
      definition: {
        name: "tracker_comment_issue",
        description: "Post a comment on an existing issue.",
        inputSchema: {
          type: "object",
          properties: {
            provider: { type: "string" },
            issueIdOrKey: { type: "string" },
            body: { type: "string" },
            projectOrRepo: { type: "string" },
          },
          required: ["provider", "issueIdOrKey", "body"],
          additionalProperties: false,
        },
      },
      execute: async (args) => {
        const provider = requireNonEmptyString(args, "provider");
        const issueIdOrKey = requireNonEmptyString(args, "issueIdOrKey");
        const body = requireNonEmptyString(args, "body");
        const projectOrRepo = readOptionalString(args, "projectOrRepo");
        const adapter = resolveTrackerAdapter(trackers, provider);
        const result = await adapter.commentIssue({
          provider,
          projectOrRepo,
          issueIdOrKey,
          body,
        });
        return toolSuccess(result);
      },
    });
  }

  /**
   * Handle a single parsed JSON-RPC 2.0 request or notification in memory.
   */
  async handleRequest(msg: unknown): Promise<JsonRpcResponse | undefined> {
    if (!isPlainObject(msg)) {
      return jsonRpcError(
        null,
        JSON_RPC_INVALID_REQUEST,
        "Invalid Request: message must be a JSON object",
      );
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg["id"] !== undefined;
    const rawId = msg["id"];
    if (hasId && !isValidJsonRpcId(rawId)) {
      return jsonRpcError(
        null,
        JSON_RPC_INVALID_REQUEST,
        "Invalid Request: id must be a string, number, or null",
      );
    }
    const id: JsonRpcId = hasId ? (rawId as JsonRpcId) : null;

    if (msg["jsonrpc"] !== "2.0") {
      return jsonRpcError(
        id,
        JSON_RPC_INVALID_REQUEST,
        'Invalid Request: jsonrpc must be "2.0"',
      );
    }

    const method = msg["method"];
    if (typeof method !== "string" || method.trim().length === 0) {
      return jsonRpcError(
        id,
        JSON_RPC_INVALID_REQUEST,
        "Invalid Request: method must be a non-empty string",
      );
    }

    const params = msg["params"];

    if (method === "notifications/initialized") {
      if (params !== undefined && !isPlainObject(params)) {
        return hasId
          ? jsonRpcError(id, JSON_RPC_INVALID_PARAMS, "params must be an object")
          : undefined;
      }
      return hasId ? jsonRpcSuccess(id, {}) : undefined;
    }

    if (method === "initialize") {
      if (params !== undefined && !isPlainObject(params)) {
        return jsonRpcError(
          id,
          JSON_RPC_INVALID_PARAMS,
          "initialize params must be an object",
        );
      }
      const result = {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {
          tools: {},
        },
        serverInfo: {
          name: this.deps.factoryName ?? "turbo-factory-mcp",
          version: SERVER_VERSION,
        },
      };
      return hasId ? jsonRpcSuccess(id, result) : undefined;
    }

    if (method === "ping") {
      if (params !== undefined && !isPlainObject(params)) {
        return jsonRpcError(
          id,
          JSON_RPC_INVALID_PARAMS,
          "ping params must be an object",
        );
      }
      return hasId ? jsonRpcSuccess(id, {}) : undefined;
    }

    if (method === "tools/list") {
      if (params !== undefined && !isPlainObject(params)) {
        return jsonRpcError(
          id,
          JSON_RPC_INVALID_PARAMS,
          "tools/list params must be an object",
        );
      }
      const tools = [...this.tools.values()].map((tool) => tool.definition);
      return hasId ? jsonRpcSuccess(id, { tools }) : undefined;
    }

    if (method === "tools/call") {
      if (!isPlainObject(params)) {
        return jsonRpcError(
          id,
          JSON_RPC_INVALID_PARAMS,
          "tools/call requires a params object",
        );
      }
      const toolName = params["name"];
      if (typeof toolName !== "string" || toolName.trim().length === 0) {
        return jsonRpcError(
          id,
          JSON_RPC_INVALID_PARAMS,
          'tools/call requires a non-empty string "name"',
        );
      }
      const rawArgs = params["arguments"];
      if (rawArgs !== undefined && !isPlainObject(rawArgs)) {
        return jsonRpcError(
          id,
          JSON_RPC_INVALID_PARAMS,
          'tools/call "arguments" must be an object when provided',
        );
      }
      const registered = this.tools.get(toolName);
      if (registered === undefined) {
        return jsonRpcError(
          id,
          JSON_RPC_INVALID_PARAMS,
          `Unknown tool "${toolName}"`,
        );
      }
      const args = rawArgs ?? {};
      try {
        const result = await registered.execute(args);
        return hasId ? jsonRpcSuccess(id, result) : undefined;
      } catch (error) {
        if (error instanceof InvalidParamsError) {
          return jsonRpcError(id, JSON_RPC_INVALID_PARAMS, error.message);
        }
        const message = error instanceof Error ? error.message : String(error);
        return hasId ? jsonRpcSuccess(id, toolError(message)) : undefined;
      }
    }

    if (!hasId && method.startsWith("notifications/")) {
      return undefined;
    }

    return hasId
      ? jsonRpcError(
          id,
          JSON_RPC_METHOD_NOT_FOUND,
          `Method "${method}" not found`,
        )
      : jsonRpcError(
          null,
          JSON_RPC_METHOD_NOT_FOUND,
          `Method "${method}" not found`,
        );
  }

  /**
   * Serve MCP JSON-RPC 2.0 over stdio streams supporting both Content-Length framing and newline-delimited JSON.
   */
  serveStdio(
    input: NodeJS.ReadableStream = processStdin,
    output: NodeJS.WritableStream = processStdout,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
      let chain: Promise<void> = Promise.resolve();
      let settled = false;

      const enqueueRaw = (rawJson: string, framing: StdioFraming) => {
        chain = chain.then(async () => {
          let parsed: unknown;
          try {
            parsed = JSON.parse(rawJson);
          } catch {
            const errResp = jsonRpcError(
              null,
              JSON_RPC_PARSE_ERROR,
              "Parse error: invalid JSON",
            );
            output.write(encodeStdioFrame(errResp, framing), "utf8");
            return;
          }
          try {
            const response = await this.handleRequest(parsed);
            if (response !== undefined) {
              output.write(encodeStdioFrame(response, framing), "utf8");
            }
          } catch (error) {
            const message =
              error instanceof Error ? error.message : String(error);
            const fallbackId =
              isPlainObject(parsed) && isValidJsonRpcId(parsed["id"])
                ? parsed["id"]
                : null;
            const errResp = jsonRpcError(
              fallbackId,
              JSON_RPC_INTERNAL_ERROR,
              message,
            );
            output.write(encodeStdioFrame(errResp, framing), "utf8");
          }
        });
      };

      const skipLeadingWhitespace = () => {
        let offset = 0;
        while (offset < buffer.length) {
          const byte = buffer[offset];
          if (byte === 0x0d || byte === 0x0a || byte === 0x20 || byte === 0x09) {
            offset += 1;
          } else {
            break;
          }
        }
        if (offset > 0) {
          buffer = buffer.subarray(offset);
        }
      };

      const drainFrames = (isFinal: boolean) => {
        while (buffer.length > 0) {
          skipLeadingWhitespace();
          if (buffer.length === 0) {
            break;
          }

          const firstByte = buffer[0];
          if (firstByte === 0x7b || firstByte === 0x5b) {
            const nlIdx = buffer.indexOf(0x0a);
            if (nlIdx === -1) {
              if (!isFinal) {
                break;
              }
              const rawJson = buffer.toString("utf8").trim();
              buffer = Buffer.alloc(0);
              if (rawJson.length > 0) {
                enqueueRaw(rawJson, "newline");
              }
              break;
            }
            const lineBuf = buffer.subarray(0, nlIdx);
            buffer = buffer.subarray(nlIdx + 1);
            const rawJson = lineBuf.toString("utf8").trim();
            if (rawJson.length > 0) {
              enqueueRaw(rawJson, "newline");
            }
            continue;
          }

          const sep = findHeaderSeparator(buffer);
          const firstNewline = buffer.indexOf(0x0a);
          if (
            firstNewline !== -1 &&
            (sep === undefined || firstNewline < sep.index)
          ) {
            const firstLine = buffer.subarray(0, firstNewline).toString("utf8");
            if (!/^\s*[a-z0-9-]+\s*:/i.test(firstLine)) {
              buffer = buffer.subarray(firstNewline + 1);
              const trimmed = firstLine.trim();
              if (trimmed.length > 0) {
                enqueueRaw(trimmed, "newline");
              }
              continue;
            }
          }

          if (sep === undefined) {
            if (!isFinal) {
              break;
            }
            const leftover = buffer.toString("utf8").trim();
            buffer = Buffer.alloc(0);
            if (leftover.length > 0) {
              enqueueRaw(leftover, "newline");
            }
            break;
          }

          const headerBlock = buffer.subarray(0, sep.index).toString("ascii");
          const contentLength = parseContentLengthHeader(headerBlock);
          const bodyStart = sep.index + sep.length;

          if (contentLength === undefined) {
            buffer = buffer.subarray(bodyStart);
            enqueueRaw("{invalid-header", "content-length");
            continue;
          }

          if (buffer.length < bodyStart + contentLength) {
            if (!isFinal) {
              break;
            }
            buffer = Buffer.alloc(0);
            enqueueRaw("{truncated-body", "content-length");
            break;
          }

          const bodyBuf = buffer.subarray(bodyStart, bodyStart + contentLength);
          buffer = buffer.subarray(bodyStart + contentLength);
          enqueueRaw(bodyBuf.toString("utf8"), "content-length");
        }
      };

      const cleanup = () => {
        input.off("data", onData);
        input.off("end", onEnd);
        input.off("error", onError);
      };

      const onData = (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
        buffer = Buffer.concat([buffer, buf]);
        drainFrames(false);
      };

      const onEnd = () => {
        if (settled) {
          return;
        }
        settled = true;
        drainFrames(true);
        cleanup();
        void chain.then(() => resolve(), reject);
      };

      const onError = (error: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(error);
      };

      input.on("data", onData);
      input.on("end", onEnd);
      input.on("error", onError);
    });
  }
}

/**
 * Create a FactoryMcpServer instance wired to a RunStore and optional IssueTrackerRegistry.
 */
export function createFactoryMcpServer(
  deps: FactoryMcpServerDeps,
): FactoryMcpServer {
  return new FactoryMcpServer(deps);
}
