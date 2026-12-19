import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type {
  CompiledFactory,
  CompiledHookSource,
  CompiledWorker,
  HookEventType,
  McpServerConfig,
  PreparedHookSession,
  ResolvedRepoCheckout,
} from "../contracts/index.js";
import { DefaultPreparedHookSession } from "./engine.js";
import {
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_POST_TOOL_TIMEOUT_MS,
  DEFAULT_PRE_TOOL_TIMEOUT_MS,
} from "./executor.js";
import {
  collectOrderedHookSources,
  mergeLoadedSourceRecord,
  resolveHookSourceAtPrepare,
} from "./loader.js";
import type {
  LoadedHookCommand,
  LoadedHookSourceRecord,
  SerializedShimCommand,
  SerializedShimConfig,
} from "./types.js";

export interface HookShimOptionsBase {
  readonly workspaceDir: string;
  readonly sessionId?: string;
  readonly workItemId?: string;
  readonly session?: PreparedHookSession;
  readonly worker?: CompiledWorker;
  readonly factory?: CompiledFactory;
  readonly sources?: readonly CompiledHookSource[];
  readonly preparedRepos?: readonly ResolvedRepoCheckout[];
  readonly mcpServers?: Readonly<Record<string, McpServerConfig>>;
  readonly stateDir?: string;
  readonly shimScriptPath?: string;
  readonly shimConfigPath?: string;
  readonly preToolTimeoutMs?: number;
  readonly postToolTimeoutMs?: number;
  readonly defaultTimeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly maxConcurrency?: number;
  readonly computerUseAllowed?: boolean;
}

export interface ClaudeHookSettingsOptions extends HookShimOptionsBase {
  readonly settingsPath?: string;
}

export interface ClaudeHookEntry {
  readonly type: "command";
  readonly command: string;
}

export interface ClaudeHookMatcherGroup {
  readonly matcher?: string;
  readonly hooks: readonly ClaudeHookEntry[];
}

export interface ClaudeCodeSettings {
  readonly hooks: {
    readonly PreToolUse: readonly ClaudeHookMatcherGroup[];
    readonly PostToolUse: readonly ClaudeHookMatcherGroup[];
    readonly Stop: readonly ClaudeHookMatcherGroup[];
    readonly SessionStart: readonly ClaudeHookMatcherGroup[];
    readonly SessionEnd: readonly ClaudeHookMatcherGroup[];
  };
}

export interface ClaudeHookSettingsHandle {
  readonly settingsPath: string;
  readonly shimScriptPath: string;
  readonly shimConfigPath: string;
  readonly settings: ClaudeCodeSettings;
  dispose(): Promise<void>;
}

export interface AgyWorkspaceHooksOptions extends HookShimOptionsBase {}

export interface AgyHookEntry {
  readonly type: "command";
  readonly command: string;
  readonly timeout: number;
}

export interface AgyHookMatcherGroup {
  readonly matcher: string;
  readonly hooks: readonly AgyHookEntry[];
}

export interface AgyHookProfile {
  readonly PreToolUse: readonly AgyHookMatcherGroup[];
  readonly PostToolUse: readonly AgyHookMatcherGroup[];
  readonly Stop: readonly AgyHookMatcherGroup[];
  readonly SessionStart: readonly AgyHookMatcherGroup[];
  readonly SessionEnd: readonly AgyHookMatcherGroup[];
}

export interface AgyWorkspaceHooksHandle {
  readonly hooksPath: string;
  readonly shimScriptPath: string;
  readonly shimConfigPath: string;
  readonly excludePath?: string;
  dispose(): Promise<void>;
}

const AGY_HOOK_ENTRY_KEY = "open-factory-hooks";
const AGY_HOOKS_REL_PATH = ".agents/hooks.json";

