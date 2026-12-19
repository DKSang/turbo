import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type {
  ChildSpawnDirective,
  HarnessDriver,
  HarnessTurnInput,
  HarnessTurnResult,
  HookEventType,
  HookVerdict,
  McpServerConfig,
  SpawnStreamHandle,
  TokenUsage,
} from "../contracts/index.js";
import { assembleSystemPrompt, parseDirectivePayloads } from "./prompt.js";

const SAFE_OS_ENV_KEYS = new Set([
  "PATH",
  "SYSTEMROOT",
  "TEMP",
  "TMP",
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "COMSPEC",
  "PATHEXT",
  "WINDIR",
  "SYSTEMDRIVE",
  "HOMEDRIVE",
  "HOMEPATH",
  "OS",
  "LANG",
  "LC_ALL",
  "TERM",
]);

const SECRET_ENV_PATTERN = /(?:^|_)(?:TOKEN|SECRET|KEY|PASSWORD|PAT)$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeSessionFileToken(sessionId: string): string {
  const sanitized = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_");
  return sanitized.length > 0 ? sanitized : "session";
}

function deleteCaseInsensitiveKey(
  target: Record<string, string>,
  key: string,
): void {
  const normalized = key.toUpperCase();
  for (const existingKey of Object.keys(target)) {
    if (existingKey.toUpperCase() === normalized) {
      delete target[existingKey];
    }
  }
}

function setCaseAwareEnvKey(
  target: Record<string, string>,
  key: string,
  value: string,
): void {
  if (process.platform === "win32") {
    deleteCaseInsensitiveKey(target, key);
  }
  target[key] = value;
}

function buildFallbackScrubbedEnv(
  providedEnv: Readonly<Record<string, string>> | undefined,
  mappedEnv: Readonly<Record<string, string>>,
): Record<string, string> {
  const result: Record<string, string> = {};

  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) {
      continue;
    }
    const upperKey = key.toUpperCase();
    if (SAFE_OS_ENV_KEYS.has(upperKey)) {
      result[key] = value;
      continue;
    }
    if (SECRET_ENV_PATTERN.test(key)) {
      continue;
    }
    result[key] = value;
  }

  if (providedEnv !== undefined) {
    for (const [key, value] of Object.entries(providedEnv)) {
      setCaseAwareEnvKey(result, key, value);
    }
  }

  for (const [key, value] of Object.entries(mappedEnv)) {
    setCaseAwareEnvKey(result, key, value);
  }

  return result;
}

function resolveHarnessAuthAndEndpointEnv(
  driver: HarnessDriver,
  input: HarnessTurnInput,
):
  | { readonly ok: true; readonly env: Record<string, string> }
  | { readonly ok: false; readonly error: string } {
  const mapped: Record<string, string> = {};
  const auth = input.worker.harness?.auth;

  if (auth?.source === "secret") {
    const secretValue = input.env?.[auth.secretName];
    if (typeof secretValue !== "string" || secretValue.trim().length === 0) {
      return {
        ok: false,
        error: `Missing required harness auth secret "${auth.secretName}" for driver "${String(driver)}"`,
      };
    }

    if (driver === "claude-code") {
      mapped.ANTHROPIC_API_KEY = secretValue;
    } else if (driver === "codex") {
      mapped.OPENAI_API_KEY = secretValue;
      mapped.CODEX_API_KEY = secretValue;
    } else if (driver === "agy") {
      mapped.GEMINI_API_KEY = secretValue;
    } else {
      mapped.OPENAI_API_KEY = secretValue;
    }
  }

  const baseUrl = input.worker.harness?.baseUrl?.trim();
  if (baseUrl !== undefined && baseUrl.length > 0) {
    mapped.ANTHROPIC_BASE_URL = baseUrl;
    mapped.OPENAI_BASE_URL = baseUrl;
    mapped.OLLAMA_HOST = baseUrl;
  }

  return { ok: true, env: mapped };
}

/**
 * Resolves the staged `.factory-hooks/claude-settings-<sessionId>.json` file path if present.
 */
export function resolveStagedClaudeSettingsPath(
  workDir: string,
  sessionId: string,
): string | undefined {
  if (workDir.trim().length === 0) {
    return undefined;
  }
  const hooksDir = join(resolve(workDir), ".factory-hooks");
  const safePath = join(
    hooksDir,
    `claude-settings-${sanitizeSessionFileToken(sessionId)}.json`,
  );
  if (existsSync(safePath)) {
    return safePath;
  }
  const rawPath = join(hooksDir, `claude-settings-${sessionId}.json`);
  if (rawPath !== safePath && existsSync(rawPath)) {
    return rawPath;
  }
  return undefined;
}

