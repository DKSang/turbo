import { execFile } from "node:child_process";
import type { ForgeType, PushBranchParams } from "../contracts/index.js";

export interface GitCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export type GitCommandRunner = (
  args: readonly string[],
  cwd: string,
) => Promise<GitCommandResult>;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class ForgeError extends Error {
  readonly forge: ForgeType;
  readonly statusCode?: number;
  readonly code?: string;

  constructor(
    forge: ForgeType,
    message: string,
    options?: { readonly statusCode?: number; readonly code?: string },
  ) {
    super(message);
    this.name = "ForgeError";
    this.forge = forge;
    if (options?.statusCode !== undefined) {
      this.statusCode = options.statusCode;
    }
    if (options?.code !== undefined) {
      this.code = options.code;
    }
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

export function readNumber(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function readBoolean(record: Record<string, unknown>, key: string): boolean | undefined {
  const value = record[key];
  return typeof value === "boolean" ? value : undefined;
}

export function readRecord(
  record: Record<string, unknown>,
  key: string,
): Record<string, unknown> | undefined {
  const value = record[key];
  return isRecord(value) ? value : undefined;
}

export function readArray(record: Record<string, unknown>, key: string): unknown[] | undefined {
  const value = record[key];
  return Array.isArray(value) ? value : undefined;
}

export function normalizeBaseUrl(forge: ForgeType, raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ForgeError(forge, `Invalid ${forge} API base URL`, {
      code: "INVALID_BASE_URL",
    });
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new ForgeError(forge, `Unsupported ${forge} API protocol: ${parsed.protocol}`, {
      code: "INVALID_BASE_URL",
    });
  }
  return trimmed;
}

export function redactSecrets(text: string, secrets: readonly (string | undefined)[]): string {
  let sanitized = text;
  for (const secret of secrets) {
    if (secret && secret.length > 0) {
      sanitized = sanitized.split(secret).join("[REDACTED]");
    }
  }
  return sanitized;
}

export function requireToken(
  forge: ForgeType,
  tokenProvider: (() => string | undefined) | undefined,
  envNames: readonly string[],
): string {
  let token = tokenProvider ? tokenProvider() : undefined;
  if (token === undefined && !tokenProvider) {
    for (const envName of envNames) {
      const candidate = process.env[envName];
      if (typeof candidate === "string" && candidate.trim().length > 0) {
        token = candidate;
        break;
      }
    }
  }
  const normalized = token?.trim();
  if (!normalized) {
    throw new ForgeError(
      forge,
      `Missing authentication token for ${forge} (expected ${envNames.join(" or ")})`,
      { code: "MISSING_TOKEN" },
    );
  }
  return normalized;
}

export function assertForgeMatch(expected: ForgeType, actual: ForgeType): void {
  if (actual !== expected) {
    throw new ForgeError(
      expected,
      `Forge mismatch: adapter expects "${expected}" but received "${actual}"`,
      { code: "FORGE_MISMATCH" },
    );
  }
}

export function assertPositivePrNumber(forge: ForgeType, prNumber: number): void {
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    throw new ForgeError(forge, `Invalid pull request number: ${String(prNumber)}`, {
      code: "INVALID_PR_NUMBER",
    });
  }
}

export function defaultGitRunner(args: readonly string[], cwd: string): Promise<GitCommandResult> {
  return new Promise((resolve) => {
    execFile(
      "git",
      [...args],
      { cwd, encoding: "utf8", maxBuffer: 10 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ stdout, stderr, exitCode: 0 });
          return;
        }
        const maybeCode = (error as { code?: unknown }).code;
        const exitCode = typeof maybeCode === "number" ? maybeCode : 1;
        resolve({
          stdout: typeof stdout === "string" ? stdout : "",
          stderr: typeof stderr === "string" ? stderr : error.message,
          exitCode,
        });
      },
    );
  });
}

