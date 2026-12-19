import { spawn, type ChildProcess } from "node:child_process";
import type {
  HookEvent,
  HookEventType,
  HookOnAskPolicy,
  HookVerdict,
  HookVerdictDecision,
} from "../contracts/index.js";
import type {
  HookCommandExecutionOutcome,
  LoadedHookCommand,
  ResolvedHookEngineConfig,
} from "./types.js";

export const DEFAULT_PRE_TOOL_TIMEOUT_MS = 30_000;
export const DEFAULT_POST_TOOL_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
export const DEFAULT_MAX_CONCURRENCY = 4;

const DECISION_RANK: Readonly<Record<HookVerdictDecision, number>> = {
  allow: 1,
  ask: 2,
  deny: 3,
  fail_run: 4,
};

export class ConcurrencySemaphore {
  private activeCount = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly maxConcurrency: number) {
    if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) {
      throw new Error(`maxConcurrency must be a positive integer, got ${maxConcurrency}`);
    }
  }

  async acquire(): Promise<void> {
    if (this.activeCount < this.maxConcurrency) {
      this.activeCount += 1;
      return;
    }
    await new Promise<void>((resolveWaiter) => {
      this.waiters.push(resolveWaiter);
    });
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) {
      next();
      return;
    }
    this.activeCount = Math.max(0, this.activeCount - 1);
  }

  async withPermit<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }
}

export function resolveCommandTimeoutMs(
  command: LoadedHookCommand,
  eventType: HookEventType,
  config: ResolvedHookEngineConfig,
): number {
  if (command.timeoutMs !== undefined) {
    return command.timeoutMs;
  }
  if (eventType === "PreToolUse" || eventType === "BeforeShellExecution") {
    return config.preToolTimeoutMs;
  }
  return config.postToolTimeoutMs;
}

export function matchesHookCommand(command: LoadedHookCommand, event: HookEvent): boolean {
  if (command.event !== event.event) {
    return false;
  }
  if (command.matcher === undefined) {
    return true;
  }
  const regex = new RegExp(command.matcher);
  const candidate = event.toolName ?? event.command ?? "";
  return regex.test(candidate);
}

function buildHookEnvironment(
  command: LoadedHookCommand,
  event: HookEvent,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      env[key] = value;
    }
  }

  delete env.GITHUB_PERSONAL_ACCESS_TOKEN;
  delete env.WARP_API_KEY;
  delete env.WARP_TOKEN;
  delete env.CURSOR_TRANSCRIPT_PATH;

  env.WARP_PROJECT_DIR = command.envDir;
  env.CURSOR_PROJECT_DIR = command.envDir;
  env.CLAUDE_PROJECT_DIR = command.envDir;
  env.WARP_VERSION = "0.2.0";
  env.CURSOR_VERSION = "0.2.0";
  env.WARP_HOOK_PROTOCOL_VERSION = "1";
  env.WARP_RUN_ID = event.workItemId;
  env.FACTORY_WORK_ITEM_ID = event.workItemId;
  env.FACTORY_SESSION_ID = event.sessionId;

  return env;
}

function buildHookStdinPayload(event: HookEvent): string {
  const payload: Record<string, unknown> = {
    hook_event_name: event.event,
    event: event.event,
    cwd: event.cwd,
    session_id: event.sessionId,
    sessionId: event.sessionId,
    work_item_id: event.workItemId,
    workItemId: event.workItemId,
    transcript_path: null,
  };
  if (event.toolName !== undefined) {
    payload.tool_name = event.toolName;
    payload.toolName = event.toolName;
  }
  if (event.toolInput !== undefined) {
    payload.tool_input = event.toolInput;
    payload.toolInput = event.toolInput;
  }
  if (event.command !== undefined) {
    payload.command = event.command;
  }
  if (event.filePath !== undefined) {
    payload.file_path = event.filePath;
    payload.filePath = event.filePath;
  }
  if (event.rawPayload !== undefined) {
    payload.raw_payload = event.rawPayload;
  }
  return JSON.stringify(payload);
}