interface TempMcpConfigHandle {
  readonly path: string;
  cleanup(): void;
}

function serializeMcpServerEntry(
  config: McpServerConfig,
): Record<string, unknown> {
  if (config.transport === "stdio") {
    return {
      type: "stdio",
      command: config.command,
      ...(config.args !== undefined ? { args: [...config.args] } : {}),
      ...(config.env !== undefined ? { env: { ...config.env } } : {}),
    };
  }
  return {
    type: "http",
    url: config.url,
    ...(config.headers !== undefined ? { headers: { ...config.headers } } : {}),
  };
}

function writeTurnMcpConfig(
  workDir: string,
  sessionId: string,
  mcpServers: Readonly<Record<string, McpServerConfig>>,
): TempMcpConfigHandle | undefined {
  const entries = Object.entries(mcpServers);
  if (entries.length === 0) {
    return undefined;
  }

  const resolvedWorkDir = resolve(workDir);
  const hooksDir = join(resolvedWorkDir, ".factory-hooks");
  const configPath = join(
    hooksDir,
    `mcp-config-${sanitizeSessionFileToken(sessionId)}.json`,
  );

  const serializedServers: Record<string, Record<string, unknown>> = {};
  for (const [name, serverConfig] of entries) {
    serializedServers[name] = serializeMcpServerEntry(serverConfig);
  }

  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(
    configPath,
    JSON.stringify({ mcpServers: serializedServers }, null, 2) + "\n",
    "utf8",
  );

  return {
    path: configPath,
    cleanup(): void {
      rmSync(configPath, { force: true });
      if (existsSync(hooksDir) && readdirSync(hooksDir).length === 0) {
        rmSync(hooksDir, { recursive: true, force: true });
      }
    },
  };
}

function killProcessTree(pid: number | undefined): void {
  if (pid === undefined || pid <= 0) {
    return;
  }
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/T", "/F", "/PID", String(pid)], {
        windowsHide: true,
        stdio: "ignore",
      });
      killer.unref();
    } catch {
      try {
        process.kill(pid, "SIGKILL");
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
      process.kill(pid, "SIGKILL");
    } catch {
      return;
    }
  }
}

function isHookBlocking(verdict: HookVerdict): boolean {
  return verdict.decision !== "allow";
}

function formatHookBlockError(event: HookEventType, verdict: HookVerdict): string {
  const detail = verdict.reason ?? verdict.error ?? "blocked by hook";
  return `Hook ${event} blocked (${verdict.decision}): ${detail}`;
}

function extractNumber(
  source: Readonly<Record<string, unknown>>,
  ...keys: readonly string[]
): number | undefined {
  for (const key of keys) {
    const val = source[key];
    if (typeof val === "number" && Number.isFinite(val)) {
      return val;
    }
  }
  return undefined;
}

function extractTokenUsage(
  event: Readonly<Record<string, unknown>>,
): TokenUsage | undefined {
  const usageSource = isRecord(event.usage) ? event.usage : event;
  const inputTokens = extractNumber(usageSource, "input_tokens", "inputTokens");
  const outputTokens = extractNumber(
    usageSource,
    "output_tokens",
    "outputTokens",
  );
  const cacheReadTokens = extractNumber(
    usageSource,
    "cache_read_input_tokens",
    "cache_read_tokens",
    "cached_input_tokens",
    "cacheReadTokens",
    "cachedInputTokens",
  );
  const cacheWriteTokens = extractNumber(
    usageSource,
    "cache_creation_input_tokens",
    "cache_write_tokens",
    "cacheWriteTokens",
  );
  const totalCostUsd =
    extractNumber(event, "total_cost_usd", "totalCostUsd") ??
    extractNumber(usageSource, "total_cost_usd", "totalCostUsd");

  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cacheReadTokens === undefined &&
    cacheWriteTokens === undefined &&
    totalCostUsd === undefined
  ) {
    return undefined;
  }

  return {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(totalCostUsd !== undefined ? { totalCostUsd } : {}),
  };
}

interface ExtractedToolHookCall {
  readonly event: "PreToolUse" | "PostToolUse";
  readonly toolName: string;
  readonly toolInput?: Readonly<Record<string, unknown>>;
  readonly command?: string;
  readonly filePath?: string;
}