function buildShimScriptSource(): string {
  return `import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";

const DECISION_RANK = {
  allow: 1,
  ask: 2,
  deny: 3,
  fail_run: 4,
};

const EVENT_ALIASES = {
  pretooluse: "PreToolUse",
  posttooluse: "PostToolUse",
  beforeshellexecution: "BeforeShellExecution",
  aftershellexecution: "AfterShellExecution",
  stop: "Stop",
  sessionstart: "SessionStart",
  sessionend: "SessionEnd",
};

const SHELL_TOOL_NAMES = new Set([
  "bash",
  "sh",
  "shell",
  "run_command",
  "execute_command",
  "terminal",
]);

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseArgs(argv) {
  const result = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--mode" && i + 1 < argv.length) {
      result.mode = argv[i + 1];
      i += 1;
    } else if (token === "--event" && i + 1 < argv.length) {
      result.event = argv[i + 1];
      i += 1;
    } else if (token === "--config" && i + 1 < argv.length) {
      result.config = argv[i + 1];
      i += 1;
    }
  }
  return result;
}

function readStdin() {
  return new Promise((resolveStdin, rejectStdin) => {
    const chunks = [];
    process.stdin.on("data", (chunk) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    });
    process.stdin.on("end", () => {
      resolveStdin(Buffer.concat(chunks).toString("utf8"));
    });
    process.stdin.on("error", rejectStdin);
  });
}

function emitVerdict(mode, decision, reason) {
  const isBlock = decision === "deny" || decision === "fail_run";
  const safeReason = reason || "Action denied by Open Factory hook policy";
  if (mode === "agy") {
    const payload = isBlock
      ? { decision: "deny", reason: safeReason }
      : { decision: "allow" };
    process.stdout.write(JSON.stringify(payload) + "\\n");
    process.exit(0);
    return;
  }
  if (isBlock) {
    process.stderr.write(safeReason + "\\n");
    process.exit(2);
    return;
  }
  process.exit(0);
}

function extractMcpServerName(rawPayload, toolName) {
  if (isPlainObject(rawPayload)) {
    const direct =
      typeof rawPayload.mcpServer === "string" && rawPayload.mcpServer.trim().length > 0
        ? rawPayload.mcpServer.trim()
        : typeof rawPayload.mcp_server === "string" && rawPayload.mcp_server.trim().length > 0
          ? rawPayload.mcp_server.trim()
          : undefined;
    if (direct !== undefined) {
      return direct;
    }
  }
  if (typeof toolName !== "string" || toolName.trim().length === 0) {
    return undefined;
  }
  const trimmed = toolName.trim();
  if (trimmed.startsWith("mcp__")) {
    const rest = trimmed.slice(5);
    const sep = rest.indexOf("__");
    const server = sep >= 0 ? rest.slice(0, sep) : rest;
    return server.length > 0 ? server : undefined;
  }
  if (trimmed.startsWith("mcp://")) {
    const rest = trimmed.slice(6);
    const [server] = rest.split("/");
    return server && server.length > 0 ? server : undefined;
  }
  if (trimmed.startsWith("mcp:")) {
    const rest = trimmed.slice(4);
    const slash = rest.indexOf("/");
    const colon = rest.indexOf(":");
    const cut = slash >= 0 && colon >= 0 ? Math.min(slash, colon) : Math.max(slash, colon);
    const server = cut >= 0 ? rest.slice(0, cut) : rest;
    return server.length > 0 ? server : undefined;
  }
  if (trimmed.startsWith("mcp/")) {
    const rest = trimmed.slice(4);
    const [server] = rest.split("/");
    return server && server.length > 0 ? server : undefined;
  }
  return undefined;
}

class Semaphore {
  constructor(limit) {
    this.limit = limit;
    this.active = 0;
    this.waiters = [];
  }
  async acquire() {
    if (this.active < this.limit) {
      this.active += 1;
      return;
    }
    await new Promise((res) => this.waiters.push(res));
  }
  release() {
    const next = this.waiters.shift();
    if (next) {
      next();
      return;
    }
    this.active = Math.max(0, this.active - 1);
  }
  async withPermit(fn) {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }
}

function terminateChild(child) {
  if (child.pid === undefined) {
    return;
  }
  if (process.platform === "win32") {
    try {
      const k = spawn("taskkill", ["/T", "/F", "/PID", String(child.pid)], {
        stdio: "ignore",
        windowsHide: true,
      });
      k.on("error", () => {});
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
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      return;
    }
  }
}

function buildCommandEnv(cmd, config, sessionId, workItemId) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) {
      env[k] = v;
    }
  }
  delete env.GITHUB_PERSONAL_ACCESS_TOKEN;
  delete env.WARP_API_KEY;
  delete env.WARP_TOKEN;
  delete env.CURSOR_TRANSCRIPT_PATH;
  env.WARP_PROJECT_DIR = cmd.envDir || config.workspaceDir;
  env.CURSOR_PROJECT_DIR = cmd.envDir || config.workspaceDir;
  env.CLAUDE_PROJECT_DIR = cmd.envDir || config.workspaceDir;
  env.WARP_VERSION = "0.2.0";
  env.CURSOR_VERSION = "0.2.0";
  env.WARP_HOOK_PROTOCOL_VERSION = "1";
  env.WARP_RUN_ID = workItemId;
  env.FACTORY_WORK_ITEM_ID = workItemId;
  env.FACTORY_SESSION_ID = sessionId;
  return env;
}

function extractMessage(obj) {
  for (const field of ["reason", "agent_message", "user_message"]) {
    const value = obj[field];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function parseDecisionValue(value) {
  if (value === "allow" || value === "deny" || value === "ask" || value === "fail_run") {
    return value;
  }
  return undefined;
}

function runSingleCommand(cmd, eventPayload, eventType, config, semaphore) {
  return semaphore.withPermit(() => {
    const timeoutMs =
      typeof cmd.timeoutMs === "number"
        ? cmd.timeoutMs
        : eventType === "PreToolUse" || eventType === "BeforeShellExecution"
          ? config.preToolTimeoutMs
          : config.postToolTimeoutMs;
    const maxOutputBytes = config.maxOutputBytes;
    const env = buildCommandEnv(cmd, config, eventPayload.session_id, eventPayload.work_item_id);
    const stdinText = JSON.stringify(eventPayload);

    return new Promise((resolveCmd) => {
      let settled = false;
      let timedOut = false;
      let exceededOutput = false;
      let spawnErr;
      let stdoutBytes = 0;
      let stderrBytes = 0;
      const stdoutChunks = [];
      const stderrChunks = [];

      let child;
      try {
        child = spawn(cmd.command, {
          cwd: cmd.cwd,
          env,
          shell: true,
          detached: process.platform !== "win32",
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch (err) {
        resolveCmd({
          decision: "deny",
          reason: "Hook spawn failed: " + (err instanceof Error ? err.message : String(err)),
        });
        return;
      }

      const timer = setTimeout(() => {
        timedOut = true;
        terminateChild(child);
      }, timeoutMs);

      const finish = (code, signal) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        if (spawnErr) {
          resolveCmd({
            decision: "deny",
            reason: "Hook spawn error: " + spawnErr.message,
          });
          return;
        }
        if (exceededOutput) {
          resolveCmd({
            decision: "deny",
            reason: "Hook stdout exceeded " + maxOutputBytes + " byte limit",
          });
          return;
        }
        if (timedOut) {
          resolveCmd({
            decision: "deny",
            reason: "Hook timed out after " + timeoutMs + "ms",
          });
          return;
        }

        const stdout = Buffer.concat(stdoutChunks).toString("utf8");
        const stderr = Buffer.concat(stderrChunks).toString("utf8");

        if (code === 2) {
          let reason = stderr.trim();
          if (!reason && stdout.trim()) {
            try {
              const parsedOut = JSON.parse(stdout.trim());
              if (isPlainObject(parsedOut)) {
                reason = extractMessage(parsedOut) || stdout.trim();
              } else {
                reason = stdout.trim();
              }
            } catch {
              reason = stdout.trim();
            }
          }
          resolveCmd({
            decision: "deny",
            reason: reason || "Hook denied action (exit code 2)",
          });
          return;
        }

        if (code !== 0) {
          const detail = stderr.trim() || stdout.trim() || (signal ? "signal " + signal : "exit " + String(code));
          resolveCmd({
            decision: "deny",
            reason: "Hook failed with exit code " + String(code) + ": " + detail,
          });
          return;
        }

        const trimmed = stdout.trim();
        if (!trimmed) {
          resolveCmd({
            decision: "deny",
            reason: "Hook exited 0 with empty stdout (fail-closed)",
          });
          return;
        }

        let parsed;
        try {
          parsed = JSON.parse(trimmed);
        } catch (err) {
          resolveCmd({
            decision: "deny",
            reason: "Hook returned malformed JSON stdout: " + (err instanceof Error ? err.message : String(err)),
          });
          return;
        }

        if (!isPlainObject(parsed)) {
          resolveCmd({
            decision: "deny",
            reason: "Hook returned non-object JSON stdout",
          });
          return;
        }

        if (
          (eventType === "PreToolUse" || eventType === "BeforeShellExecution") &&
          parsed.updated_input !== undefined
        ) {
          resolveCmd({
            decision: "deny",
            reason: "Hook returned unsupported updated_input on pre-execution boundary",
          });
          return;
        }

        const hasDecision = parsed.decision !== undefined;
        const hasPermission = parsed.permission !== undefined;
        const d1 = hasDecision ? parseDecisionValue(parsed.decision) : undefined;
        const d2 = hasPermission ? parseDecisionValue(parsed.permission) : undefined;
        if ((hasDecision && !d1) || (hasPermission && !d2)) {
          resolveCmd({
            decision: "deny",
            reason: "Hook returned invalid decision or permission value",
          });
          return;
        }
        const candidates = [d1, d2].filter(Boolean);
        if (candidates.length === 0) {
          resolveCmd({
            decision: "deny",
            reason: "Hook JSON output missing permission or decision",
          });
          return;
        }
        let rawDecision = candidates[0];
        for (const c of candidates) {
          if (DECISION_RANK[c] > DECISION_RANK[rawDecision]) {
            rawDecision = c;
          }
        }
        const finalDecision =
          rawDecision === "ask" ? (cmd.onAsk === "fail_run" ? "fail_run" : "deny") : rawDecision;
        resolveCmd({
          decision: finalDecision,
          reason: extractMessage(parsed),
        });
      };

      child.stdout.on("data", (chunk) => {
        if (exceededOutput) {
          return;
        }
        stdoutBytes += chunk.length;
        if (stdoutBytes > maxOutputBytes) {
          exceededOutput = true;
          terminateChild(child);
          return;
        }
        stdoutChunks.push(chunk);
      });

      child.stderr.on("data", (chunk) => {
        if (stderrBytes >= maxOutputBytes) {
          return;
        }
        const rem = maxOutputBytes - stderrBytes;
        const slice = chunk.length > rem ? chunk.subarray(0, rem) : chunk;
        stderrBytes += slice.length;
        stderrChunks.push(slice);
      });

      child.on("error", (err) => {
        spawnErr = err;
        finish(null, null);
      });

      child.on("close", (code, signal) => {
        finish(code, signal);
      });

      child.stdin.on("error", () => {});
      child.stdin.end(stdinText, "utf8");
    });
  });
}

const args = parseArgs(process.argv.slice(2));
const mode = args.mode === "agy" ? "agy" : "claude";

process.on("uncaughtException", (err) => {
  const msg = err instanceof Error ? err.message : String(err);
  emitVerdict(mode, "deny", "Hook shim uncaught exception: " + msg);
});

process.on("unhandledRejection", (err) => {
  const msg = err instanceof Error ? err.message : String(err);
  emitVerdict(mode, "deny", "Hook shim unhandled rejection: " + msg);
});

async function main() {
  if (args.mode !== "claude" && args.mode !== "agy") {
    emitVerdict(mode, "deny", "Hook shim invoked with invalid --mode");
    return;
  }
  if (!args.config) {
    emitVerdict(mode, "deny", "Hook shim invoked without --config");
    return;
  }

  let config;
  try {
    config = JSON.parse(readFileSync(args.config, "utf8"));
  } catch (err) {
    emitVerdict(mode, "deny", "Failed to load hook shim config: " + (err instanceof Error ? err.message : String(err)));
    return;
  }

  if (!isPlainObject(config) || !Array.isArray(config.mcpServerNames) || !isPlainObject(config.commandsByEvent)) {
    emitVerdict(mode, "deny", "Invalid hook shim config structure");
    return;
  }

  const rawStdin = await readStdin();
  if (rawStdin.trim().length === 0) {
    emitVerdict(mode, "deny", "Hook shim received empty stdin payload (fail-closed)");
    return;
  }

  let stdinJson;
  try {
    stdinJson = JSON.parse(rawStdin);
  } catch (err) {
    emitVerdict(mode, "deny", "Hook shim received malformed JSON stdin: " + (err instanceof Error ? err.message : String(err)));
    return;
  }

  if (!isPlainObject(stdinJson)) {
    emitVerdict(mode, "deny", "Hook shim stdin payload must be a JSON object");
    return;
  }

  const rawEventName =
    typeof stdinJson.hook_event_name === "string"
      ? stdinJson.hook_event_name
      : typeof stdinJson.event === "string"
        ? stdinJson.event
        : args.event || "PreToolUse";
  const eventType = EVENT_ALIASES[rawEventName.toLowerCase()] || rawEventName;

  const toolName =
    typeof stdinJson.tool_name === "string"
      ? stdinJson.tool_name
      : typeof stdinJson.toolName === "string"
        ? stdinJson.toolName
        : undefined;
  const toolInput = isPlainObject(stdinJson.tool_input)
    ? stdinJson.tool_input
    : isPlainObject(stdinJson.toolInput)
      ? stdinJson.toolInput
      : undefined;
  const commandText =
    typeof stdinJson.command === "string"
      ? stdinJson.command
      : toolInput && typeof toolInput.command === "string"
        ? toolInput.command
        : undefined;
  const filePath =
    typeof stdinJson.file_path === "string"
      ? stdinJson.file_path
      : typeof stdinJson.filePath === "string"
        ? stdinJson.filePath
        : toolInput && typeof toolInput.file_path === "string"
          ? toolInput.file_path
          : undefined;

  const mcpServer = extractMcpServerName(stdinJson, toolName);
  if (mcpServer !== undefined && !config.mcpServerNames.includes(mcpServer)) {
    emitVerdict(
      mode,
      "deny",
      'Unauthorized MCP server "' + mcpServer + '": not present in worker.mcpServers',
    );
    return;
  }

  if (
    config.computerUseAllowed === false &&
    (eventType === "PreToolUse" || eventType === "BeforeShellExecution")
  ) {
    const normalizedTool = typeof toolName === "string" ? toolName.trim().toLowerCase() : "";
    const isBlockedGuiTool =
      normalizedTool === "computer" ||
      normalizedTool === "computer_use" ||
      normalizedTool === "computer-use" ||
      normalizedTool === "xdotool" ||
      normalizedTool === "screencapture" ||
      /^mcp__[^_]+(?:_[^_]+)*__computer/i.test(normalizedTool) ||
      /^mcp[:/].*[/ :]computer/i.test(normalizedTool);
    const isBlockedGuiCmd =
      typeof commandText === "string" && /\\b(xdotool|screencapture)\\b/i.test(commandText);
    if (isBlockedGuiTool || isBlockedGuiCmd) {
      emitVerdict(
        mode,
        "deny",
        "Tool denied: runner has capabilities.computerUse disabled",
      );
      return;
    }
  }

  const isShellTool =
    commandText !== undefined ||
    (typeof toolName === "string" && SHELL_TOOL_NAMES.has(toolName.trim().toLowerCase()));

  const directCommands = Array.isArray(config.commandsByEvent[eventType])
    ? config.commandsByEvent[eventType]
    : [];
  const shellMirrorCommands =
    eventType === "PreToolUse" && isShellTool && Array.isArray(config.commandsByEvent.BeforeShellExecution)
      ? config.commandsByEvent.BeforeShellExecution
      : eventType === "PostToolUse" && isShellTool && Array.isArray(config.commandsByEvent.AfterShellExecution)
        ? config.commandsByEvent.AfterShellExecution
        : [];

  const candidateCommands = [
    ...directCommands.map((cmd) => ({ cmd, targetEvent: eventType })),
    ...shellMirrorCommands.map((cmd) => ({
      cmd,
      targetEvent: eventType === "PreToolUse" ? "BeforeShellExecution" : "AfterShellExecution",
    })),
  ].filter(({ cmd }) => {
    if (typeof cmd.matcher !== "string") {
      return true;
    }
    try {
      const regex = new RegExp(cmd.matcher);
      return regex.test(toolName ?? commandText ?? "");
    } catch {
      return true;
    }
  });

  if (candidateCommands.length === 0) {
    emitVerdict(mode, "allow");
    return;
  }

  const sessionId =
    typeof stdinJson.session_id === "string"
      ? stdinJson.session_id
      : typeof stdinJson.sessionId === "string"
        ? stdinJson.sessionId
        : config.sessionId;
  const workItemId =
    typeof stdinJson.work_item_id === "string"
      ? stdinJson.work_item_id
      : typeof stdinJson.workItemId === "string"
        ? stdinJson.workItemId
        : config.workItemId;
  const cwd =
    typeof stdinJson.cwd === "string" && stdinJson.cwd.length > 0
      ? stdinJson.cwd
      : config.workspaceDir;

  const semaphore = new Semaphore(Math.max(1, Number(config.maxConcurrency) || 4));
  const outcomes = await Promise.all(
    candidateCommands.map(({ cmd, targetEvent }) => {
      const payload = {
        hook_event_name: targetEvent,
        event: targetEvent,
        cwd,
        session_id: sessionId,
        sessionId,
        work_item_id: workItemId,
        workItemId,
        transcript_path: null,
        ...(toolName !== undefined ? { tool_name: toolName, toolName } : {}),
        ...(toolInput !== undefined ? { tool_input: toolInput, toolInput } : {}),
        ...(commandText !== undefined ? { command: commandText } : {}),
        ...(filePath !== undefined ? { file_path: filePath, filePath } : {}),
        raw_payload: stdinJson,
      };
      return runSingleCommand(cmd, payload, targetEvent, config, semaphore);
    }),
  );

  let winning = outcomes[0];
  for (let i = 1; i < outcomes.length; i += 1) {
    const candidate = outcomes[i];
    if (DECISION_RANK[candidate.decision] > DECISION_RANK[winning.decision]) {
      winning = candidate;
    } else if (
      DECISION_RANK[candidate.decision] === DECISION_RANK[winning.decision] &&
      candidate.reason &&
      !winning.reason
    ) {
      winning = candidate;
    }
  }

  emitVerdict(mode, winning.decision, winning.reason);
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  emitVerdict(mode, "deny", "Hook shim execution error: " + msg);
});
`;
}

