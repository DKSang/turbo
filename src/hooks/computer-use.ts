import type { HookEvent, HookVerdict } from "../contracts/index.js";

const COMPUTER_USE_TOOL_NAMES = new Set([
  "computer",
  "computer_use",
  "computer-use",
  "xdotool",
  "screencapture",
]);

const MCP_DOUBLE_UNDERSCORE_COMPUTER_RE = /^mcp__[^_]+(?:_[^_]+)*__computer/i;
const MCP_COLON_SLASH_COMPUTER_RE = /^mcp[:/].*[/ :]computer/i;
const COMPUTER_USE_SHELL_RE = /\b(xdotool|screencapture)\b/i;

/**
 * Returns true if the given tool name represents a GUI or computer-use tool.
 */
export function isComputerUseToolName(toolName: string | undefined): boolean {
  if (typeof toolName !== "string") {
    return false;
  }
  const trimmed = toolName.trim();
  if (trimmed.length === 0) {
    return false;
  }
  const lower = trimmed.toLowerCase();
  if (COMPUTER_USE_TOOL_NAMES.has(lower)) {
    return true;
  }
  return (
    MCP_DOUBLE_UNDERSCORE_COMPUTER_RE.test(trimmed) ||
    MCP_COLON_SLASH_COMPUTER_RE.test(trimmed)
  );
}

/**
 * Returns true if the given shell command invokes a restricted GUI/capture utility.
 */
export function isComputerUseShellCommand(command: string | undefined): boolean {
  if (typeof command !== "string" || command.trim().length === 0) {
    return false;
  }
  return COMPUTER_USE_SHELL_RE.test(command);
}

/**
 * Denies GUI/computer-use tool calls fail-closed when the worker's runner disables computerUse.
 */
export function evaluateComputerUseGuard(
  event: HookEvent,
  computerUseAllowed: boolean,
  runnerName: string | undefined,
  startedAtMs: number,
): HookVerdict | undefined {
  if (computerUseAllowed) {
    return undefined;
  }
  if (event.event !== "PreToolUse" && event.event !== "BeforeShellExecution") {
    return undefined;
  }

  const toolInputCommand =
    event.toolInput !== undefined && typeof event.toolInput.command === "string"
      ? event.toolInput.command
      : undefined;
  const effectiveCommand = event.command ?? toolInputCommand;

  if (
    !isComputerUseToolName(event.toolName) &&
    !isComputerUseShellCommand(effectiveCommand)
  ) {
    return undefined;
  }

  const target = event.toolName ?? effectiveCommand ?? "computer_use";
  const runnerLabel = runnerName ?? "assigned runner";
  return {
    decision: "deny",
    reason: `Tool "${target}" denied: runner "${runnerLabel}" has capabilities.computerUse disabled`,
    strict: true,
    durationMs: Math.max(0, Date.now() - startedAtMs),
  };
}
