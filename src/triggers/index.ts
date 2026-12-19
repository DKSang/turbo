import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type {
  AutomationRouter,
  CompiledAutomation,
  CompiledFactory,
  CompiledTrigger,
  CronScheduler,
  InboundEvent,
  RunArtifact,
  RunStore,
  ScheduledJobInfo,
  WebhookIngress,
  WebhookSignatureScheme,
  WebhookVerifyResult,
  WorkItemRecord,
  AutomationMatch,
  BlueprintEngine,
} from "../contracts/index.js";

const MAX_FILTER_DEPTH = 10;
const DEFAULT_REPLAY_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_SKEW_SECONDS = 300;
const DEFAULT_POLL_INTERVAL_MS = 15_000;
const MAX_CRON_LOOKAHEAD_MINUTES = 366 * 24 * 60;

const OPERATOR_KEYS = new Set(["in", "not_in", "exists", "contains"]);
const WEBHOOK_SELECTOR_KEYS = new Set(["webhooks", "webhook", "webhook_ids"]);
const FORBIDDEN_DELIVERY_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-webhook-token",
]);

const CRON_ALIASES: Readonly<Record<string, string>> = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
};

const EVERY_UNITS_MS: Readonly<Record<string, number>> = {
  s: 1000,
  m: 60_000,
  h: 3_600_000,
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJsonObject(filePath: string): Record<string, unknown> | undefined {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  const parsed: unknown = JSON.parse(raw);
  if (!isPlainObject(parsed)) {
    throw new Error(`Expected JSON object in state file "${filePath}"`);
  }
  return parsed;
}

function writeJsonAtomic(
  filePath: string,
  data: Readonly<Record<string, unknown>>,
): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  writeFileSync(tempPath, JSON.stringify(data, null, 2), "utf8");
  renameSync(tempPath, filePath);
}

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function serializePayloadSafely(payload: Readonly<Record<string, unknown>>): string {
  const seen = new WeakSet<object>();
  try {
    const raw = JSON.stringify(
      payload,
      (_key, val: unknown) => {
        if (typeof val === "bigint") {
          return val.toString();
        }
        if (typeof val === "object" && val !== null) {
          if (seen.has(val)) {
            return "[Circular]";
          }
          seen.add(val);
        }
        return val;
      },
      2,
    );
    return raw.replaceAll(/<\/untrusted-event-payload/gi, "<\\/untrusted-event-payload");
  } catch {
    return "{}";
  }
}

function wrapUntrustedEventPayload(
  automationPrompt: string,
  event: InboundEvent,
): string {
  const serialized = serializePayloadSafely(event.payload);
  const fence = [
    `<untrusted-event-payload provider="${escapeXmlAttr(event.provider)}" event="${escapeXmlAttr(event.event)}">`,
    serialized,
    "</untrusted-event-payload>",
  ].join("\n");
  const trimmed = automationPrompt.trimEnd();
  return trimmed.length > 0 ? `${trimmed}\n\n${fence}` : fence;
}

function exceedsMaxDepth(
  value: unknown,
  currentDepth: number,
  seen: WeakSet<object>,
): boolean {
  if (currentDepth > MAX_FILTER_DEPTH) {
    return true;
  }
  if (typeof value !== "object" || value === null) {
    return false;
  }
  if (seen.has(value)) {
    return true;
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      for (const item of value) {
        if (exceedsMaxDepth(item, currentDepth + 1, seen)) {
          return true;
        }
      }
      return false;
    }
    for (const key of Object.keys(value)) {
      const child = (value as Record<string, unknown>)[key];
      if (exceedsMaxDepth(child, currentDepth + 1, seen)) {
        return true;
      }
    }
    return false;
  } finally {
    seen.delete(value);
  }
}

function isOperatorObject(obj: Record<string, unknown>): boolean {
  const keys = Object.keys(obj);
  return keys.length > 0 && keys.every((key) => OPERATOR_KEYS.has(key));
}

function valuesEqual(
  left: unknown,
  right: unknown,
  depth: number,
  seen: WeakSet<object>,
): boolean {
  if (depth > MAX_FILTER_DEPTH) {
    return false;
  }
  if (left === right) {
    return true;
  }
  if (typeof left !== typeof right || left === null || right === null) {
    return false;
  }
  if (typeof left !== "object" || typeof right !== "object") {
    return false;
  }
  if (seen.has(left)) {
    return false;
  }
  seen.add(left);
  try {
    if (Array.isArray(left) && Array.isArray(right)) {
      if (left.length !== right.length) {
        return false;
      }
      for (let i = 0; i < left.length; i += 1) {
        if (!valuesEqual(left[i], right[i], depth + 1, seen)) {
          return false;
        }
      }
      return true;
    }
    if (Array.isArray(left) || Array.isArray(right)) {
      return false;
    }
    const leftRecord = left as Record<string, unknown>;
    const rightRecord = right as Record<string, unknown>;
    const leftKeys = Object.keys(leftRecord);
    const rightKeys = Object.keys(rightRecord);
    if (leftKeys.length !== rightKeys.length) {
      return false;
    }
    for (const key of leftKeys) {
      if (!Object.hasOwn(rightRecord, key)) {
        return false;
      }
      if (!valuesEqual(leftRecord[key], rightRecord[key], depth + 1, seen)) {
        return false;
      }
    }
    return true;
  } finally {
    seen.delete(left);
  }
}

function matchOperatorObject(
  ops: Record<string, unknown>,
  actual: unknown,
  present: boolean,
  depth: number,
  seen: WeakSet<object>,
): boolean {
  if (depth > MAX_FILTER_DEPTH) {
    return false;
  }
  for (const op of Object.keys(ops)) {
    const operand = ops[op];
    if (op === "exists") {
      if (typeof operand !== "boolean") {
        return false;
      }
      const doesExist = present && actual !== undefined;
      if (doesExist !== operand) {
        return false;
      }
      continue;
    }
    if (op === "in") {
      if (!Array.isArray(operand) || !present) {
        return false;
      }
      if (exceedsMaxDepth(actual, depth, new WeakSet<object>())) {
        return false;
      }
      const matched = operand.some((item) =>
        valuesEqual(actual, item, depth + 1, seen),
      );
      if (!matched) {
        return false;
      }
      continue;
    }
    if (op === "not_in") {
      if (!Array.isArray(operand)) {
        return false;
      }
      if (!present) {
        continue;
      }
      if (exceedsMaxDepth(actual, depth, new WeakSet<object>())) {
        return false;
      }
      const forbidden = operand.some((item) =>
        valuesEqual(actual, item, depth + 1, seen),
      );
      if (forbidden) {
        return false;
      }
      continue;
    }
    if (op === "contains") {
      if (!present) {
        return false;
      }
      if (typeof actual === "string") {
        if (typeof operand !== "string" || !actual.includes(operand)) {
          return false;
        }
        continue;
      }
      if (Array.isArray(actual)) {
        if (exceedsMaxDepth(actual, depth, new WeakSet<object>())) {
          return false;
        }
        const matched = actual.some((item) =>
          valuesEqual(item, operand, depth + 1, seen),
        );
        if (!matched) {
          return false;
        }
        continue;
      }
      if (isPlainObject(actual) && isPlainObject(operand)) {
        if (!matchesPayloadObject(operand, actual, depth + 1, seen)) {
          return false;
        }
        continue;
      }
      return false;
    }
    return false;
  }
  return true;
}

