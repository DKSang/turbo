import type {
  CompiledHookSource,
  HookEventType,
  HookOnAskPolicy,
  HookVerdict,
  McpServerConfig,
  RepoAttachment,
} from "../contracts/index.js";

export interface HookEngineOptions {
  readonly preToolTimeoutMs?: number;
  readonly postToolTimeoutMs?: number;
  readonly defaultTimeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly maxConcurrency?: number;
}

export interface ResolvedHookEngineConfig {
  readonly preToolTimeoutMs: number;
  readonly postToolTimeoutMs: number;
  readonly defaultTimeoutMs: number;
  readonly maxOutputBytes: number;
  readonly maxConcurrency: number;
}

export interface LoadedHookCommand {
  readonly event: HookEventType;
  readonly command: string;
  readonly cwd: string;
  readonly envDir: string;
  readonly sourcePath: string;
  readonly canonicalSourcePath: string;
  readonly strict: boolean;
  readonly onAsk: HookOnAskPolicy;
  readonly matcher?: string;
  readonly timeoutMs?: number;
}

export interface LoadedHookSourceRecord {
  readonly source: CompiledHookSource;
  readonly canonicalPath: string;
  readonly hookDir: string;
  readonly baseDir: string;
  readonly commands: readonly LoadedHookCommand[];
}

export interface PendingDeferredHookSource {
  readonly source: CompiledHookSource;
  readonly repo: RepoAttachment;
}

export interface SerializedShimCommand {
  readonly command: string;
  readonly cwd: string;
  readonly envDir: string;
  readonly sourcePath: string;
  readonly strict: boolean;
  readonly onAsk: HookOnAskPolicy;
  readonly matcher?: string;
  readonly timeoutMs?: number;
}

export interface SerializedShimConfig {
  readonly mode: "claude" | "agy";
  readonly sessionId: string;
  readonly workItemId: string;
  readonly workspaceDir: string;
  readonly mcpServerNames: readonly string[];
  readonly computerUseAllowed?: boolean;
  readonly commandsByEvent: Readonly<Partial<Record<HookEventType, readonly SerializedShimCommand[]>>>;
  readonly preToolTimeoutMs: number;
  readonly postToolTimeoutMs: number;
  readonly defaultTimeoutMs: number;
  readonly maxOutputBytes: number;
  readonly maxConcurrency: number;
}

export interface HookShimSourceInput {
  readonly workspaceDir: string;
  readonly sessionId?: string;
  readonly workItemId?: string;
  readonly mcpServers?: Readonly<Record<string, McpServerConfig>>;
  readonly commands?: readonly LoadedHookCommand[];
  readonly preToolTimeoutMs?: number;
  readonly postToolTimeoutMs?: number;
  readonly defaultTimeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly maxConcurrency?: number;
}

export interface HookCommandExecutionOutcome {
  readonly verdict: HookVerdict;
  readonly failed: boolean;
}