function formatShimCommand(
  shimScriptPath: string,
  mode: "claude" | "agy",
  eventType: HookEventType,
  shimConfigPath: string,
): string {
  if (process.platform === "win32") {
    const q = (value: string): string => `"${value.replaceAll('"', '\\"')}"`;
    return `call ${q(process.execPath)} ${q(shimScriptPath)} --mode ${mode} --event ${eventType} --config ${q(shimConfigPath)}`;
  }
  const sq = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;
  return [
    sq(process.execPath),
    sq(shimScriptPath),
    "--mode",
    mode,
    "--event",
    eventType,
    "--config",
    sq(shimConfigPath),
  ].join(" ");
}

function groupCommandsByEvent(
  commands: readonly LoadedHookCommand[],
): Partial<Record<HookEventType, SerializedShimCommand[]>> {
  const grouped: Partial<Record<HookEventType, SerializedShimCommand[]>> = {};
  for (const cmd of commands) {
    const list = grouped[cmd.event] ?? [];
    list.push({
      command: cmd.command,
      cwd: cmd.cwd,
      envDir: cmd.envDir,
      sourcePath: cmd.sourcePath,
      strict: cmd.strict,
      onAsk: cmd.onAsk,
      ...(cmd.matcher !== undefined ? { matcher: cmd.matcher } : {}),
      ...(cmd.timeoutMs !== undefined ? { timeoutMs: cmd.timeoutMs } : {}),
    });
    grouped[cmd.event] = list;
  }
  return grouped;
}