function matchPredicate(
  predicate: unknown,
  actual: unknown,
  present: boolean,
  depth: number,
  seen: WeakSet<object>,
): boolean {
  if (depth > MAX_FILTER_DEPTH) {
    return false;
  }
  if (isPlainObject(predicate)) {
    if (isOperatorObject(predicate)) {
      return matchOperatorObject(predicate, actual, present, depth, seen);
    }
    if (!present || !isPlainObject(actual)) {
      return false;
    }
    return matchesPayloadObject(predicate, actual, depth + 1, seen);
  }
  if (!present) {
    return false;
  }
  if (Array.isArray(predicate)) {
    if (!Array.isArray(actual)) {
      return false;
    }
    return valuesEqual(actual, predicate, depth + 1, seen);
  }
  return actual === predicate;
}

function matchesPayloadObject(
  filter: Readonly<Record<string, unknown>>,
  payload: Readonly<Record<string, unknown>>,
  depth: number,
  seen: WeakSet<object>,
): boolean {
  if (depth > MAX_FILTER_DEPTH) {
    return false;
  }
  if (seen.has(payload)) {
    return false;
  }
  seen.add(payload);
  try {
    for (const key of Object.keys(filter)) {
      const predicate = filter[key];
      const present = Object.hasOwn(payload, key);
      const actual = present ? payload[key] : undefined;
      if (present && exceedsMaxDepth(actual, depth + 1, new WeakSet<object>())) {
        return false;
      }
      if (!matchPredicate(predicate, actual, present, depth + 1, seen)) {
        return false;
      }
    }
    return true;
  } finally {
    seen.delete(payload);
  }
}

function matchesWebhookSelector(
  predicate: unknown,
  webhookName: string | undefined,
): boolean {
  const present = webhookName !== undefined;
  if (typeof predicate === "string") {
    return present && webhookName === predicate;
  }
  if (Array.isArray(predicate)) {
    return present && predicate.some((item) => typeof item === "string" && item === webhookName);
  }
  if (isPlainObject(predicate) && isOperatorObject(predicate)) {
    return matchOperatorObject(predicate, webhookName, present, 1, new WeakSet<object>());
  }
  return false;
}

function matchesTriggerFilter(
  filter: Readonly<Record<string, unknown>>,
  event: InboundEvent,
): boolean {
  if (exceedsMaxDepth(filter, 0, new WeakSet<object>())) {
    return false;
  }
  if (event.provider === "webhook") {
    const payloadFilter: Record<string, unknown> = {};
    for (const key of Object.keys(filter)) {
      const predicate = filter[key];
      if (WEBHOOK_SELECTOR_KEYS.has(key)) {
        if (!matchesWebhookSelector(predicate, event.webhookName)) {
          return false;
        }
      } else {
        payloadFilter[key] = predicate;
      }
    }
    return matchesPayloadObject(
      payloadFilter,
      event.payload,
      0,
      new WeakSet<object>(),
    );
  }
  return matchesPayloadObject(filter, event.payload, 0, new WeakSet<object>());
}

export interface AutomationRouterOptions {
  readonly engine?: BlueprintEngine;
  readonly store?: RunStore;
}

interface MergedPullRequestRef {
  readonly prNumber?: number;
  readonly prUrl?: string;
}

function normalizePrUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

function extractGitHubMergedPr(
  payload: Readonly<Record<string, unknown>>,
  requireClosedAction: boolean,
): MergedPullRequestRef | undefined {
  if (requireClosedAction && payload["action"] !== "closed") {
    return undefined;
  }
  if (!requireClosedAction && payload["action"] !== undefined && payload["action"] !== "closed") {
    return undefined;
  }
  const pr = isPlainObject(payload["pull_request"]) ? payload["pull_request"] : undefined;
  if (pr === undefined || pr["merged"] !== true) {
    return undefined;
  }
  const prNumber =
    typeof pr["number"] === "number"
      ? pr["number"]
      : typeof payload["number"] === "number"
        ? payload["number"]
        : undefined;
  const prUrl =
    typeof pr["html_url"] === "string"
      ? pr["html_url"]
      : typeof pr["url"] === "string"
        ? pr["url"]
        : undefined;
  if (prNumber === undefined && prUrl === undefined) {
    return undefined;
  }
  return {
    ...(prNumber !== undefined ? { prNumber } : {}),
    ...(prUrl !== undefined ? { prUrl } : {}),
  };
}

function extractAdoMergedPr(
  payload: Readonly<Record<string, unknown>>,
  requireCompletedStatus: boolean,
): MergedPullRequestRef | undefined {
  const resource = isPlainObject(payload["resource"]) ? payload["resource"] : undefined;
  if (resource === undefined) {
    return undefined;
  }
  const status = resource["status"];
  if (requireCompletedStatus) {
    if (status !== "completed") {
      return undefined;
    }
  } else if (status !== undefined && status !== "completed") {
    return undefined;
  }
  const prNumber =
    typeof resource["pullRequestId"] === "number"
      ? resource["pullRequestId"]
      : typeof resource["number"] === "number"
        ? resource["number"]
        : undefined;
  const links = isPlainObject(resource["_links"]) ? resource["_links"] : undefined;
  const webLink = links !== undefined && isPlainObject(links["web"]) ? links["web"] : undefined;
  const prUrl =
    typeof webLink?.["href"] === "string"
      ? webLink["href"]
      : typeof resource["url"] === "string"
        ? resource["url"]
        : undefined;
  if (prNumber === undefined && prUrl === undefined) {
    return undefined;
  }
  return {
    ...(prNumber !== undefined ? { prNumber } : {}),
    ...(prUrl !== undefined ? { prUrl } : {}),
  };
}