function extractToolInputMetadata(toolInput: unknown): {
  readonly toolInput?: Readonly<Record<string, unknown>>;
  readonly command?: string;
  readonly filePath?: string;
} {
  if (!isRecord(toolInput)) {
    return {};
  }
  const command =
    typeof toolInput.command === "string" ? toolInput.command : undefined;
  const filePathCandidate =
    toolInput.file_path ?? toolInput.filePath ?? toolInput.path;
  const filePath =
    typeof filePathCandidate === "string" ? filePathCandidate : undefined;
  return {
    toolInput,
    ...(command !== undefined ? { command } : {}),
    ...(filePath !== undefined ? { filePath } : {}),
  };
}

function extractToolHookCalls(
  event: Readonly<Record<string, unknown>>,
  toolUseNamesById: Map<string, string>,
): ExtractedToolHookCall[] {
  const calls: ExtractedToolHookCall[] = [];
  const type = event.type;

  if (type === "tool_use" || type === "tool_call") {
    const rawName = event.name ?? event.toolName;
    if (typeof rawName === "string" && rawName.length > 0) {
      if (typeof event.id === "string") {
        toolUseNamesById.set(event.id, rawName);
      }
      const meta = extractToolInputMetadata(
        event.input ?? event.toolInput ?? event.args,
      );
      calls.push({
        event: "PreToolUse",
        toolName: rawName,
        ...meta,
      });
    }
  } else if (type === "tool_result") {
    const toolId = typeof event.tool_use_id === "string" ? event.tool_use_id : undefined;
    const rawName =
      event.name ??
      event.toolName ??
      (toolId !== undefined ? toolUseNamesById.get(toolId) : undefined) ??
      "unknown";
    if (typeof rawName === "string") {
      calls.push({
        event: "PostToolUse",
        toolName: rawName,
      });
    }
  }

  if (
    (type === "item.started" || type === "item.completed") &&
    isRecord(event.item)
  ) {
    const hookEvent: "PreToolUse" | "PostToolUse" =
      type === "item.started" ? "PreToolUse" : "PostToolUse";
    const item = event.item;
    if (item.type === "command_execution" && typeof item.command === "string") {
      calls.push({
        event: hookEvent,
        toolName: "Bash",
        toolInput: { command: item.command },
        command: item.command,
      });
    } else if (
      item.type === "mcp_tool_call" &&
      typeof item.server === "string" &&
      typeof item.tool === "string"
    ) {
      const meta =
        hookEvent === "PreToolUse"
          ? extractToolInputMetadata(item.arguments ?? item.input)
          : {};
      calls.push({
        event: hookEvent,
        toolName: `mcp__${item.server}__${item.tool}`,
        ...meta,
      });
    }
  }

  const message = event.message;
  if (isRecord(message) && Array.isArray(message.content)) {
    for (const block of message.content) {
      if (!isRecord(block)) {
        continue;
      }
      if (block.type === "tool_use" && typeof block.name === "string") {
        if (typeof block.id === "string") {
          toolUseNamesById.set(block.id, block.name);
        }
        const meta = extractToolInputMetadata(block.input);
        calls.push({
          event: "PreToolUse",
          toolName: block.name,
          ...meta,
        });
      } else if (block.type === "tool_result") {
        const toolId =
          typeof block.tool_use_id === "string" ? block.tool_use_id : undefined;
        const resolvedName =
          (typeof block.name === "string" ? block.name : undefined) ??
          (toolId !== undefined ? toolUseNamesById.get(toolId) : undefined) ??
          "unknown";
        calls.push({
          event: "PostToolUse",
          toolName: resolvedName,
        });
      }
    }
  }

  return calls;
}

function extractTextFromEvent(event: Readonly<Record<string, unknown>>): string {
  const type = event.type;
  if (type === "assistant" && isRecord(event.message)) {
    const content = event.message.content;
    if (Array.isArray(content)) {
      const parts: string[] = [];
      for (const block of content) {
        if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
          parts.push(block.text);
        }
      }
      return parts.join("");
    }
  }

  if (type === "content_block_delta" && isRecord(event.delta)) {
    if (event.delta.type === "text_delta" && typeof event.delta.text === "string") {
      return event.delta.text;
    }
  }

  if (type === "item.completed" && isRecord(event.item)) {
    const item = event.item;
    if (typeof item.text === "string") {
      return item.text;
    }
    if (Array.isArray(item.content)) {
      const parts: string[] = [];
      for (const block of item.content) {
        if (
          isRecord(block) &&
          typeof block.text === "string" &&
          (block.type === "text" || block.type === "output_text" || block.type === undefined)
        ) {
          parts.push(block.text);
        }
      }
      return parts.join("");
    }
  }

  if (type === "text" || type === "message" || type === "output") {
    if (typeof event.text === "string") {
      return event.text;
    }
    if (typeof event.content === "string") {
      return event.content;
    }
  }

  return "";
}

