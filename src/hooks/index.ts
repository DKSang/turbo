export {
  DefaultHookEngine,
  DefaultPreparedHookSession,
  createHookEngine,
} from "./engine.js";
export {
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_POST_TOOL_TIMEOUT_MS,
  DEFAULT_PRE_TOOL_TIMEOUT_MS,
} from "./executor.js";
export {
  evaluateComputerUseGuard,
  isComputerUseShellCommand,
  isComputerUseToolName,
} from "./computer-use.js";
export {
  evaluateScopedMcpAllowlist,
  evaluateScopedMcpGuard,
  extractMcpServerName,
} from "./mcp-guard.js";
export {
  stageAgyWorkspaceHooks,
  writeClaudeHookSettings,
  type AgyHookEntry,
  type AgyHookMatcherGroup,
  type AgyHookProfile,
  type AgyWorkspaceHooksHandle,
  type AgyWorkspaceHooksOptions,
  type ClaudeCodeSettings,
  type ClaudeHookEntry,
  type ClaudeHookMatcherGroup,
  type ClaudeHookSettingsHandle,
  type ClaudeHookSettingsOptions,
  type HookShimOptionsBase,
} from "./shims.js";
export type { HookEngineOptions, LoadedHookCommand } from "./types.js";