function extractGitLabMergedPr(
  payload: Readonly<Record<string, unknown>>,
  requireMergedState: boolean,
): MergedPullRequestRef | undefined {
  const objectKind = payload["object_kind"];
  if (objectKind !== undefined && objectKind !== "merge_request") {
    return undefined;
  }
  const attrs = isPlainObject(payload["object_attributes"])
    ? payload["object_attributes"]
    : undefined;
  if (attrs === undefined) {
    return undefined;
  }
  const isMerged = attrs["action"] === "merge" || attrs["state"] === "merged";
  if (requireMergedState && !isMerged) {
    return undefined;
  }
  if (
    !requireMergedState &&
    attrs["action"] !== undefined &&
    attrs["state"] !== undefined &&
    !isMerged
  ) {
    return undefined;
  }
  const prNumber =
    typeof attrs["iid"] === "number"
      ? attrs["iid"]
      : typeof attrs["id"] === "number"
        ? attrs["id"]
        : undefined;
  const prUrl = typeof attrs["url"] === "string" ? attrs["url"] : undefined;
  if (prNumber === undefined && prUrl === undefined) {
    return undefined;
  }
  return {
    ...(prNumber !== undefined ? { prNumber } : {}),
    ...(prUrl !== undefined ? { prUrl } : {}),
  };
}

interface InboundGateReply {
  readonly workItemId: string;
  readonly gateId: string;
  readonly answer: string;
  readonly answeredBy?: string;
}