function terminateChildProcess(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) {
    return;
  }
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/T", "/F", "/PID", String(pid)], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.on("error", () => {});
    } catch {
      try {
        child.kill();
      } catch {
        return;
      }
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      return;
    }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractMessageFromRecord(record: Record<string, unknown>): string | undefined {
  for (const field of ["reason", "agent_message", "user_message"] as const) {
    const candidate = record[field];
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return undefined;
}

function parseRawDecision(value: unknown): HookVerdictDecision | undefined {
  if (value === "allow" || value === "deny" || value === "ask" || value === "fail_run") {
    return value;
  }
  return undefined;
}

export function applyOnAskPolicy(
  decision: HookVerdictDecision,
  onAsk: HookOnAskPolicy,
): HookVerdictDecision {
  if (decision !== "ask") {
    return decision;
  }
  return onAsk === "fail_run" ? "fail_run" : "deny";
}

function parseExit2Reason(stderr: string, stdout: string): string {
  const errTrimmed = stderr.trim();
  if (errTrimmed.length > 0) {
    return errTrimmed;
  }
  const outTrimmed = stdout.trim();
  if (outTrimmed.length > 0) {
    try {
      const parsed = JSON.parse(outTrimmed) as unknown;
      if (isPlainObject(parsed)) {
        const msg = extractMessageFromRecord(parsed);
        if (msg !== undefined) {
          return msg;
        }
      }
    } catch {
      return outTrimmed;
    }
    return outTrimmed;
  }
  return "Hook denied action (exit code 2)";
}

export function resolveExitZeroHookOutput(
  stdout: string,
  command: LoadedHookCommand,
  eventType: HookEventType,
  durationMs: number,
): HookCommandExecutionOutcome {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    const error = `Hook "${command.command}" exited 0 with empty stdout (fail-closed)`;
    return {
      failed: true,
      verdict: {
        decision: "deny",
        reason: error,
        error,
        sourcePath: command.sourcePath,
        strict: command.strict,
        durationMs,
      },
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const error = `Hook "${command.command}" returned malformed JSON stdout: ${msg}`;
    return {
      failed: true,
      verdict: {
        decision: "deny",
        reason: error,
        error,
        sourcePath: command.sourcePath,
        strict: command.strict,
        durationMs,
      },
    };
  }

  if (!isPlainObject(parsed)) {
    const error = `Hook "${command.command}" returned non-object JSON stdout`;
    return {
      failed: true,
      verdict: {
        decision: "deny",
        reason: error,
        error,
        sourcePath: command.sourcePath,
        strict: command.strict,
        durationMs,
      },
    };
  }

  if (
    (eventType === "PreToolUse" || eventType === "BeforeShellExecution") &&
    parsed.updated_input !== undefined
  ) {
    const error = `Hook "${command.command}" returned unsupported updated_input on pre-execution boundary`;
    return {
      failed: true,
      verdict: {
        decision: "deny",
        reason: error,
        error,
        sourcePath: command.sourcePath,
        strict: command.strict,
        durationMs,
      },
    };
  }

  const hasDecision = parsed.decision !== undefined;
  const hasPermission = parsed.permission !== undefined;
  const parsedDecision = hasDecision ? parseRawDecision(parsed.decision) : undefined;
  const parsedPermission = hasPermission ? parseRawDecision(parsed.permission) : undefined;

  if ((hasDecision && !parsedDecision) || (hasPermission && !parsedPermission)) {
    const error = `Hook "${command.command}" returned invalid decision/permission value`;
    return {
      failed: true,
      verdict: {
        decision: "deny",
        reason: error,
        error,
        sourcePath: command.sourcePath,
        strict: command.strict,
        durationMs,
      },
    };
  }

  const candidates = [parsedDecision, parsedPermission].filter(
    (item): item is HookVerdictDecision => item !== undefined,
  );
  if (candidates.length === 0) {
    const error = `Hook "${command.command}" JSON stdout missing 'permission' or 'decision'`;
    return {
      failed: true,
      verdict: {
        decision: "deny",
        reason: error,
        error,
        sourcePath: command.sourcePath,
        strict: command.strict,
        durationMs,
      },
    };
  }

  let rawDecision: HookVerdictDecision = candidates[0]!;
  for (const candidate of candidates) {
    if (DECISION_RANK[candidate] > DECISION_RANK[rawDecision]) {
      rawDecision = candidate;
    }
  }

  const mappedDecision = applyOnAskPolicy(rawDecision, command.onAsk);
  const extractedReason = extractMessageFromRecord(parsed);
  const reason =
    extractedReason ??
    (rawDecision === "ask"
      ? `Hook requested approval ('ask') resolved to '${mappedDecision}' via onAsk policy`
      : undefined);

  return {
    failed: false,
    verdict: {
      decision: mappedDecision,
      ...(reason !== undefined ? { reason } : {}),
      sourcePath: command.sourcePath,
      strict: command.strict,
      durationMs,
    },
  };
}

export async function executeHookCommand(
  command: LoadedHookCommand,
  event: HookEvent,
  config: ResolvedHookEngineConfig,
  semaphore: ConcurrencySemaphore,
): Promise<HookCommandExecutionOutcome> {
  return semaphore.withPermit(async () => {
    const startedAt = Date.now();
    const timeoutMs = resolveCommandTimeoutMs(command, event.event, config);
    const stdinPayload = buildHookStdinPayload(event);
    const env = buildHookEnvironment(command, event);

    return new Promise<HookCommandExecutionOutcome>((resolveOutcome) => {
      let settled = false;
      let timedOut = false;
      let exceededOutput = false;
      let spawnError: Error | undefined;
      let stdoutBytes = 0;
      let stderrBytes = 0;
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];

      let child: ChildProcess;
      try {
        child = spawn(command.command, {
          cwd: command.cwd,
          env,
          shell: true,
          detached: process.platform !== "win32",
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const error = `Failed to spawn hook "${command.command}": ${message}`;
        resolveOutcome({
          failed: true,
          verdict: {
            decision: "deny",
            reason: error,
            error,
            sourcePath: command.sourcePath,
            strict: command.strict,
            durationMs: Math.max(0, Date.now() - startedAt),
          },
        });
        return;
      }

      const timer = setTimeout(() => {
        timedOut = true;
        terminateChildProcess(child);
      }, timeoutMs);

      const finish = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        const durationMs = Math.max(0, Date.now() - startedAt);

        if (spawnError) {
          const error = `Hook "${command.command}" spawn error: ${spawnError.message}`;
          resolveOutcome({
            failed: true,
            verdict: {
              decision: "deny",
              reason: error,
              error,
              sourcePath: command.sourcePath,
              strict: command.strict,
              durationMs,
            },
          });
          return;
        }

        if (exceededOutput) {
          const error = `Hook "${command.command}" stdout exceeded ${config.maxOutputBytes} byte limit`;
          resolveOutcome({
            failed: true,
            verdict: {
              decision: "deny",
              reason: error,
              error,
              sourcePath: command.sourcePath,
              strict: command.strict,
              durationMs,
            },
          });
          return;
        }

        if (timedOut) {
          const error = `Hook "${command.command}" timed out after ${timeoutMs}ms`;
          resolveOutcome({
            failed: true,
            verdict: {
              decision: "deny",
              reason: error,
              error,
              sourcePath: command.sourcePath,
              strict: command.strict,
              durationMs,
            },
          });
          return;
        }

        const stdout = Buffer.concat(stdoutChunks).toString("utf8");
        const stderr = Buffer.concat(stderrChunks).toString("utf8");

        if (exitCode === 2) {
          resolveOutcome({
            failed: false,
            verdict: {
              decision: "deny",
              reason: parseExit2Reason(stderr, stdout),
              sourcePath: command.sourcePath,
              strict: command.strict,
              durationMs,
            },
          });
          return;
        }

        if (exitCode !== 0) {
          const detail = stderr.trim() || stdout.trim() || (signal ? `signal ${signal}` : "unknown failure");
          const error = `Hook "${command.command}" failed with exit code ${String(exitCode)}: ${detail}`;
          resolveOutcome({
            failed: true,
            verdict: {
              decision: "deny",
              reason: error,
              error,
              sourcePath: command.sourcePath,
              strict: command.strict,
              durationMs,
            },
          });
          return;
        }

        resolveOutcome(resolveExitZeroHookOutput(stdout, command, event.event, durationMs));
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        if (exceededOutput) {
          return;
        }
        stdoutBytes += chunk.length;
        if (stdoutBytes > config.maxOutputBytes) {
          exceededOutput = true;
          terminateChildProcess(child);
          return;
        }
        stdoutChunks.push(chunk);
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderrBytes >= config.maxOutputBytes) {
          return;
        }
        const remaining = config.maxOutputBytes - stderrBytes;
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        stderrBytes += slice.length;
        stderrChunks.push(slice);
      });

      child.on("error", (err) => {
        spawnError = err;
        finish(null, null);
      });

      child.on("close", (code, signal) => {
        finish(code, signal);
      });

      if (child.stdin) {
        child.stdin.on("error", () => {});
        child.stdin.end(stdinPayload, "utf8");
      }
    });
  });
}

export function mergeHookOutcomes(
  outcomes: readonly HookCommandExecutionOutcome[],
  totalDurationMs: number,
): HookVerdict {
  if (outcomes.length === 0) {
    return {
      decision: "allow",
      strict: false,
      durationMs: totalDurationMs,
    };
  }

  let winner = outcomes[0]!;
  for (let i = 1; i < outcomes.length; i += 1) {
    const candidate = outcomes[i]!;
    const winnerRank = DECISION_RANK[winner.verdict.decision];
    const candidateRank = DECISION_RANK[candidate.verdict.decision];

    if (candidateRank > winnerRank) {
      winner = candidate;
      continue;
    }
    if (candidateRank === winnerRank) {
      if (candidate.failed && !winner.failed) {
        winner = candidate;
        continue;
      }
      if (candidate.verdict.strict && !winner.verdict.strict) {
        winner = candidate;
        continue;
      }
      if (candidate.verdict.reason !== undefined && winner.verdict.reason === undefined) {
        winner = candidate;
      }
    }
  }

  return {
    ...winner.verdict,
    durationMs: totalDurationMs,
  };
}
