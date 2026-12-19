import { createHash, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import type {
  AutomationRouter,
  BlueprintEngine,
  BlueprintGraph,
  CompiledFactory,
  FactoryApiServer,
  RunStore,
  ScorerEngine,
  ServerAddress,
  TelemetryReporter,
  WebhookIngress,
  WorkItemRecord,
  WorkItemStatus,
} from "../contracts/index.js";
import {
  buildBlueprintGraph,
  renderBlueprintDot,
  renderBlueprintMermaid,
} from "./blueprint-graph.js";

export { buildBlueprintGraph, renderBlueprintDot, renderBlueprintMermaid };

const DEFAULT_MAX_BODY_BYTES = 5 * 1024 * 1024;
const DEFAULT_TIMESERIES_LIMIT = 30;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const VALID_WORK_ITEM_STATUSES = new Set<WorkItemStatus>([
  "queued",
  "running",
  "waiting_human",
  "completed",
  "failed",
  "cancelled",
]);

class PayloadTooLargeError extends Error {
  constructor() {
    super("Request body exceeds maximum allowed size");
    this.name = "PayloadTooLargeError";
  }
}

class BadRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BadRequestError";
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new BadRequestError("Malformed URL path encoding");
  }
}

async function readRawBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total > maxBytes) {
      throw new PayloadTooLargeError();
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function parseJsonObject(raw: Buffer, allowEmpty: boolean): Record<string, unknown> {
  const text = raw.toString("utf8").trim();
  if (text.length === 0) {
    if (allowEmpty) {
      return {};
    }
    throw new BadRequestError("Request body must be valid JSON object");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new BadRequestError("Request body contains invalid JSON");
  }
  if (!isPlainObject(parsed)) {
    throw new BadRequestError("Request body must be a JSON object");
  }
  return parsed;
}

function readOptionalString(
  obj: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const val = obj[key];
  if (val === undefined) {
    return undefined;
  }
  if (typeof val !== "string") {
    throw new BadRequestError(`Field "${key}" must be a string`);
  }
  return val;
}

function readOptionalStringRecord(
  obj: Readonly<Record<string, unknown>>,
  key: string,
): Record<string, string> | undefined {
  const val = obj[key];
  if (val === undefined) {
    return undefined;
  }
  if (!isPlainObject(val)) {
    throw new BadRequestError(`Field "${key}" must be an object of strings`);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(val)) {
    if (typeof v !== "string") {
      throw new BadRequestError(`Field "${key}.${k}" must be a string`);
    }
    out[k] = v;
  }
  return out;
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  const unwrapped =
    normalized.startsWith("[") && normalized.endsWith("]")
      ? normalized.slice(1, -1)
      : normalized;
  return LOOPBACK_HOSTS.has(unwrapped);
}

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function verifyBearerToken(
  authHeader: string | undefined,
  expectedToken: string,
): boolean {
  if (authHeader === undefined) {
    return false;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  if (match === null || match[1] === undefined) {
    return false;
  }
  return timingSafeEqual(sha256Digest(match[1]), sha256Digest(expectedToken));
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload, "utf8"),
    ...extraHeaders,
  });
  res.end(payload);
}

function sendText(
  res: ServerResponse,
  statusCode: number,
  body: string,
  contentType = "text/plain; charset=utf-8",
): void {
  res.writeHead(statusCode, {
    "content-type": contentType,
    "content-length": Buffer.byteLength(body, "utf8"),
  });
  res.end(body);
}

export interface FactoryApiServerOptions {
  readonly factory: CompiledFactory;
  readonly store: RunStore;
  readonly engine: BlueprintEngine;
  readonly webhookIngress: WebhookIngress;
  readonly automationRouter: AutomationRouter;
  readonly host?: string;
  readonly port?: number;
  readonly maxBodyBytes?: number;
  readonly telemetry?: TelemetryReporter;
  readonly authToken?: string;
  readonly allowUnauthenticatedPublicBind?: boolean;
  readonly scorerEngine?: ScorerEngine;
}

/**
 * Zero-dependency node:http server exposing webhook ingress, blueprint projection, and run introspection APIs.
 */
export class DefaultFactoryApiServer implements FactoryApiServer {
  private readonly options: FactoryApiServerOptions;
  private readonly host: string;
  private readonly port: number;
  private readonly maxBodyBytes: number;
  private server?: Server;
  private boundAddress?: ServerAddress;
  private blueprintGraph?: BlueprintGraph;

  constructor(options: FactoryApiServerOptions) {
    this.options = options;
    this.host = options.host ?? "127.0.0.1";
    this.port = options.port ?? 0;
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  }