function extractErrorMessage(event: Readonly<Record<string, unknown>>): string | undefined {
  if (typeof event.error === "string" && event.error.trim().length > 0) {
    return event.error;
  }
  if (isRecord(event.error) && typeof event.error.message === "string") {
    return event.error.message;
  }
  if (typeof event.message === "string" && event.message.trim().length > 0) {
    return event.message;
  }
  if (typeof event.result === "string" && event.result.trim().length > 0) {
    return event.result;
  }
  return undefined;
}

function resolveSpawnInvocation(
  binaryPath: string,
  args: readonly string[],
): {
  readonly command: string;
  readonly spawnArgs: readonly string[];
  readonly shell: boolean;
} {
  if (/\.(mjs|js|cjs)$/i.test(binaryPath)) {
    return {
      command: process.execPath,
      spawnArgs: [binaryPath, ...args],
      shell: false,
    };
  }
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(binaryPath)) {
    return {
      command: binaryPath,
      spawnArgs: args,
      shell: true,
    };
  }
  return {
    command: binaryPath,
    spawnArgs: args,
    shell: false,
  };
}

export interface NdjsonDriverSpec {
  readonly driver?: HarnessDriver;
  readonly binaryPath: string;
  readonly buildArgs: (
    input: HarnessTurnInput,
    assembledSystemPrompt: string,
    mcpConfigPath: string | undefined,
  ) => readonly string[];
  readonly buildStdinPayload: (
    input: HarnessTurnInput,
    assembledSystemPrompt: string,
  ) => string;
  readonly activePidsBySession: Map<string, number>;
  readonly activeKillersBySession?: Map<string, () => void>;
  readonly allowRawStdout?: boolean;
  readonly extraEnv?: (
    input: HarnessTurnInput,
    assembledSystemPrompt: string,
  ) => Readonly<Record<string, string>>;
}