interface ResolvedShimInputs {
  readonly sessionId: string;
  readonly workItemId: string;
  readonly workspaceDir: string;
  readonly mcpServerNames: readonly string[];
  readonly computerUseAllowed: boolean;
  readonly getCommands: () => readonly LoadedHookCommand[];
  readonly preToolTimeoutMs: number;
  readonly postToolTimeoutMs: number;
  readonly defaultTimeoutMs: number;
  readonly maxOutputBytes: number;
  readonly maxConcurrency: number;
  readonly defaultSession?: DefaultPreparedHookSession;
}

function resolveShimInputs(options: HookShimOptionsBase): ResolvedShimInputs {
  const workspaceDir = resolve(options.workspaceDir);
  const session = options.session;
  const defaultSession =
    session instanceof DefaultPreparedHookSession ? session : undefined;

  const sessionId = options.sessionId ?? session?.sessionId ?? "session-default";
  const workItemId = options.workItemId ?? session?.workItemId ?? "work-item-default";

  const mcpServersMap =
    options.mcpServers ??
    options.worker?.mcpServers ??
    defaultSession?.mcpServers ??
    {};
  const mcpServerNames = Object.keys(mcpServersMap);
  const runner =
    options.worker?.runner !== undefined
      ? options.factory?.runners[options.worker.runner]
      : undefined;
  const computerUseAllowed =
    options.computerUseAllowed ??
    defaultSession?.isComputerUseAllowed() ??
    (runner?.capabilities.computerUse !== false);

  const engineConfig = defaultSession?.getEngineConfig();
  const defaultTimeoutMs =
    options.defaultTimeoutMs ?? engineConfig?.defaultTimeoutMs ?? DEFAULT_PRE_TOOL_TIMEOUT_MS;
  const preToolTimeoutMs =
    options.preToolTimeoutMs ??
    options.defaultTimeoutMs ??
    engineConfig?.preToolTimeoutMs ??
    DEFAULT_PRE_TOOL_TIMEOUT_MS;
  const postToolTimeoutMs =
    options.postToolTimeoutMs ??
    options.defaultTimeoutMs ??
    engineConfig?.postToolTimeoutMs ??
    DEFAULT_POST_TOOL_TIMEOUT_MS;
  const maxOutputBytes =
    options.maxOutputBytes ?? engineConfig?.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const maxConcurrency =
    options.maxConcurrency ?? engineConfig?.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;

  if (defaultSession) {
    return {
      sessionId,
      workItemId,
      workspaceDir,
      mcpServerNames,
      computerUseAllowed,
      getCommands: () => defaultSession.getLoadedCommands(),
      preToolTimeoutMs,
      postToolTimeoutMs,
      defaultTimeoutMs,
      maxOutputBytes,
      maxConcurrency,
      defaultSession,
    };
  }

  const loadedRecords: LoadedHookSourceRecord[] = [];
  if (options.sources) {
    for (const source of options.sources) {
      if (options.factory) {
        const outcome = resolveHookSourceAtPrepare(
          source,
          options.factory,
          options.preparedRepos,
        );
        if (outcome.kind === "loaded") {
          mergeLoadedSourceRecord(loadedRecords, outcome.record);
        }
      } else if (!source.repository) {
        const outcome = resolveHookSourceAtPrepare(
          source,
          {
            rootDir: workspaceDir,
            schemaVersion: "0.2.0",
            name: "shim-inline",
            codeForges: ["local"],
            repositories: [],
            secrets: [],
            mcpServers: {},
            hooks: [],
            foremanWorker: "foreman",
            workers: {},
            runners: {},
            automations: {},
            webhooks: {},
            scorers: {},
            benchmarks: {},
            sharedSkillPaths: [],
            diagnostics: [],
          },
          options.preparedRepos,
        );
        if (outcome.kind === "loaded") {
          mergeLoadedSourceRecord(loadedRecords, outcome.record);
        }
      }
    }
  } else if (options.factory && options.worker) {
    for (const source of collectOrderedHookSources(options.factory, options.worker)) {
      const outcome = resolveHookSourceAtPrepare(
        source,
        options.factory,
        options.preparedRepos,
      );
      if (outcome.kind === "loaded") {
        mergeLoadedSourceRecord(loadedRecords, outcome.record);
      }
    }
  }

  const staticCommands = loadedRecords.flatMap((record) => record.commands);
  return {
    sessionId,
    workItemId,
    workspaceDir,
    mcpServerNames,
    computerUseAllowed,
    getCommands: () => staticCommands,
    preToolTimeoutMs,
    postToolTimeoutMs,
    defaultTimeoutMs,
    maxOutputBytes,
    maxConcurrency,
  };
}