  private resolveEffectiveAuthToken(): string | undefined {
    const raw = this.options.authToken ?? process.env["TURBO_API_TOKEN"];
    if (raw === undefined) {
      return undefined;
    }
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }

  private getBlueprintGraph(): BlueprintGraph {
    if (this.blueprintGraph === undefined) {
      this.blueprintGraph = buildBlueprintGraph(this.options.factory);
    }
    return this.blueprintGraph;
  }

  private async maybeAutoScore(workItems: readonly WorkItemRecord[]): Promise<void> {
    const scorerEngine = this.options.scorerEngine;
    if (scorerEngine === undefined) {
      return;
    }
    for (const workItem of workItems) {
      if (workItem.status !== "completed") {
        continue;
      }
      try {
        await scorerEngine.evaluateEligible({
          factory: this.options.factory,
          workItem,
        });
      } catch (err) {
        this.options.telemetry?.captureException(err, {
          component: "api-server",
          phase: "auto-score",
          workItemId: workItem.id,
        });
      }
    }
  }

  async start(): Promise<ServerAddress> {
    if (this.boundAddress !== undefined) {
      return this.boundAddress;
    }
    const effectiveToken = this.resolveEffectiveAuthToken();
    if (
      !isLoopbackHost(this.host) &&
      effectiveToken === undefined &&
      this.options.allowUnauthenticatedPublicBind !== true
    ) {
      throw new Error(
        `Refusing to bind API server to non-loopback host "${this.host}" without authentication. Configure authToken / TURBO_API_TOKEN or explicitly set allowUnauthenticatedPublicBind: true.`,
      );
    }
    const server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this.port, this.host);
    });

    const rawAddr = server.address() as AddressInfo | null;
    if (rawAddr === null || typeof rawAddr === "string") {
      await this.stop();
      throw new Error("Failed to determine bound server address");
    }
    const displayHost =
      this.host === "0.0.0.0" || this.host === "::" ? "127.0.0.1" : this.host;
    this.boundAddress = {
      port: rawAddr.port,
      url: `http://${displayHost}:${rawAddr.port}`,
    };
    return this.boundAddress;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.boundAddress = undefined;
    if (server === undefined) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err !== undefined) {
          reject(err);
        } else {
          resolve();
        }
      });
    });
  }

  address(): ServerAddress | undefined {
    return this.boundAddress;
  }

  private async handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    const rawUrl = req.url ?? "/";
    let pathname = rawUrl;
    try {
      pathname = new URL(rawUrl, "http://localhost").pathname;
    } catch {
      pathname = rawUrl;
    }
    const telemetry = this.options.telemetry;
    const execute = async (): Promise<void> => {
      try {
        const parsedUrl = new URL(rawUrl, "http://localhost");
        const segments = parsedUrl.pathname
          .split("/")
          .filter((segment) => segment.length > 0);

        if (segments.length === 1 && segments[0] === "healthz") {
          if (method !== "GET") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          sendJson(res, 200, {
            status: "ok",
            factory: this.options.factory.name,
            schemaVersion: this.options.factory.schemaVersion,
          });
          return;
        }

        if (segments.length === 2 && segments[0] === "webhooks") {
          if (method !== "POST") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          const webhookName = decodeSegment(segments[1] ?? "");
          const rawBody = await readRawBody(req, this.maxBodyBytes);
          const result = await this.options.webhookIngress.verifyAndIngest({
            factory: this.options.factory,
            webhookName,
            method,
            url: rawUrl,
            headers: req.headers,
            rawBody,
          });
          if (!result.valid || result.event === undefined) {
            telemetry?.recordMetric("count", "factory.webhook.rejected", 1, {
              webhook: webhookName,
              status: result.statusCode,
            });
            sendJson(res, result.statusCode, {
              ok: false,
              webhookName: result.webhookName,
              ...(result.deliveryId !== undefined
                ? { deliveryId: result.deliveryId }
                : {}),
              ...(result.replay !== undefined ? { replay: result.replay } : {}),
              ...(result.reason !== undefined ? { reason: result.reason } : {}),
            });
            return;
          }
          const workItems = await this.options.automationRouter.dispatch(
            this.options.factory,
            result.event,
          );
          await this.maybeAutoScore(workItems);
          telemetry?.recordMetric("count", "factory.webhook.accepted", 1, {
            webhook: webhookName,
            dispatched: workItems.length,
          });
          sendJson(res, 202, {
            ok: true,
            webhookName: result.webhookName,
            ...(result.deliveryId !== undefined
              ? { deliveryId: result.deliveryId }
              : {}),
            eventId: result.event.id,
            dispatchedWorkItemIds: workItems.map((item) => item.id),
            workItems,
          });
          return;
        }

        if (segments[0] === "api" && segments[1] === "v1") {
          const effectiveToken = this.resolveEffectiveAuthToken();
          if (
            effectiveToken !== undefined &&
            !verifyBearerToken(req.headers.authorization, effectiveToken)
          ) {
            sendJson(
              res,
              401,
              { error: "Unauthorized" },
              { "www-authenticate": "Bearer" },
            );
            return;
          }
          await this.handleApiV1(method, segments.slice(2), parsedUrl, req, res);
          return;
        }

        sendJson(res, 404, { error: "Not found" });
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          sendJson(res, 413, { error: err.message });
          return;
        }
        if (err instanceof BadRequestError) {
          sendJson(res, 400, { error: err.message });
          return;
        }
        telemetry?.captureException(err, {
          component: "api-server",
          method,
          path: pathname,
        });
        const message = err instanceof Error ? err.message : "Internal server error";
        sendJson(res, 500, { error: message });
      }
    };

    if (telemetry?.enabled) {
      await telemetry.withSpan(
        {
          name: `${method} ${pathname}`,
          op: "http.server",
          attributes: {
            "http.request.method": method,
            "url.path": pathname,
          },
        },
        execute,
      );
      return;
    }

    await execute();
  }

  private async handleApiV1(
    method: string,
    rest: readonly string[],
    parsedUrl: URL,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const resource = rest[0];

    if (resource === "blueprint" && rest.length === 1) {
      if (method !== "GET") {
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      const format = parsedUrl.searchParams.get("format") ?? "json";
      const graph = this.getBlueprintGraph();
      if (format === "json") {
        sendJson(res, 200, graph);
        return;
      }
      if (format === "mermaid") {
        sendText(res, 200, renderBlueprintMermaid(graph));
        return;
      }
      if (format === "dot") {
        sendText(res, 200, renderBlueprintDot(graph));
        return;
      }
      throw new BadRequestError(
        `Query parameter "format" must be one of "json", "mermaid", or "dot"`,
      );
    }

    if (resource === "metrics" && rest.length === 1) {
      if (method !== "GET") {
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      const summary = await this.options.store.getMetricsSummary();
      sendJson(res, 200, summary);
      return;
    }

    if (resource === "metrics" && rest.length === 2 && rest[1] === "timeseries") {
      if (method !== "GET") {
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      const bucketRaw = parsedUrl.searchParams.get("bucket") ?? "day";
      if (bucketRaw !== "day" && bucketRaw !== "week") {
        throw new BadRequestError('Query parameter "bucket" must be "day" or "week"');
      }
      const limitRaw = parsedUrl.searchParams.get("limit");
      let limit = DEFAULT_TIMESERIES_LIMIT;
      if (limitRaw !== null) {
        if (!/^\d+$/.test(limitRaw)) {
          throw new BadRequestError('Query parameter "limit" must be a positive integer');
        }
        limit = Number.parseInt(limitRaw, 10);
        if (limit <= 0) {
          throw new BadRequestError('Query parameter "limit" must be a positive integer');
        }
      }
      const items =
        (await this.options.store.getMetricsTimeseries?.({
          bucket: bucketRaw,
          limit,
        })) ?? [];
      sendJson(res, 200, { bucket: bucketRaw, items });
      return;
    }

    if (resource === "scores" && rest.length === 1) {
      if (method !== "GET") {
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      const workItemId = parsedUrl.searchParams.get("workItemId") ?? undefined;
      const scorerSlug = parsedUrl.searchParams.get("scorerSlug") ?? undefined;
      const passedRaw = parsedUrl.searchParams.get("passed");
      let passed: boolean | undefined;
      if (passedRaw !== null) {
        if (passedRaw === "true") {
          passed = true;
        } else if (passedRaw === "false") {
          passed = false;
        } else {
          throw new BadRequestError('Query parameter "passed" must be true or false');
        }
      }
      const items = await this.options.store.listScores({
        ...(workItemId !== undefined ? { workItemId } : {}),
        ...(scorerSlug !== undefined ? { scorerSlug } : {}),
        ...(passed !== undefined ? { passed } : {}),
      });
      sendJson(res, 200, { items });
      return;
    }

    if (resource === "gates" && rest.length === 1) {
      if (method !== "GET") {
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      const workItemId = parsedUrl.searchParams.get("workItemId") ?? undefined;
      const items = await this.options.store.listOpenGates(workItemId);
      sendJson(res, 200, { items });
      return;
    }

    if (resource === "work-items") {
      await this.handleWorkItemsRoute(method, rest.slice(1), parsedUrl, req, res);
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  }

  private async handleWorkItemsRoute(
    method: string,
    tail: readonly string[],
    parsedUrl: URL,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (tail.length === 0) {
      if (method === "GET") {
        const statusRaw = parsedUrl.searchParams.get("status");
        let status: WorkItemStatus | undefined;
        if (statusRaw !== null) {
          if (!VALID_WORK_ITEM_STATUSES.has(statusRaw as WorkItemStatus)) {
            throw new BadRequestError(`Invalid work item status "${statusRaw}"`);
          }
          status = statusRaw as WorkItemStatus;
        }
        const limitRaw = parsedUrl.searchParams.get("limit");
        let limit: number | undefined;
        if (limitRaw !== null) {
          if (!/^\d+$/.test(limitRaw)) {
            throw new BadRequestError('Query parameter "limit" must be a positive integer');
          }
          limit = Number.parseInt(limitRaw, 10);
        }
        const items = await this.options.store.listWorkItems({
          ...(status !== undefined ? { status } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        sendJson(res, 200, { items });
        return;
      }
      if (method === "POST") {
        const body = parseJsonObject(await readRawBody(req, this.maxBodyBytes), false);
        const prompt = readOptionalString(body, "prompt");
        if (prompt === undefined || prompt.trim().length === 0) {
          throw new BadRequestError('Field "prompt" is required');
        }
        const title = readOptionalString(body, "title");
        const entryStage = readOptionalString(body, "entryStage");
        const entryWorker = readOptionalString(body, "entryWorker");
        const automationName = readOptionalString(body, "automationName");
        const baseRefs = readOptionalStringRecord(body, "baseRefs");
        let context: Readonly<Record<string, unknown>> | undefined;
        if (body["context"] !== undefined) {
          if (!isPlainObject(body["context"])) {
            throw new BadRequestError('Field "context" must be a JSON object');
          }
          context = body["context"];
        }
        const record = await this.options.engine.startWorkItem({
          factory: this.options.factory,
          prompt,
          ...(title !== undefined ? { title } : {}),
          ...(entryStage !== undefined ? { entryStage } : {}),
          ...(entryWorker !== undefined ? { entryWorker } : {}),
          ...(automationName !== undefined ? { automationName } : {}),
          ...(context !== undefined ? { context } : {}),
          ...(baseRefs !== undefined ? { baseRefs } : {}),
        });
        await this.maybeAutoScore([record]);
        sendJson(res, 201, record);
        return;
      }
      sendJson(res, 405, { error: "Method not allowed" });
      return;
    }

    const workItemId = decodeSegment(tail[0] ?? "");

    if (tail.length === 1) {
      if (method !== "GET") {
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      const item = await this.options.store.getWorkItem(workItemId);
      if (item === undefined) {
        sendJson(res, 404, { error: `Work item "${workItemId}" not found` });
        return;
      }
      sendJson(res, 200, item);
      return;
    }

    if (tail.length === 2 && tail[1] === "runs") {
      if (method !== "GET") {
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      const item = await this.options.store.getWorkItem(workItemId);
      if (item === undefined) {
        sendJson(res, 404, { error: `Work item "${workItemId}" not found` });
        return;
      }
      const items = await this.options.store.listWorkerRuns(workItemId);
      sendJson(res, 200, { items });
      return;
    }

    if (
      tail.length === 4 &&
      tail[1] === "runs" &&
      (tail[3] === "transcript" || tail[3] === "diff")
    ) {
      if (method !== "GET") {
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      const runId = decodeSegment(tail[2] ?? "");
      const artifactKind = tail[3];
      const item = await this.options.store.getWorkItem(workItemId);
      if (item === undefined) {
        sendJson(res, 404, { error: `Work item "${workItemId}" not found` });
        return;
      }
      const content =
        artifactKind === "transcript"
          ? await this.options.store.getRunTranscript?.(workItemId, runId)
          : await this.options.store.getRunDiff?.(workItemId, runId);
      if (content === undefined) {
        sendJson(res, 404, {
          error: `Run ${artifactKind} for "${runId}" on work item "${workItemId}" not found`,
        });
        return;
      }
      sendText(res, 200, content);
      return;
    }

    if (tail.length === 2 && tail[1] === "events") {
      if (method !== "GET") {
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      const item = await this.options.store.getWorkItem(workItemId);
      if (item === undefined) {
        sendJson(res, 404, { error: `Work item "${workItemId}" not found` });
        return;
      }
      const since = parsedUrl.searchParams.get("since") ?? undefined;
      const items = await this.options.store.listEvents(workItemId, since);
      sendJson(res, 200, { items });
      return;
    }

    if (tail.length === 2 && tail[1] === "cancel") {
      if (method !== "POST") {
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      const item = await this.options.store.getWorkItem(workItemId);
      if (item === undefined) {
        sendJson(res, 404, { error: `Work item "${workItemId}" not found` });
        return;
      }
      const body = parseJsonObject(await readRawBody(req, this.maxBodyBytes), true);
      const reason = readOptionalString(body, "reason");
      const updated = await this.options.engine.cancelWorkItem(workItemId, reason);
      sendJson(res, 200, updated);
      return;
    }

    if (tail.length === 2 && tail[1] === "followups") {
      if (method !== "POST") {
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      const item = await this.options.store.getWorkItem(workItemId);
      if (item === undefined) {
        sendJson(res, 404, { error: `Work item "${workItemId}" not found` });
        return;
      }
      const body = parseJsonObject(await readRawBody(req, this.maxBodyBytes), false);
      const prompt = readOptionalString(body, "prompt");
      if (prompt === undefined || prompt.trim().length === 0) {
        throw new BadRequestError('Field "prompt" is required');
      }
      const author = readOptionalString(body, "author");
      const updated = await this.options.engine.sendFollowup({
        factory: this.options.factory,
        workItemId,
        prompt,
        ...(author !== undefined ? { author } : {}),
      });
      sendJson(res, 200, updated);
      return;
    }

    if (tail.length === 2 && tail[1] === "ask-foreman") {
      if (method !== "POST") {
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      const item = await this.options.store.getWorkItem(workItemId);
      if (item === undefined) {
        sendJson(res, 404, { error: `Work item "${workItemId}" not found` });
        return;
      }
      const body = parseJsonObject(await readRawBody(req, this.maxBodyBytes), false);
      const question = readOptionalString(body, "question");
      if (question === undefined || question.trim().length === 0) {
        throw new BadRequestError('Field "question" is required');
      }
      if (this.options.engine.askForeman !== undefined) {
        const response = await this.options.engine.askForeman({
          factory: this.options.factory,
          workItemId,
          question,
        });
        sendJson(res, 200, response);
        return;
      }
      const stagePart =
        item.currentStage !== undefined ? ` at stage "${item.currentStage}"` : "";
      const workerPart =
        item.activeWorker !== undefined ? ` assigned to worker "${item.activeWorker}"` : "";
      const summaryPart =
        item.foremanSummary !== undefined ? ` Summary: ${item.foremanSummary}` : "";
      sendJson(res, 200, {
        answer: `Work item "${item.title}" (${item.id}) is currently "${item.status}"${stagePart}${workerPart}.${summaryPart}`,
        status: item.status,
        ...(item.currentStage !== undefined ? { currentStage: item.currentStage } : {}),
        ...(item.activeWorker !== undefined ? { activeWorker: item.activeWorker } : {}),
      });
      return;
    }

    if (tail.length === 4 && tail[1] === "gates" && tail[3] === "resume") {
      if (method !== "POST") {
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      const gateId = decodeSegment(tail[2] ?? "");
      const item = await this.options.store.getWorkItem(workItemId);
      if (item === undefined) {
        sendJson(res, 404, { error: `Work item "${workItemId}" not found` });
        return;
      }
      const gate = await this.options.store.getGateCheckpoint(gateId);
      if (gate === undefined || gate.workItemId !== workItemId) {
        sendJson(res, 404, {
          error: `Gate "${gateId}" not found for work item "${workItemId}"`,
        });
        return;
      }
      const body = parseJsonObject(await readRawBody(req, this.maxBodyBytes), false);
      const answer = readOptionalString(body, "answer");
      if (answer === undefined || answer.trim().length === 0) {
        throw new BadRequestError('Field "answer" is required');
      }
      const answeredBy = readOptionalString(body, "answeredBy");
      const updated = await this.options.engine.resumeGate({
        factory: this.options.factory,
        workItemId,
        gateId,
        answer,
        ...(answeredBy !== undefined ? { answeredBy } : {}),
      });
      await this.maybeAutoScore([updated]);
      sendJson(res, 200, updated);
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  }
}

export function createFactoryApiServer(
  options: FactoryApiServerOptions,
): FactoryApiServer {
  return new DefaultFactoryApiServer(options);
}