function readNonEmptyString(
  record: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function extractGateReply(
  factory: CompiledFactory,
  event: InboundEvent,
): InboundGateReply | undefined {
  const webhookDef =
    event.webhookName !== undefined ? factory.webhooks[event.webhookName] : undefined;
  const isChatProvider =
    event.provider === "slack" ||
    event.provider === "microsoft-teams" ||
    webhookDef?.signatureScheme === "slack" ||
    event.headers?.["x-slack-signature"] !== undefined;
  const candidate = isPlainObject(event.payload["reply"])
    ? event.payload["reply"]
    : isPlainObject(event.payload["gateReply"])
      ? event.payload["gateReply"]
      : event.payload;
  const workItemId = readNonEmptyString(candidate, "workItemId");
  const gateId = readNonEmptyString(candidate, "gateId");
  const answer = readNonEmptyString(candidate, "answer");
  if (workItemId === undefined || gateId === undefined || answer === undefined) {
    return undefined;
  }
  if (!isChatProvider && event.provider !== "webhook") {
    return undefined;
  }
  const answeredBy =
    readNonEmptyString(candidate, "answeredBy") ??
    readNonEmptyString(candidate, "user") ??
    readNonEmptyString(candidate, "userId") ??
    event.provider;
  return {
    workItemId,
    gateId,
    answer,
    answeredBy,
  };
}

function extractMergedPullRequestRef(
  factory: CompiledFactory,
  event: InboundEvent,
): MergedPullRequestRef | undefined {
  if (event.provider === "github") {
    if (event.event === "pull_request.closed") {
      return extractGitHubMergedPr(event.payload, false);
    }
    if (event.event === "pull_request") {
      return extractGitHubMergedPr(event.payload, true);
    }
    return undefined;
  }
  if (event.provider === "azure-devops") {
    if (event.event === "git.pullrequest.merged") {
      return extractAdoMergedPr(event.payload, false);
    }
    if (event.event === "git.pullrequest.updated") {
      return extractAdoMergedPr(event.payload, true);
    }
    return undefined;
  }
  if (event.provider === "gitlab") {
    if (event.event === "merge_request.merged") {
      return extractGitLabMergedPr(event.payload, false);
    }
    if (event.event === "merge_request") {
      return extractGitLabMergedPr(event.payload, true);
    }
    return undefined;
  }
  if (event.provider === "webhook") {
    const webhookDef =
      event.webhookName !== undefined ? factory.webhooks[event.webhookName] : undefined;
    const isGitHub =
      event.headers?.["x-github-event"] === "pull_request" ||
      webhookDef?.signatureScheme === "github";
    if (isGitHub) {
      const gh = extractGitHubMergedPr(event.payload, true);
      if (gh !== undefined) {
        return gh;
      }
    }
    const isGitLab =
      event.headers?.["x-gitlab-event"] === "Merge Request Hook" ||
      webhookDef?.signatureScheme === "gitlab" ||
      event.payload["object_kind"] === "merge_request";
    if (isGitLab) {
      const gl = extractGitLabMergedPr(event.payload, true);
      if (gl !== undefined) {
        return gl;
      }
    }
    const eventType = event.payload["eventType"];
    const isAdo =
      eventType === "git.pullrequest.merged" ||
      eventType === "git.pullrequest.updated" ||
      webhookDef?.signatureScheme === "azure-devops";
    if (isAdo) {
      if (eventType === "git.pullrequest.merged") {
        return extractAdoMergedPr(event.payload, false);
      }
      if (eventType === "git.pullrequest.updated") {
        return extractAdoMergedPr(event.payload, true);
      }
    }
  }
  return undefined;
}

function artifactMatchesMergedPr(
  artifact: RunArtifact,
  ref: MergedPullRequestRef,
): boolean {
  if (artifact.kind !== "PULL_REQUEST") {
    return false;
  }
  if (ref.prUrl !== undefined) {
    const targetUrl = normalizePrUrl(ref.prUrl);
    const urlCandidates = [
      artifact.uri,
      typeof artifact.metadata?.["url"] === "string" ? artifact.metadata["url"] : undefined,
      typeof artifact.metadata?.["htmlUrl"] === "string" ? artifact.metadata["htmlUrl"] : undefined,
      typeof artifact.metadata?.["html_url"] === "string" ? artifact.metadata["html_url"] : undefined,
    ];
    if (urlCandidates.some((c) => c !== undefined && normalizePrUrl(c) === targetUrl)) {
      return true;
    }
  }
  if (ref.prNumber !== undefined) {
    const metaNum =
      artifact.metadata?.["prNumber"] ??
      artifact.metadata?.["number"] ??
      artifact.metadata?.["pullRequestId"];
    if (typeof metaNum === "number" && metaNum === ref.prNumber) {
      return true;
    }
    if (typeof metaNum === "string" && /^\d+$/.test(metaNum) && Number(metaNum) === ref.prNumber) {
      return true;
    }
    if (artifact.uri !== undefined) {
      const match = /\/(?:pull(?:request)?|merge_requests)\/(\d+)(?:$|[/?#])/i.exec(
        artifact.uri,
      );
      if (match !== null && Number.parseInt(match[1] ?? "", 10) === ref.prNumber) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Matches inbound events against enabled factory automations and dispatches work items.
 */
export class DefaultAutomationRouter implements AutomationRouter {
  private readonly engine?: BlueprintEngine;
  private readonly store?: RunStore;

  constructor(options: AutomationRouterOptions = {}) {
    this.engine = options.engine;
    this.store = options.store;
  }

  match(factory: CompiledFactory, event: InboundEvent): readonly AutomationMatch[] {
    const matches: AutomationMatch[] = [];
    for (const automation of Object.values(factory.automations)) {
      if (!automation.enabled) {
        continue;
      }
      const matchedTrigger = automation.triggers.find(
        (trigger) =>
          trigger.provider === event.provider &&
          trigger.event === event.event &&
          matchesTriggerFilter(trigger.filter, event),
      );
      if (matchedTrigger !== undefined) {
        matches.push({
          automation,
          trigger: matchedTrigger,
          event,
          prompt: wrapUntrustedEventPayload(automation.prompt, event),
        });
      }
    }
    return matches;
  }

  async dispatch(
    factory: CompiledFactory,
    event: InboundEvent,
  ): Promise<readonly WorkItemRecord[]> {
    if (this.engine === undefined) {
      throw new Error("BlueprintEngine is required to dispatch automation events.");
    }
    const matches = this.match(factory, event);
    const engine = this.engine;
    const created: WorkItemRecord[] = await Promise.all(
      matches.map((item) =>
        engine.startWorkItem({
          factory,
          prompt: item.prompt,
          title: item.automation.displayName ?? item.automation.name,
          automationName: item.automation.name,
          ...(item.automation.target.kind === "stage"
            ? { entryStage: item.automation.target.stage }
            : { entryWorker: item.automation.target.worker }),
          context: {
            trigger: {
              provider: event.provider,
              event: event.event,
              eventId: event.id,
              receivedAt: event.receivedAt,
              ...(event.webhookName !== undefined
                ? { webhookName: event.webhookName }
                : {}),
              ...(event.deliveryId !== undefined
                ? { deliveryId: event.deliveryId }
                : {}),
            },
            eventPayload: event.payload,
          },
        }),
      ),
    );

    if (this.store !== undefined) {
      const gateReply = extractGateReply(factory, event);
      if (gateReply !== undefined) {
        const item = await this.store.getWorkItem(gateReply.workItemId);
        const gate = await this.store.getGateCheckpoint(gateReply.gateId);
        if (
          item !== undefined &&
          gate !== undefined &&
          item.status === "waiting_human" &&
          item.openGateId === gate.id &&
          gate.workItemId === item.id &&
          gate.status === "open"
        ) {
          const resumed = await engine.resumeGate({
            factory,
            workItemId: item.id,
            gateId: gate.id,
            answer: gateReply.answer,
            ...(gateReply.answeredBy !== undefined
              ? { answeredBy: gateReply.answeredBy }
              : {}),
          });
          created.push(resumed);
        }
      }

      const mergedPrRef = extractMergedPullRequestRef(factory, event);
      if (mergedPrRef !== undefined) {
        const waitingItems = await this.store.listWorkItems({ status: "waiting_human" });
        for (const item of waitingItems) {
          let matchedAny = false;
          const updatedArtifacts = item.artifacts.map((artifact) => {
            if (!artifactMatchesMergedPr(artifact, mergedPrRef)) {
              return artifact;
            }
            matchedAny = true;
            return {
              ...artifact,
              metadata: {
                ...(artifact.metadata ?? {}),
                state: "merged",
              },
            };
          });
          if (!matchedAny) {
            continue;
          }
          await this.store.updateWorkItem(item.id, { artifacts: updatedArtifacts });

          const prArtifacts = updatedArtifacts.filter(
            (artifact) => artifact.kind === "PULL_REQUEST",
          );
          const allPrsMerged =
            prArtifacts.length > 0 &&
            prArtifacts.every((artifact) => artifact.metadata?.["state"] === "merged");
          if (!allPrsMerged || item.openGateId === undefined) {
            continue;
          }
          const gate = await this.store.getGateCheckpoint(item.openGateId);
          if (gate === undefined || gate.status !== "open" || gate.gateName !== "handoff") {
            continue;
          }
          const resumed = await engine.resumeGate({
            factory,
            workItemId: item.id,
            gateId: gate.id,
            answer: "merged",
            answeredBy: "forge-webhook",
          });
          created.push(resumed);
        }
      }
    }

    return created;
  }
}

export function createAutomationRouter(
  options: AutomationRouterOptions = {},
): AutomationRouter {
  return new DefaultAutomationRouter(options);
}

interface ParsedEverySchedule {
  readonly kind: "every";
  readonly intervalMs: number;
}

interface ParsedCronSchedule {
  readonly kind: "cron";
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly daysOfMonth: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly daysOfWeek: ReadonlySet<number>;
  readonly domWildcard: boolean;
  readonly dowWildcard: boolean;
}

type ParsedSchedule = ParsedEverySchedule | ParsedCronSchedule;

function parseCronField(
  raw: string,
  min: number,
  max: number,
  normalize?: (value: number) => number,
): ReadonlySet<number> | undefined {
  const result = new Set<number>();
  const parts = raw.split(",");
  if (parts.length === 0) {
    return undefined;
  }
  for (const part of parts) {
    if (part.length === 0) {
      return undefined;
    }
    const stepSplit = part.split("/");
    if (stepSplit.length > 2) {
      return undefined;
    }
    const rangePart = stepSplit[0];
    if (rangePart === undefined || rangePart.length === 0) {
      return undefined;
    }
    let step = 1;
    if (stepSplit.length === 2) {
      const stepRaw = stepSplit[1];
      if (stepRaw === undefined || !/^\d+$/.test(stepRaw)) {
        return undefined;
      }
      step = Number.parseInt(stepRaw, 10);
      if (step < 1) {
        return undefined;
      }
    }
    let start: number;
    let end: number;
    if (rangePart === "*") {
      start = min;
      end = max;
    } else if (rangePart.includes("-")) {
      const bounds = rangePart.split("-");
      if (bounds.length !== 2) {
        return undefined;
      }
      const startRaw = bounds[0];
      const endRaw = bounds[1];
      if (
        startRaw === undefined ||
        endRaw === undefined ||
        !/^\d+$/.test(startRaw) ||
        !/^\d+$/.test(endRaw)
      ) {
        return undefined;
      }
      start = Number.parseInt(startRaw, 10);
      end = Number.parseInt(endRaw, 10);
      if (start < min || end > max || start > end) {
        return undefined;
      }
    } else {
      if (!/^\d+$/.test(rangePart)) {
        return undefined;
      }
      start = Number.parseInt(rangePart, 10);
      if (start < min || start > max) {
        return undefined;
      }
      end = stepSplit.length === 2 ? max : start;
    }
    for (let v = start; v <= end; v += step) {
      result.add(normalize !== undefined ? normalize(v) : v);
    }
  }
  return result.size > 0 ? result : undefined;
}

function parseScheduleExpression(expression: string): ParsedSchedule | undefined {
  const trimmed = expression.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("@every")) {
    const match = /^@every\s+(\d+)(s|m|h)$/i.exec(trimmed);
    if (match === null) {
      return undefined;
    }
    const amountRaw = match[1];
    const unitRaw = match[2]?.toLowerCase();
    if (amountRaw === undefined || unitRaw === undefined) {
      return undefined;
    }
    const amount = Number.parseInt(amountRaw, 10);
    const unitMs = EVERY_UNITS_MS[unitRaw];
    if (!Number.isFinite(amount) || amount <= 0 || unitMs === undefined) {
      return undefined;
    }
    return {
      kind: "every",
      intervalMs: amount * unitMs,
    };
  }
  const expanded = CRON_ALIASES[lower] ?? trimmed;
  const fields = expanded.split(/\s+/);
  if (fields.length !== 5) {
    return undefined;
  }
  const [minField, hourField, domField, monthField, dowField] = fields;
  if (
    minField === undefined ||
    hourField === undefined ||
    domField === undefined ||
    monthField === undefined ||
    dowField === undefined
  ) {
    return undefined;
  }
  const minutes = parseCronField(minField, 0, 59);
  const hours = parseCronField(hourField, 0, 23);
  const daysOfMonth = parseCronField(domField, 1, 31);
  const months = parseCronField(monthField, 1, 12);
  const daysOfWeek = parseCronField(dowField, 0, 7, (v) => (v === 7 ? 0 : v));
  if (
    minutes === undefined ||
    hours === undefined ||
    daysOfMonth === undefined ||
    months === undefined ||
    daysOfWeek === undefined
  ) {
    return undefined;
  }
  return {
    kind: "cron",
    minutes,
    hours,
    daysOfMonth,
    months,
    daysOfWeek,
    domWildcard: domField === "*",
    dowWildcard: dowField === "*",
  };
}

function matchesParsedCron(parsed: ParsedCronSchedule, date: Date): boolean {
  if (!parsed.months.has(date.getUTCMonth() + 1)) {
    return false;
  }
  if (!parsed.hours.has(date.getUTCHours())) {
    return false;
  }
  if (!parsed.minutes.has(date.getUTCMinutes())) {
    return false;
  }
  const domMatch = parsed.daysOfMonth.has(date.getUTCDate());
  const dowMatch = parsed.daysOfWeek.has(date.getUTCDay());
  if (!parsed.domWildcard && !parsed.dowWildcard) {
    return domMatch || dowMatch;
  }
  return domMatch && dowMatch;
}

/**
 * Evaluates a UTC 5-field cron expression, alias descriptor, or @every interval against a Date.
 */
export function matchesCronUtc(expression: string, date: Date): boolean {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    return false;
  }
  const parsed = parseScheduleExpression(expression);
  if (parsed === undefined) {
    return false;
  }
  if (parsed.kind === "every") {
    const truncatedSecMs = Math.floor(date.getTime() / 1000) * 1000;
    return truncatedSecMs % parsed.intervalMs === 0;
  }
  return matchesParsedCron(parsed, date);
}

function computeNextRunAtUtc(expression: string, from: Date): string | undefined {
  const parsed = parseScheduleExpression(expression);
  if (parsed === undefined || Number.isNaN(from.getTime())) {
    return undefined;
  }
  if (parsed.kind === "every") {
    const currentSlot = Math.floor(from.getTime() / parsed.intervalMs);
    return new Date((currentSlot + 1) * parsed.intervalMs).toISOString();
  }
  const cursor = new Date(from.getTime());
  cursor.setUTCSeconds(0, 0);
  cursor.setUTCMinutes(cursor.getUTCMinutes() + 1);
  for (let i = 0; i < MAX_CRON_LOOKAHEAD_MINUTES; i += 1) {
    if (matchesParsedCron(parsed, cursor)) {
      return cursor.toISOString();
    }
    cursor.setUTCMinutes(cursor.getUTCMinutes() + 1);
  }
  return undefined;
}

interface InternalScheduledJob {
  readonly key: string;
  readonly automation: CompiledAutomation;
  readonly trigger: CompiledTrigger;
  readonly scheduleName?: string;
  readonly cron: string;
  readonly parsed: ParsedSchedule;
}

export interface CronSchedulerOptions {
  readonly router: AutomationRouter;
  readonly pollIntervalMs?: number;
  readonly now?: () => Date;
  readonly stateFilePath?: string;
}

/**
 * Pure TypeScript UTC cron scheduler that dispatches deduplicated cron_fired events.
 */
export class DefaultCronScheduler implements CronScheduler {
  private readonly router: AutomationRouter;
  private readonly pollIntervalMs: number;
  private readonly nowFn: () => Date;
  private readonly stateFilePath?: string;
  private factory?: CompiledFactory;
  private jobs: readonly InternalScheduledJob[] = [];
  private timer?: ReturnType<typeof setInterval>;
  private readonly firedSlots = new Map<string, string>();
  private lastReferenceTime?: Date;

  constructor(options: CronSchedulerOptions) {
    this.router = options.router;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.nowFn = options.now ?? (() => new Date());
    if (options.stateFilePath !== undefined) {
      this.stateFilePath = options.stateFilePath;
      this.loadFiredSlots();
    }
  }

  async start(factory: CompiledFactory): Promise<void> {
    await this.stop();
    if (this.stateFilePath !== undefined) {
      this.loadFiredSlots();
    }
    this.factory = factory;
    this.jobs = this.collectJobs(factory);
    this.lastReferenceTime = this.nowFn();
    if (this.pollIntervalMs > 0) {
      this.timer = setInterval(() => {
        void this.tick(this.nowFn());
      }, this.pollIntervalMs);
      this.timer.unref();
    }
  }

  async stop(): Promise<void> {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  async tick(now?: Date): Promise<readonly WorkItemRecord[]> {
    const factory = this.factory;
    if (factory === undefined) {
      return [];
    }
    const tickTime = now ?? this.nowFn();
    if (Number.isNaN(tickTime.getTime())) {
      return [];
    }
    this.lastReferenceTime = tickTime;
    const dispatched: WorkItemRecord[] = [];
    for (const job of this.jobs) {
      const slot = this.resolveDueSlot(job.parsed, tickTime);
      if (slot === undefined) {
        continue;
      }
      if (this.firedSlots.get(job.key) === slot) {
        continue;
      }
      this.firedSlots.set(job.key, slot);
      this.persistFiredSlots();
      const event: InboundEvent = {
        id: randomUUID(),
        provider: "schedule",
        event: "cron_fired",
        receivedAt: tickTime.toISOString(),
        payload: {
          automationName: job.automation.name,
          ...(job.scheduleName !== undefined ? { scheduleName: job.scheduleName } : {}),
          cron: job.cron,
          slot,
          firedAt: tickTime.toISOString(),
        },
      };
      const items = await this.router.dispatch(factory, event);
      dispatched.push(...items);
    }
    return dispatched;
  }

  listJobs(): readonly ScheduledJobInfo[] {
    const reference = this.lastReferenceTime ?? this.nowFn();
    return this.jobs.map((job) => ({
      automationName: job.automation.name,
      ...(job.scheduleName !== undefined ? { scheduleName: job.scheduleName } : {}),
      cron: job.cron,
      nextRunAt: computeNextRunAtUtc(job.cron, reference),
    }));
  }

  private collectJobs(factory: CompiledFactory): readonly InternalScheduledJob[] {
    const jobs: InternalScheduledJob[] = [];
    for (const automation of Object.values(factory.automations)) {
      if (!automation.enabled) {
        continue;
      }
      automation.triggers.forEach((trigger, index) => {
        if (
          trigger.provider !== "schedule" ||
          trigger.event !== "cron_fired" ||
          trigger.schedule === undefined
        ) {
          return;
        }
        const parsed = parseScheduleExpression(trigger.schedule.cron);
        if (parsed === undefined) {
          return;
        }
        const scheduleId = trigger.schedule.name ?? `index-${index}`;
        jobs.push({
          key: `${automation.name}\0${scheduleId}`,
          automation,
          trigger,
          ...(trigger.schedule.name !== undefined
            ? { scheduleName: trigger.schedule.name }
            : {}),
          cron: trigger.schedule.cron,
          parsed,
        });
      });
    }
    return jobs;
  }

  private resolveDueSlot(parsed: ParsedSchedule, now: Date): string | undefined {
    if (parsed.kind === "every") {
      return `every:${Math.floor(now.getTime() / parsed.intervalMs)}`;
    }
    if (!matchesParsedCron(parsed, now)) {
      return undefined;
    }
    const y = now.getUTCFullYear();
    const m = String(now.getUTCMonth() + 1).padStart(2, "0");
    const d = String(now.getUTCDate()).padStart(2, "0");
    const h = String(now.getUTCHours()).padStart(2, "0");
    const min = String(now.getUTCMinutes()).padStart(2, "0");
    return `cron:${y}-${m}-${d}T${h}:${min}Z`;
  }

  private loadFiredSlots(): void {
    if (this.stateFilePath === undefined) {
      return;
    }
    const raw = readJsonObject(this.stateFilePath);
    if (raw === undefined) {
      return;
    }
    this.firedSlots.clear();
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value === "string" && value.length > 0) {
        this.firedSlots.set(key, value);
      }
    }
  }

  private persistFiredSlots(): void {
    if (this.stateFilePath === undefined) {
      return;
    }
    const serialized: Record<string, string> = {};
    for (const [key, value] of this.firedSlots) {
      serialized[key] = value;
    }
    writeJsonAtomic(this.stateFilePath, serialized);
  }
}

export function createCronScheduler(options: CronSchedulerOptions): CronScheduler {
  return new DefaultCronScheduler(options);
}

export type WebhookSecretResolver = (
  secretName: string,
) => string | undefined | Promise<string | undefined>;

export interface WebhookIngressOptions {
  readonly resolveSecret?: WebhookSecretResolver;
  readonly replayTtlMs?: number;
  readonly maxTimestampSkewSeconds?: number;
  readonly now?: () => number;
  readonly stateFilePath?: string;
}

function sha256Digest(value: string | Uint8Array): Buffer {
  return createHash("sha256").update(value).digest();
}

function constantTimeEquals(expected: string, actual: string): boolean {
  return timingSafeEqual(sha256Digest(expected), sha256Digest(actual));
}

function hmacHex(
  algorithm: "sha1" | "sha256",
  secret: string | Uint8Array,
  data: string | Uint8Array,
): string {
  return createHmac(algorithm, secret).update(data).digest("hex");
}

function normalizeHeaders(
  headers: Readonly<Record<string, string | readonly string[] | undefined>>,
): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) {
      continue;
    }
    const lower = key.toLowerCase();
    normalized[lower] = typeof value === "string" ? value : value.join(", ");
  }
  return normalized;
}