function buildShimConfigPayload(
  mode: "claude" | "agy",
  resolved: ResolvedShimInputs,
): SerializedShimConfig {
  return {
    mode,
    sessionId: resolved.sessionId,
    workItemId: resolved.workItemId,
    workspaceDir: resolved.workspaceDir,
    mcpServerNames: resolved.mcpServerNames,
    computerUseAllowed: resolved.computerUseAllowed,
    commandsByEvent: groupCommandsByEvent(resolved.getCommands()),
    preToolTimeoutMs: resolved.preToolTimeoutMs,
    postToolTimeoutMs: resolved.postToolTimeoutMs,
    defaultTimeoutMs: resolved.defaultTimeoutMs,
    maxOutputBytes: resolved.maxOutputBytes,
    maxConcurrency: resolved.maxConcurrency,
  };
}

function allocateShimDir(
  stateDir: string | undefined,
  prefix: string,
): { readonly dir: string; readonly ownedTempDir: boolean } {
  if (stateDir) {
    mkdirSync(stateDir, { recursive: true });
    return { dir: resolve(stateDir), ownedTempDir: false };
  }
  return {
    dir: mkdtempSync(join(tmpdir(), prefix)),
    ownedTempDir: true,
  };
}

/**
 * Writes a Claude Code `--settings` JSON file wiring a fail-closed Node hook shim that exits 2 on deny/fail_run.
 */