export async function runNdjsonHarnessTurn(
  input: HarnessTurnInput,
  spec: NdjsonDriverSpec,
): Promise<HarnessTurnResult> {
  const startedAt = Date.now();
  const effectiveDriver =
    spec.driver ?? input.worker.harness?.type ?? "claude-code";

  const authResolution = resolveHarnessAuthAndEndpointEnv(
    effectiveDriver,
    input,
  );
  if (!authResolution.ok) {
    return {
      sessionId: input.sessionId,
      success: false,
      outputText: "",
      durationMs: Date.now() - startedAt,
      error: authResolution.error,
    };
  }

  const startVerdict = await input.hooks.evaluate({
    event: "SessionStart",
    cwd: input.lease.workDir,
    sessionId: input.sessionId,
    workItemId: input.workItemId,
  });

  if (isHookBlocking(startVerdict)) {
    return {
      sessionId: input.sessionId,
      success: false,
      outputText: "",
      durationMs: Date.now() - startedAt,
      error: formatHookBlockError("SessionStart", startVerdict),
    };
  }

  const assembledSystemPrompt = assembleSystemPrompt(input);
  const extraDriverEnv = spec.extraEnv?.(input, assembledSystemPrompt) ?? {};
  const mappedEnv: Record<string, string> = {
    ...authResolution.env,
    ...extraDriverEnv,
  };

  let mcpConfigHandle: TempMcpConfigHandle | undefined;
  let currentSessionId = input.sessionId;
  const rawEvents: Record<string, unknown>[] = [];
  const textChunks: string[] = [];
  let resultFallbackText: string | undefined;
  let resultError: string | undefined;
  let resultIsError = false;
  let usage: TokenUsage | undefined;
  let hookError: string | undefined;
  let timedOut = false;
  let stderr = "";
  const toolUseNamesById = new Map<string, string>();
  let eventQueue: Promise<void> = Promise.resolve();

  try {
    mcpConfigHandle = writeTurnMcpConfig(
      input.lease.workDir,
      input.sessionId,
      input.worker.mcpServers,
    );

    const cliArgs = spec.buildArgs(
      input,
      assembledSystemPrompt,
      mcpConfigHandle?.path,
    );
    const stdinPayload = spec.buildStdinPayload(input, assembledSystemPrompt);
    const invocation = resolveSpawnInvocation(spec.binaryPath, cliArgs);
    const processCwd = input.lease.repos[0]?.checkoutPath ?? input.lease.workDir;

    const processExit = await new Promise<{
      readonly exitCode: number;
      readonly spawnError?: Error;
    }>((resolveExit) => {
      let settled = false;
      let lineBuffer = "";
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      let killFollowupHandle: ReturnType<typeof setTimeout> | undefined;
      let activeKill: () => void = () => undefined;

      const settle = (outcome: {
        readonly exitCode: number;
        readonly spawnError?: Error;
      }): void => {
        if (settled) {
          return;
        }
        settled = true;
        if (timeoutHandle !== undefined) {
          clearTimeout(timeoutHandle);
        }
        if (killFollowupHandle !== undefined) {
          clearTimeout(killFollowupHandle);
        }
        spec.activePidsBySession.delete(input.sessionId);
        spec.activeKillersBySession?.delete(input.sessionId);
        resolveExit(outcome);
      };

      const handleParsedLine = (line: string): void => {
        const trimmed = line.trim();
        if (trimmed.length === 0) {
          return;
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed) as unknown;
        } catch {
          if (spec.allowRawStdout === true) {
            textChunks.push(textChunks.length > 0 ? `\n${line}` : line);
          }
          return;
        }

        if (!isRecord(parsed)) {
          if (spec.allowRawStdout === true) {
            textChunks.push(textChunks.length > 0 ? `\n${line}` : line);
          }
          return;
        }

        rawEvents.push(parsed);

        const streamSessionId =
          parsed.session_id ??
          parsed.sessionId ??
          parsed.thread_id ??
          parsed.threadId;
        if (
          typeof streamSessionId === "string" &&
          streamSessionId.trim().length > 0
        ) {
          currentSessionId = streamSessionId.trim();
        }

        const chunkText = extractTextFromEvent(parsed);
        if (chunkText.length > 0) {
          textChunks.push(chunkText);
        }

        if (parsed.type === "result") {
          if (typeof parsed.result === "string") {
            resultFallbackText = parsed.result;
          }
          if (parsed.is_error === true || parsed.subtype === "error") {
            resultIsError = true;
            resultError = extractErrorMessage(parsed) ?? resultError;
          }
          const extractedUsage = extractTokenUsage(parsed);
          if (extractedUsage !== undefined) {
            usage = extractedUsage;
          }
        } else if (parsed.type === "turn.completed") {
          const extractedUsage = extractTokenUsage(parsed);
          if (extractedUsage !== undefined) {
            usage = extractedUsage;
          }
        } else if (parsed.type === "turn.failed" || parsed.type === "error") {
          resultIsError = true;
          resultError = extractErrorMessage(parsed) ?? resultError;
        } else {
          const maybeUsage = extractTokenUsage(parsed);
          if (maybeUsage !== undefined) {
            usage = maybeUsage;
          }
        }

        const toolCalls = extractToolHookCalls(parsed, toolUseNamesById);
        if (toolCalls.length > 0) {
          eventQueue = eventQueue.then(async () => {
            for (const toolCall of toolCalls) {
              if (hookError !== undefined) {
                return;
              }
              const verdict = await input.hooks.evaluate({
                event: toolCall.event,
                toolName: toolCall.toolName,
                toolInput: toolCall.toolInput,
                command: toolCall.command,
                filePath: toolCall.filePath,
                cwd: input.lease.workDir,
                sessionId: currentSessionId,
                workItemId: input.workItemId,
                rawPayload: parsed,
              });
              if (isHookBlocking(verdict)) {
                hookError = formatHookBlockError(toolCall.event, verdict);
                activeKill();
                return;
              }
            }
          });
        }
      };

      const startTimeout = (onTimeoutKill: () => void): void => {
        if (input.timeoutMs !== undefined && input.timeoutMs > 0) {
          timeoutHandle = setTimeout(() => {
            timedOut = true;
            activeKill();
            killFollowupHandle = setTimeout(() => {
              onTimeoutKill();
              settle({ exitCode: 124 });
            }, 1500);
          }, input.timeoutMs);
        }
      };

      const spawnStreamFn = input.lease.spawnStream;
      if (typeof spawnStreamFn === "function") {
        const streamEnv: Record<string, string> = {
          ...input.env,
          ...mappedEnv,
        };
        void spawnStreamFn({
          command: invocation.command,
          args: [...invocation.spawnArgs],
          cwd: processCwd,
          env: streamEnv,
          stdinPayload,
        }).then(
          (handle: SpawnStreamHandle) => {
            if (settled) {
              try {
                handle.kill();
              } catch {
                return;
              }
              return;
            }
            activeKill = () => {
              try {
                handle.kill();
              } catch {
                return;
              }
              if (handle.pid !== undefined) {
                killProcessTree(handle.pid);
              }
            };
            spec.activeKillersBySession?.set(input.sessionId, activeKill);
            if (handle.pid !== undefined) {
              spec.activePidsBySession.set(input.sessionId, handle.pid);
            }

            const stdoutDecoder = new StringDecoder("utf8");
            const stderrDecoder = new StringDecoder("utf8");
            let stdoutEnded = false;
            let waitOutcome: { readonly exitCode: number } | undefined;

            const tryFinalizeStream = (): void => {
              if (!stdoutEnded || waitOutcome === undefined) {
                return;
              }
              const trailing = stdoutDecoder.end();
              if (trailing.length > 0) {
                lineBuffer += trailing;
              }
              if (lineBuffer.trim().length > 0) {
                handleParsedLine(lineBuffer);
                lineBuffer = "";
              }
              const trailingErr = stderrDecoder.end();
              if (trailingErr.length > 0) {
                stderr += trailingErr;
              }
              settle({ exitCode: waitOutcome.exitCode });
            };

            const markStdoutEnded = (): void => {
              if (stdoutEnded) {
                return;
              }
              stdoutEnded = true;
              tryFinalizeStream();
            };

            handle.stdout.on("data", (chunk: Buffer | string) => {
              const text =
                typeof chunk === "string"
                  ? chunk
                  : stdoutDecoder.write(Buffer.from(chunk));
              lineBuffer += text;
              let newlineIdx = lineBuffer.indexOf("\n");
              while (newlineIdx !== -1) {
                const line = lineBuffer.slice(0, newlineIdx);
                lineBuffer = lineBuffer.slice(newlineIdx + 1);
                handleParsedLine(line);
                newlineIdx = lineBuffer.indexOf("\n");
              }
            });
            handle.stdout.once("end", markStdoutEnded);
            handle.stdout.once("close", markStdoutEnded);

            handle.stderr.on("data", (chunk: Buffer | string) => {
              stderr +=
                typeof chunk === "string"
                  ? chunk
                  : stderrDecoder.write(Buffer.from(chunk));
            });

            startTimeout(() => {
              const destroyableOut = handle.stdout as unknown as {
                destroy?: () => void;
              };
              const destroyableErr = handle.stderr as unknown as {
                destroy?: () => void;
              };
              destroyableOut.destroy?.();
              destroyableErr.destroy?.();
            });

            handle.wait().then(
              (result) => {
                waitOutcome = {
                  exitCode: result.exitCode ?? (timedOut ? 124 : 1),
                };
                tryFinalizeStream();
              },
              (err) => {
                settle({
                  exitCode: 1,
                  spawnError:
                    err instanceof Error ? err : new Error(String(err)),
                });
              },
            );

            const stdinWithEnded = handle.stdin as
              | (NodeJS.WritableStream & { readonly writableEnded?: boolean })
              | null
              | undefined;
            if (stdinWithEnded != null && stdinWithEnded.writableEnded !== true) {
              stdinWithEnded.on("error", () => undefined);
              stdinWithEnded.end(stdinPayload, "utf8");
            }
          },
          (err) => {
            settle({
              exitCode: 1,
              spawnError: err instanceof Error ? err : new Error(String(err)),
            });
          },
        );
        return;
      }

      const isWindows = process.platform === "win32";
      const scrubbedEnv = buildFallbackScrubbedEnv(input.env, mappedEnv);

      const child = spawn(invocation.command, [...invocation.spawnArgs], {
        cwd: processCwd,
        env: scrubbedEnv,
        shell: invocation.shell,
        detached: !isWindows,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });

      activeKill = () => {
        killProcessTree(child.pid);
      };
      spec.activeKillersBySession?.set(input.sessionId, activeKill);
      if (child.pid !== undefined) {
        spec.activePidsBySession.set(input.sessionId, child.pid);
      }

      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        lineBuffer += chunk;
        let newlineIdx = lineBuffer.indexOf("\n");
        while (newlineIdx !== -1) {
          const line = lineBuffer.slice(0, newlineIdx);
          lineBuffer = lineBuffer.slice(newlineIdx + 1);
          handleParsedLine(line);
          newlineIdx = lineBuffer.indexOf("\n");
        }
      });

      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        stderr += chunk;
      });

      startTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
      });

      child.on("error", (err) => {
        settle({ exitCode: 1, spawnError: err });
      });

      child.on("close", (code) => {
        if (lineBuffer.trim().length > 0) {
          handleParsedLine(lineBuffer);
          lineBuffer = "";
        }
        settle({ exitCode: code ?? (timedOut ? 124 : 1) });
      });

      if (child.stdin !== null) {
        child.stdin.on("error", () => undefined);
        child.stdin.end(stdinPayload, "utf8");
      }
    });

    await eventQueue;

    const outputText =
      textChunks.length > 0 ? textChunks.join("") : (resultFallbackText ?? "");

    let success = true;
    let errorMessage: string | undefined;

    if (processExit.spawnError !== undefined) {
      success = false;
      errorMessage = `Failed to spawn harness binary "${spec.binaryPath}": ${processExit.spawnError.message}`;
    } else if (timedOut) {
      success = false;
      errorMessage = `Harness turn timed out after ${input.timeoutMs}ms`;
    } else if (hookError !== undefined) {
      success = false;
      errorMessage = hookError;
    } else if (resultIsError) {
      success = false;
      errorMessage =
        resultError ?? (stderr.trim() || "Harness reported an error result.");
    } else if (processExit.exitCode !== 0) {
      success = false;
      const detail = stderr.trim();
      errorMessage = `Harness process exited with code ${processExit.exitCode}${detail.length > 0 ? `: ${detail}` : ""}`;
    }

    let transition = undefined;
    let gateOpen = undefined;
    let spawns: readonly ChildSpawnDirective[] | undefined = undefined;
    if (success) {
      try {
        const directives = parseDirectivePayloads(outputText, rawEvents);
        transition = directives.transition;
        gateOpen = directives.gateOpen;
        spawns = directives.spawns;
      } catch (err) {
        success = false;
        errorMessage = err instanceof Error ? err.message : String(err);
      }
    }

    const stopVerdict = await input.hooks.evaluate({
      event: "Stop",
      cwd: input.lease.workDir,
      sessionId: currentSessionId,
      workItemId: input.workItemId,
    });
    if (isHookBlocking(stopVerdict)) {
      success = false;
      if (errorMessage === undefined) {
        errorMessage = formatHookBlockError("Stop", stopVerdict);
      }
    }

    const endVerdict = await input.hooks.evaluate({
      event: "SessionEnd",
      cwd: input.lease.workDir,
      sessionId: currentSessionId,
      workItemId: input.workItemId,
    });
    if (isHookBlocking(endVerdict)) {
      success = false;
      if (errorMessage === undefined) {
        errorMessage = formatHookBlockError("SessionEnd", endVerdict);
      }
    }

    return {
      sessionId: currentSessionId,
      success,
      outputText,
      ...(transition !== undefined ? { transition } : {}),
      ...(gateOpen !== undefined ? { gateOpen } : {}),
      ...(spawns !== undefined && spawns.length > 0 ? { spawns } : {}),
      ...(usage !== undefined ? { usage } : {}),
      durationMs: Date.now() - startedAt,
      ...(errorMessage !== undefined ? { error: errorMessage } : {}),
      rawEvents,
    };
  } finally {
    mcpConfigHandle?.cleanup();
  }
}

export function terminateActiveSession(
  activePidsBySession: Map<string, number>,
  sessionId: string,
  activeKillersBySession?: Map<string, () => void>,
): void {
  const killer = activeKillersBySession?.get(sessionId);
  if (killer !== undefined) {
    try {
      killer();
    } catch {
      return;
    }
    activeKillersBySession?.delete(sessionId);
  }
  const pid = activePidsBySession.get(sessionId);
  if (pid !== undefined) {
    killProcessTree(pid);
    activePidsBySession.delete(sessionId);
  }
}
