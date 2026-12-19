import { spawn } from "node:child_process";
import type {
  HarnessTurnInput,
  HarnessTurnResult,
  HookEventType,
  HookVerdict,
  TokenUsage,
} from "../contracts/index.js";
import { assembleSystemPrompt, parseDirectivePayloads } from "./prompt.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
    "cacheReadTokens",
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
  readonly binaryPath: string;
  readonly buildArgs: (
    input: HarnessTurnInput,
    assembledSystemPrompt: string,
  ) => readonly string[];
  readonly buildStdinPayload: (
    input: HarnessTurnInput,
    assembledSystemPrompt: string,
  ) => string;
  readonly activePidsBySession: Map<string, number>;
}

export async function runNdjsonHarnessTurn(
  input: HarnessTurnInput,
  spec: NdjsonDriverSpec,
): Promise<HarnessTurnResult> {
  const startedAt = Date.now();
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
  const cliArgs = spec.buildArgs(input, assembledSystemPrompt);
  const stdinPayload = spec.buildStdinPayload(input, assembledSystemPrompt);
  const invocation = resolveSpawnInvocation(spec.binaryPath, cliArgs);
  const processCwd = input.lease.repos[0]?.checkoutPath ?? input.lease.workDir;
  const mergedEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...input.env,
  };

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

  const isWindows = process.platform === "win32";

  const processExit = await new Promise<{
    readonly exitCode: number;
    readonly spawnError?: Error;
  }>((resolveExit) => {
    let settled = false;
    let lineBuffer = "";
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    let killFollowupHandle: ReturnType<typeof setTimeout> | undefined;

    const child = spawn(invocation.command, [...invocation.spawnArgs], {
      cwd: processCwd,
      env: mergedEnv,
      shell: invocation.shell,
      detached: !isWindows,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    if (child.pid !== undefined) {
      spec.activePidsBySession.set(input.sessionId, child.pid);
    }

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
        return;
      }

      if (!isRecord(parsed)) {
        return;
      }

      rawEvents.push(parsed);

      const streamSessionId = parsed.session_id ?? parsed.sessionId;
      if (typeof streamSessionId === "string" && streamSessionId.trim().length > 0) {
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
          if (typeof parsed.error === "string") {
            resultError = parsed.error;
          } else if (typeof parsed.result === "string") {
            resultError = parsed.result;
          }
        }
        const extractedUsage = extractTokenUsage(parsed);
        if (extractedUsage !== undefined) {
          usage = extractedUsage;
        }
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
              killProcessTree(child.pid);
              return;
            }
          }
        });
      }
    };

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

    if (input.timeoutMs !== undefined && input.timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        killProcessTree(child.pid);
        killFollowupHandle = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          settle({ exitCode: 124 });
        }, 1500);
      }, input.timeoutMs);
    }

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
    errorMessage = resultError ?? (stderr.trim() || "Harness reported an error result.");
  } else if (processExit.exitCode !== 0) {
    success = false;
    const detail = stderr.trim();
    errorMessage = `Harness process exited with code ${processExit.exitCode}${detail.length > 0 ? `: ${detail}` : ""}`;
  }

  let transition = undefined;
  let gateOpen = undefined;
  if (success) {
    try {
      const directives = parseDirectivePayloads(outputText, rawEvents);
      transition = directives.transition;
      gateOpen = directives.gateOpen;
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
    ...(usage !== undefined ? { usage } : {}),
    durationMs: Date.now() - startedAt,
    ...(errorMessage !== undefined ? { error: errorMessage } : {}),
    rawEvents,
  };
}

export function terminateActiveSession(
  activePidsBySession: Map<string, number>,
  sessionId: string,
): void {
  const pid = activePidsBySession.get(sessionId);
  if (pid !== undefined) {
    killProcessTree(pid);
    activePidsBySession.delete(sessionId);
  }
}