function sanitizeEventHeaders(
  headers: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (FORBIDDEN_DELIVERY_HEADERS.has(key)) {
      continue;
    }
    clean[key] = value;
  }
  return clean;
}

function extractBearerToken(authHeader: string | undefined): string | undefined {
  if (authHeader === undefined) {
    return undefined;
  }
  const match = /^bearer\s+(.+)$/i.exec(authHeader.trim());
  const token = match?.[1]?.trim();
  return token !== undefined && token.length > 0 ? token : undefined;
}

function extractBasicSecret(authHeader: string | undefined): string | undefined {
  if (authHeader === undefined) {
    return undefined;
  }
  const match = /^basic\s+(.+)$/i.exec(authHeader.trim());
  const encoded = match?.[1]?.trim();
  if (encoded === undefined || encoded.length === 0) {
    return undefined;
  }
  try {
    const decoded = Buffer.from(encoded, "base64").toString("utf8");
    const colonIdx = decoded.indexOf(":");
    return colonIdx >= 0 ? decoded.slice(colonIdx + 1) : decoded;
  } catch {
    return undefined;
  }
}

function isTimestampWithinSkew(
  timestampRaw: string,
  nowMs: number,
  maxSkewSeconds: number,
): boolean {
  if (!/^\d+$/.test(timestampRaw)) {
    return false;
  }
  const tsSeconds = Number.parseInt(timestampRaw, 10);
  if (!Number.isFinite(tsSeconds)) {
    return false;
  }
  const nowSeconds = Math.floor(nowMs / 1000);
  return Math.abs(nowSeconds - tsSeconds) <= maxSkewSeconds;
}