export async function writeClaudeHookSettings(
  options: ClaudeHookSettingsOptions,
): Promise<ClaudeHookSettingsHandle> {
  const resolved = resolveShimInputs(options);
  const { dir, ownedTempDir } = allocateShimDir(
    options.stateDir,
    "open-factory-claude-hooks-",
  );

  const shimScriptPath = options.shimScriptPath
    ? resolve(options.shimScriptPath)
    : join(dir, "claude-hook-shim.mjs");
  const shimConfigPath = options.shimConfigPath
    ? resolve(options.shimConfigPath)
    : join(dir, "claude-hook-config.json");
  const settingsPath = options.settingsPath
    ? resolve(options.settingsPath)
    : join(dir, "claude-settings.json");

  mkdirSync(dirname(shimScriptPath), { recursive: true });
  mkdirSync(dirname(shimConfigPath), { recursive: true });
  mkdirSync(dirname(settingsPath), { recursive: true });

  const writeConfig = (): void => {
    const configPayload = buildShimConfigPayload("claude", resolved);
    writeFileSync(
      shimConfigPath,
      JSON.stringify(configPayload, null, 2) + "\n",
      "utf8",
    );
  };

  writeFileSync(shimScriptPath, buildShimScriptSource(), "utf8");
  writeConfig();
  resolved.defaultSession?.onDeferredLoaded(writeConfig);

  const makeEntry = (eventType: HookEventType): ClaudeHookEntry => ({
    type: "command",
    command: formatShimCommand(shimScriptPath, "claude", eventType, shimConfigPath),
  });

  const settings: ClaudeCodeSettings = {
    hooks: {
      PreToolUse: [{ matcher: ".*", hooks: [makeEntry("PreToolUse")] }],
      PostToolUse: [{ matcher: ".*", hooks: [makeEntry("PostToolUse")] }],
      Stop: [{ hooks: [makeEntry("Stop")] }],
      SessionStart: [{ hooks: [makeEntry("SessionStart")] }],
      SessionEnd: [{ hooks: [makeEntry("SessionEnd")] }],
    },
  };

  writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n", "utf8");

  const relSettingsPath = relative(resolved.workspaceDir, settingsPath);
  const insideWorkspace =
    relSettingsPath.length > 0 &&
    !relSettingsPath.startsWith("..") &&
    !isAbsolute(relSettingsPath);
  const excludeEntry = insideWorkspace
    ? relSettingsPath.split(/[\\/]/)[0]
    : undefined;
  const excludePath =
    excludeEntry !== undefined && excludeEntry.length > 0
      ? resolveGitExcludePath(resolved.workspaceDir)
      : undefined;
  let excludeState: { readonly added: boolean; readonly createdFile: boolean } = {
    added: false,
    createdFile: false,
  };
  if (excludePath && excludeEntry) {
    excludeState = ensureGitExcludeEntry(excludePath, excludeEntry);
  }

  let disposed = false;
  return {
    settingsPath,
    shimScriptPath,
    shimConfigPath,
    settings,
    async dispose(): Promise<void> {
      if (disposed) {
        return;
      }
      disposed = true;
      if (ownedTempDir) {
        rmSync(dir, { recursive: true, force: true });
      } else {
        rmSync(settingsPath, { force: true });
        rmSync(shimConfigPath, { force: true });
        rmSync(shimScriptPath, { force: true });
        if (
          insideWorkspace &&
          resolve(dir) !== resolved.workspaceDir &&
          existsSync(dir) &&
          readdirSync(dir).length === 0
        ) {
          rmSync(dir, { recursive: true, force: true });
        }
      }
      if (
        excludePath &&
        excludeEntry &&
        excludeState.added &&
        (ownedTempDir || !existsSync(dir) || readdirSync(dir).length === 0)
      ) {
        removeGitExcludeEntry(
          excludePath,
          excludeEntry,
          excludeState.createdFile,
        );
      }
    },
  };
}