export async function runGitPush(
  forge: ForgeType,
  params: PushBranchParams,
  options: {
    readonly allowForcePush: boolean;
    readonly gitRunner: GitCommandRunner;
    readonly secrets?: readonly (string | undefined)[];
  },
): Promise<{ readonly pushed: boolean; readonly commitSha: string }> {
  assertForgeMatch(forge, params.repo.forge);
  const branch = params.branch.trim();
  if (!branch || branch.startsWith("-")) {
    throw new ForgeError(forge, `Invalid branch name for push: "${params.branch}"`, {
      code: "INVALID_BRANCH",
    });
  }
  if (!params.checkoutDir.trim()) {
    throw new ForgeError(forge, "Missing checkoutDir for pushBranch", {
      code: "INVALID_CHECKOUT_DIR",
    });
  }
  const forceRequested = params.force === true;
  if (forceRequested && !options.allowForcePush) {
    throw new ForgeError(
      forge,
      `Force push refused for branch "${branch}": allowForcePush is disabled`,
      { code: "FORCE_PUSH_DENIED" },
    );
  }
  const refSpec = `HEAD:refs/heads/${branch}`;
  const pushArgs = forceRequested ? ["push", "--force", "origin", refSpec] : ["push", "origin", refSpec];
  const pushResult = await options.gitRunner(pushArgs, params.checkoutDir);
  if (pushResult.exitCode !== 0) {
    const rawDetail = (pushResult.stderr || pushResult.stdout || "git push failed").trim();
    const detail = redactSecrets(rawDetail, options.secrets ?? []);
    throw new ForgeError(forge, `git push failed for branch "${branch}": ${detail}`, {
      code: "GIT_PUSH_FAILED",
    });
  }
  const revResult = await options.gitRunner(["rev-parse", "HEAD"], params.checkoutDir);
  if (revResult.exitCode !== 0) {
    const rawDetail = (revResult.stderr || revResult.stdout || "git rev-parse HEAD failed").trim();
    const detail = redactSecrets(rawDetail, options.secrets ?? []);
    throw new ForgeError(forge, `git rev-parse HEAD failed: ${detail}`, {
      code: "GIT_REV_PARSE_FAILED",
    });
  }
  const commitSha = revResult.stdout.trim();
  if (!commitSha) {
    throw new ForgeError(forge, "git rev-parse HEAD returned an empty commit SHA", {
      code: "GIT_REV_PARSE_FAILED",
    });
  }
  return { pushed: true, commitSha };
}

export async function requestJson(options: {
  readonly forge: ForgeType;
  readonly fetchImpl: FetchLike;
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: unknown;
  readonly secrets: readonly (string | undefined)[];
}): Promise<unknown> {
  const init: RequestInit = {
    method: options.method,
    headers: options.body === undefined
      ? { ...options.headers }
      : { ...options.headers, "Content-Type": "application/json" },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  };

  let response: Response;
  try {
    response = await options.fetchImpl(options.url, init);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ForgeError(
      options.forge,
      `${options.forge} HTTP ${options.method} request failed: ${redactSecrets(message, options.secrets)}`,
      { code: "NETWORK_ERROR" },
    );
  }

  let responseText = "";
  try {
    responseText = await response.text();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ForgeError(
      options.forge,
      `${options.forge} HTTP ${response.status} failed reading response body: ${redactSecrets(message, options.secrets)}`,
      { statusCode: response.status, code: "RESPONSE_READ_ERROR" },
    );
  }

  if (!response.ok) {
    const detail = redactSecrets(responseText.trim().slice(0, 500), options.secrets);
    const suffix = detail ? `: ${detail}` : "";
    throw new ForgeError(
      options.forge,
      `${options.forge} API ${options.method} returned HTTP ${response.status}${suffix}`,
      { statusCode: response.status, code: "HTTP_ERROR" },
    );
  }

  if (!responseText.trim()) {
    throw new ForgeError(
      options.forge,
      `${options.forge} API ${options.method} returned an empty response body`,
      { statusCode: response.status, code: "INVALID_RESPONSE" },
    );
  }

  try {
    return JSON.parse(responseText) as unknown;
  } catch {
    throw new ForgeError(
      options.forge,
      `${options.forge} API ${options.method} returned malformed JSON`,
      { statusCode: response.status, code: "INVALID_JSON" },
    );
  }
}