function verifySignatureScheme(params: {
  readonly scheme: WebhookSignatureScheme;
  readonly secret: string;
  readonly rawBody: Buffer;
  readonly headers: Readonly<Record<string, string>>;
  readonly nowMs: number;
  readonly maxTimestampSkewSeconds: number;
}): boolean {
  const { scheme, secret, rawBody, headers, nowMs, maxTimestampSkewSeconds } = params;

  switch (scheme) {
    case "gitlab": {
      const provided = headers["x-gitlab-token"];
      if (provided === undefined || provided.trim().length === 0) {
        return false;
      }
      return constantTimeEquals(secret, provided.trim());
    }
    case "slack": {
      const timestamp = headers["x-slack-request-timestamp"];
      const provided = headers["x-slack-signature"];
      if (
        timestamp === undefined ||
        provided === undefined ||
        timestamp.trim().length === 0 ||
        provided.trim().length === 0
      ) {
        return false;
      }
      if (!isTimestampWithinSkew(timestamp.trim(), nowMs, maxTimestampSkewSeconds)) {
        return false;
      }
      const baseString = `v0:${timestamp.trim()}:${rawBody.toString("utf8")}`;
      const expected = `v0=${hmacHex("sha256", secret, baseString)}`;
      return constantTimeEquals(expected, provided.trim().toLowerCase());
    }
    case "linear": {
      const provided = headers["linear-signature"];
      if (provided === undefined || provided.trim().length === 0) {
        return false;
      }
      const expectedHex = hmacHex("sha256", secret, rawBody);
      return constantTimeEquals(expectedHex, provided.trim().toLowerCase());
    }
    case "jira": {
      const provided = headers["x-hub-signature"];
      if (provided === undefined || provided.trim().length === 0) {
        return false;
      }
      const expected = `sha256=${hmacHex("sha256", secret, rawBody)}`;
      return constantTimeEquals(expected, provided.trim().toLowerCase());
    }
    case "asana": {
      const provided = headers["x-hook-signature"];
      if (provided === undefined || provided.trim().length === 0) {
        return false;
      }
      const expectedHex = hmacHex("sha256", secret, rawBody);
      return constantTimeEquals(expectedHex, provided.trim().toLowerCase());
    }
    case "github": {
      const provided = headers["x-hub-signature-256"];
      if (provided === undefined || provided.length === 0) {
        return false;
      }
      const expected = `sha256=${hmacHex("sha256", secret, rawBody)}`;
      return constantTimeEquals(expected, provided.trim().toLowerCase());
    }
    case "azure-devops": {
      const vssSig = headers["x-vss-signature"];
      if (vssSig !== undefined && vssSig.trim().length > 0) {
        const expectedHex = hmacHex("sha256", secret, rawBody);
        const trimmed = vssSig.trim().toLowerCase();
        const candidate = trimmed.startsWith("sha256=")
          ? trimmed.slice("sha256=".length)
          : trimmed;
        return constantTimeEquals(expectedHex, candidate);
      }
      const authHeader = headers["authorization"];
      const bearer = extractBearerToken(authHeader);
      if (bearer !== undefined) {
        return constantTimeEquals(secret, bearer);
      }
      const basicSecret = extractBasicSecret(authHeader);
      if (basicSecret !== undefined) {
        return constantTimeEquals(secret, basicSecret);
      }
      return false;
    }
    case "standard-webhooks": {
      const msgId = headers["webhook-id"];
      const timestamp = headers["webhook-timestamp"];
      const sigHeader = headers["webhook-signature"];
      if (
        msgId === undefined ||
        timestamp === undefined ||
        sigHeader === undefined ||
        msgId.length === 0 ||
        sigHeader.length === 0
      ) {
        return false;
      }
      if (!isTimestampWithinSkew(timestamp.trim(), nowMs, maxTimestampSkewSeconds)) {
        return false;
      }
      const key = secret.startsWith("whsec_")
        ? Buffer.from(secret.slice("whsec_".length), "base64")
        : Buffer.from(secret, "utf8");
      if (key.length === 0) {
        return false;
      }
      const signedPayload = `${msgId}.${timestamp.trim()}.${rawBody.toString("utf8")}`;
      const expectedB64 = createHmac("sha256", key)
        .update(signedPayload, "utf8")
        .digest("base64");
      const candidates = sigHeader.trim().split(/\s+/);
      let matched = false;
      for (const entry of candidates) {
        if (!entry.startsWith("v1,")) {
          continue;
        }
        const sigValue = entry.slice("v1,".length);
        if (constantTimeEquals(expectedB64, sigValue)) {
          matched = true;
        }
      }
      return matched;
    }
    case "stripe": {
      const header = headers["stripe-signature"];
      if (header === undefined || header.length === 0) {
        return false;
      }
      let timestamp: string | undefined;
      const signatures: string[] = [];
      for (const part of header.split(",")) {
        const eqIdx = part.indexOf("=");
        if (eqIdx <= 0) {
          continue;
        }
        const key = part.slice(0, eqIdx).trim();
        const value = part.slice(eqIdx + 1).trim();
        if (key === "t") {
          timestamp = value;
        } else if (key === "v1" && value.length > 0) {
          signatures.push(value.toLowerCase());
        }
      }
      if (timestamp === undefined || signatures.length === 0) {
        return false;
      }
      if (!isTimestampWithinSkew(timestamp, nowMs, maxTimestampSkewSeconds)) {
        return false;
      }
      const signedPayload = `${timestamp}.${rawBody.toString("utf8")}`;
      const expectedHex = hmacHex("sha256", secret, signedPayload);
      let matched = false;
      for (const sig of signatures) {
        if (constantTimeEquals(expectedHex, sig)) {
          matched = true;
        }
      }
      return matched;
    }
    case "sentry": {
      const provided = headers["sentry-hook-signature"];
      if (provided === undefined || provided.length === 0) {
        return false;
      }
      const expectedHex = hmacHex("sha256", secret, rawBody);
      return constantTimeEquals(expectedHex, provided.trim().toLowerCase());
    }
    case "pagerduty": {
      const header = headers["x-pagerduty-signature"];
      if (header === undefined || header.length === 0) {
        return false;
      }
      const expectedHex = hmacHex("sha256", secret, rawBody);
      const entries = header.split(",");
      let matched = false;
      for (const entry of entries) {
        const trimmed = entry.trim().toLowerCase();
        if (!trimmed.startsWith("v1=")) {
          continue;
        }
        const sig = trimmed.slice("v1=".length);
        if (constantTimeEquals(expectedHex, sig)) {
          matched = true;
        }
      }
      return matched;
    }
    case "vercel": {
      const provided = headers["x-vercel-signature"];
      if (provided === undefined || provided.length === 0) {
        return false;
      }
      const normalizedSig = provided.trim().toLowerCase();
      if (normalizedSig.length === 40 && /^[0-9a-f]{40}$/.test(normalizedSig)) {
        return constantTimeEquals(hmacHex("sha1", secret, rawBody), normalizedSig);
      }
      if (normalizedSig.length === 64 && /^[0-9a-f]{64}$/.test(normalizedSig)) {
        return constantTimeEquals(hmacHex("sha256", secret, rawBody), normalizedSig);
      }
      return false;
    }
    default:
      return false;
  }
}