function resolveGitExcludePath(workspaceDir: string): string | undefined {
  const dotGitPath = join(workspaceDir, ".git");
  if (!existsSync(dotGitPath)) {
    return undefined;
  }
  const st = statSync(dotGitPath);
  if (st.isDirectory()) {
    return join(dotGitPath, "info", "exclude");
  }
  if (st.isFile()) {
    const content = readFileSync(dotGitPath, "utf8");
    const match = /^gitdir:\s*(.+)$/m.exec(content);
    if (!match?.[1]) {
      return undefined;
    }
    const rawGitDir = match[1].trim();
    const gitDir = isAbsolute(rawGitDir)
      ? rawGitDir
      : resolve(workspaceDir, rawGitDir);
    const commonDirFile = join(gitDir, "commondir");
    let commonDir = gitDir;
    if (existsSync(commonDirFile)) {
      const rawCommon = readFileSync(commonDirFile, "utf8").trim();
      if (rawCommon.length > 0) {
        commonDir = isAbsolute(rawCommon)
          ? rawCommon
          : resolve(gitDir, rawCommon);
      }
    }
    return join(commonDir, "info", "exclude");
  }
  return undefined;
}

function ensureGitExcludeEntry(
  excludePath: string,
  entry: string,
): { readonly added: boolean; readonly createdFile: boolean } {
  const existed = existsSync(excludePath);
  if (!existed) {
    mkdirSync(dirname(excludePath), { recursive: true });
    writeFileSync(excludePath, `${entry}\n`, "utf8");
    return { added: true, createdFile: true };
  }
  const current = readFileSync(excludePath, "utf8");
  const lines = current.split(/\r?\n/).map((line) => line.trim());
  if (lines.includes(entry)) {
    return { added: false, createdFile: false };
  }
  const prefix = current.length === 0 || current.endsWith("\n") ? "" : "\n";
  writeFileSync(excludePath, `${current}${prefix}${entry}\n`, "utf8");
  return { added: true, createdFile: false };
}

function removeGitExcludeEntry(
  excludePath: string,
  entry: string,
  createdFile: boolean,
): void {
  if (!existsSync(excludePath)) {
    return;
  }
  const current = readFileSync(excludePath, "utf8");
  const remaining = current
    .split(/\r?\n/)
    .filter((line) => line.trim() !== entry && line.length > 0);
  if (createdFile && remaining.length === 0) {
    rmSync(excludePath, { force: true });
    return;
  }
  const nextText = remaining.length > 0 ? `${remaining.join("\n")}\n` : "";
  writeFileSync(excludePath, nextText, "utf8");
}

/**
 * Stages `<workspaceDir>/.agents/hooks.json` with git-exclude protection and an exit-0 JSON-deny Node shim for `agy`.
 */
export async function stageAgyWorkspaceHooks(
  options: AgyWorkspaceHooksOptions,
): Promise<AgyWorkspaceHooksHandle> {
  const resolved = resolveShimInputs(options);
  const { dir, ownedTempDir } = allocateShimDir(
    options.stateDir,
    "open-factory-agy-hooks-",
  );

  const shimScriptPath = options.shimScriptPath
    ? resolve(options.shimScriptPath)
    : join(dir, "agy-hook-shim.mjs");
  const shimConfigPath = options.shimConfigPath
    ? resolve(options.shimConfigPath)
    : join(dir, "agy-hook-config.json");

  mkdirSync(dirname(shimScriptPath), { recursive: true });
  mkdirSync(dirname(shimConfigPath), { recursive: true });

  const writeConfig = (): void => {
    const configPayload = buildShimConfigPayload("agy", resolved);
    writeFileSync(
      shimConfigPath,
      JSON.stringify(configPayload, null, 2) + "\n",
      "utf8",
    );
  };

  writeFileSync(shimScriptPath, buildShimScriptSource(), "utf8");
  writeConfig();
  resolved.defaultSession?.onDeferredLoaded(writeConfig);

  const excludePath = resolveGitExcludePath(resolved.workspaceDir);
  let excludeState: { readonly added: boolean; readonly createdFile: boolean } = {
    added: false,
    createdFile: false,
  };
  if (excludePath) {
    excludeState = ensureGitExcludeEntry(excludePath, AGY_HOOKS_REL_PATH);
  }

  const agentsDir = join(resolved.workspaceDir, ".agents");
  const hooksPath = join(agentsDir, "hooks.json");
  const hadPreviousHooksFile = existsSync(hooksPath);
  const previousRawHooks = hadPreviousHooksFile
    ? readFileSync(hooksPath, "utf8")
    : undefined;

  let existingHooksMap: Record<string, unknown> = {};
  if (previousRawHooks !== undefined) {
    try {
      const parsed = JSON.parse(previousRawHooks) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        existingHooksMap = parsed as Record<string, unknown>;
      }
    } catch {
      existingHooksMap = {};
    }
  }

  const makeAgyGroup = (
    eventType: HookEventType,
    timeoutMs: number,
  ): AgyHookMatcherGroup => ({
    matcher: "*",
    hooks: [
      {
        type: "command",
        command: formatShimCommand(shimScriptPath, "agy", eventType, shimConfigPath),
        timeout: Math.max(1, Math.ceil(timeoutMs / 1000)),
      },
    ],
  });

  const agyProfile: AgyHookProfile = {
    PreToolUse: [makeAgyGroup("PreToolUse", resolved.preToolTimeoutMs)],
    PostToolUse: [makeAgyGroup("PostToolUse", resolved.postToolTimeoutMs)],
    Stop: [makeAgyGroup("Stop", resolved.postToolTimeoutMs)],
    SessionStart: [makeAgyGroup("SessionStart", resolved.postToolTimeoutMs)],
    SessionEnd: [makeAgyGroup("SessionEnd", resolved.postToolTimeoutMs)],
  };

  mkdirSync(agentsDir, { recursive: true });
  const nextHooksMap: Record<string, unknown> = {
    ...existingHooksMap,
    [AGY_HOOK_ENTRY_KEY]: agyProfile,
  };
  writeFileSync(hooksPath, JSON.stringify(nextHooksMap, null, 2) + "\n", "utf8");

  let disposed = false;
  return {
    hooksPath,
    shimScriptPath,
    shimConfigPath,
    ...(excludePath !== undefined ? { excludePath } : {}),
    async dispose(): Promise<void> {
      if (disposed) {
        return;
      }
      disposed = true;

      if (hadPreviousHooksFile && previousRawHooks !== undefined) {
        if (existsSync(hooksPath)) {
          try {
            const current = JSON.parse(readFileSync(hooksPath, "utf8")) as unknown;
            if (typeof current === "object" && current !== null && !Array.isArray(current)) {
              const copy = { ...(current as Record<string, unknown>) };
              delete copy[AGY_HOOK_ENTRY_KEY];
              writeFileSync(hooksPath, JSON.stringify(copy, null, 2) + "\n", "utf8");
            } else {
              writeFileSync(hooksPath, previousRawHooks, "utf8");
            }
          } catch {
            writeFileSync(hooksPath, previousRawHooks, "utf8");
          }
        }
      } else {
        rmSync(hooksPath, { force: true });
        if (existsSync(agentsDir) && readdirSync(agentsDir).length === 0) {
          rmSync(agentsDir, { recursive: true, force: true });
        }
      }

      if (excludePath && excludeState.added) {
        removeGitExcludeEntry(
          excludePath,
          AGY_HOOKS_REL_PATH,
          excludeState.createdFile,
        );
      }

      if (ownedTempDir) {
        rmSync(dir, { recursive: true, force: true });
      } else {
        rmSync(shimConfigPath, { force: true });
        rmSync(shimScriptPath, { force: true });
      }
    },
  };
}