/**
 * Cryptographic and token-authenticated webhook ingress with delivery ID replay deduplication.
 */
export class DefaultWebhookIngress implements WebhookIngress {
  private readonly resolveSecret: WebhookSecretResolver;
  private readonly replayTtlMs: number;
  private readonly maxTimestampSkewSeconds: number;
  private readonly nowFn: () => number;
  private readonly stateFilePath?: string;
  private readonly seenDeliveries = new Map<string, number>();

  constructor(options: WebhookIngressOptions = {}) {
    this.resolveSecret = options.resolveSecret ?? ((name) => process.env[name]);
    this.replayTtlMs = options.replayTtlMs ?? DEFAULT_REPLAY_TTL_MS;
    this.maxTimestampSkewSeconds =
      options.maxTimestampSkewSeconds ?? DEFAULT_MAX_SKEW_SECONDS;
    this.nowFn = options.now ?? (() => Date.now());
    if (options.stateFilePath !== undefined) {
      this.stateFilePath = options.stateFilePath;
      this.loadSeenDeliveries();
    }
  }

  async verifyAndIngest(params: {
    readonly factory: CompiledFactory;
    readonly webhookName: string;
    readonly method: string;
    readonly url: string;
    readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
    readonly rawBody: Uint8Array | string;
  }): Promise<WebhookVerifyResult> {
    const { factory, webhookName, method, url, rawBody } = params;
    if (method.toUpperCase() !== "POST") {
      return {
        valid: false,
        statusCode: 405,
        webhookName,
        reason: "Method not allowed",
      };
    }
    if (!Object.hasOwn(factory.webhooks, webhookName)) {
      return {
        valid: false,
        statusCode: 404,
        webhookName,
        reason: `Webhook "${webhookName}" is not configured`,
      };
    }
    const webhook = factory.webhooks[webhookName];
    if (webhook === undefined || !webhook.enabled) {
      return {
        valid: false,
        statusCode: 404,
        webhookName,
        reason: `Webhook "${webhookName}" is disabled`,
      };
    }

    const headers = normalizeHeaders(params.headers);
    let deliveryId: string | undefined;
    if (webhook.deliveryIdHeader !== undefined) {
      const normalizedDeliveryHeader = webhook.deliveryIdHeader.toLowerCase();
      if (FORBIDDEN_DELIVERY_HEADERS.has(normalizedDeliveryHeader)) {
        return {
          valid: false,
          statusCode: 401,
          webhookName,
          reason: `Forbidden deliveryIdHeader "${webhook.deliveryIdHeader}"`,
        };
      }
      const rawDeliveryId = headers[normalizedDeliveryHeader]?.trim();
      deliveryId =
        rawDeliveryId !== undefined && rawDeliveryId.length > 0
          ? rawDeliveryId
          : undefined;
    }

    const secret = await this.resolveSecret(webhook.secretName);
    if (secret === undefined || secret.length === 0) {
      return {
        valid: false,
        statusCode: 401,
        webhookName,
        ...(deliveryId !== undefined ? { deliveryId } : {}),
        reason: `Missing secret "${webhook.secretName}"`,
      };
    }

    const rawBodyBuf =
      typeof rawBody === "string"
        ? Buffer.from(rawBody, "utf8")
        : Buffer.from(rawBody);
    const nowMs = this.nowFn();

    let authenticated = false;
    if (webhook.authMode === "token") {
      const bearer = extractBearerToken(headers["authorization"]);
      const tokenHeader = headers["x-webhook-token"]?.trim();
      const candidate =
        bearer !== undefined && bearer.length > 0 ? bearer : tokenHeader;
      authenticated =
        candidate !== undefined &&
        candidate.length > 0 &&
        constantTimeEquals(secret, candidate);
    } else if (webhook.authMode === "url-token") {
      try {
        const parsedUrl = new URL(url, "http://localhost");
        const queryToken = parsedUrl.searchParams.get("token");
        authenticated =
          queryToken !== null &&
          queryToken.length > 0 &&
          constantTimeEquals(secret, queryToken);
      } catch {
        authenticated = false;
      }
    } else if (webhook.authMode === "signature") {
      if (webhook.signatureScheme !== undefined) {
        authenticated = verifySignatureScheme({
          scheme: webhook.signatureScheme,
          secret,
          rawBody: rawBodyBuf,
          headers,
          nowMs,
          maxTimestampSkewSeconds: this.maxTimestampSkewSeconds,
        });
      }
    }

    if (!authenticated) {
      return {
        valid: false,
        statusCode: 401,
        webhookName,
        ...(deliveryId !== undefined ? { deliveryId } : {}),
        reason: "Webhook authentication failed",
      };
    }

    let parsedPayload: unknown;
    try {
      parsedPayload = JSON.parse(rawBodyBuf.toString("utf8"));
    } catch {
      return {
        valid: false,
        statusCode: 400,
        webhookName,
        ...(deliveryId !== undefined ? { deliveryId } : {}),
        reason: "Invalid JSON webhook payload",
      };
    }
    if (!isPlainObject(parsedPayload)) {
      return {
        valid: false,
        statusCode: 400,
        webhookName,
        ...(deliveryId !== undefined ? { deliveryId } : {}),
        reason: "Webhook payload must be a JSON object",
      };
    }

    this.pruneExpiredDeliveries(nowMs);
    if (deliveryId !== undefined) {
      const replayKey = `${webhookName}\0${deliveryId}`;
      const expiresAt = this.seenDeliveries.get(replayKey);
      if (expiresAt !== undefined && expiresAt > nowMs) {
        return {
          valid: false,
          statusCode: 409,
          webhookName,
          deliveryId,
          replay: true,
          reason: `Duplicate webhook delivery "${deliveryId}"`,
        };
      }
      this.seenDeliveries.set(replayKey, nowMs + this.replayTtlMs);
      this.persistSeenDeliveries();
    }

    const event: InboundEvent = {
      id: deliveryId ?? randomUUID(),
      provider: "webhook",
      event: "received",
      receivedAt: new Date(nowMs).toISOString(),
      payload: parsedPayload,
      webhookName,
      ...(deliveryId !== undefined ? { deliveryId } : {}),
      headers: sanitizeEventHeaders(headers),
    };

    return {
      valid: true,
      statusCode: 202,
      webhookName,
      ...(deliveryId !== undefined ? { deliveryId } : {}),
      event,
    };
  }

  private pruneExpiredDeliveries(nowMs: number): void {
    for (const [key, expiresAt] of this.seenDeliveries) {
      if (expiresAt <= nowMs) {
        this.seenDeliveries.delete(key);
      }
    }
  }

  private loadSeenDeliveries(): void {
    if (this.stateFilePath === undefined) {
      return;
    }
    const raw = readJsonObject(this.stateFilePath);
    if (raw === undefined) {
      return;
    }
    const nowMs = this.nowFn();
    this.seenDeliveries.clear();
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value === "number" && Number.isFinite(value) && value > nowMs) {
        this.seenDeliveries.set(key, value);
      }
    }
  }

  private persistSeenDeliveries(): void {
    if (this.stateFilePath === undefined) {
      return;
    }
    const serialized: Record<string, number> = {};
    for (const [key, expiresAt] of this.seenDeliveries) {
      serialized[key] = expiresAt;
    }
    writeJsonAtomic(this.stateFilePath, serialized);
  }
}

export function createWebhookIngress(
  options: WebhookIngressOptions = {},
): WebhookIngress {
  return new DefaultWebhookIngress(options);
}
