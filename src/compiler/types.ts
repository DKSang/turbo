import type {
  Diagnostic,
  McpServerConfig,
  RepoForgeKind,
  RepoRef,
} from "../contracts/index.js";

export interface RawHookSource {
  readonly format: string;
  readonly path: string;
  readonly repository?: RepoRef;
  readonly strict?: boolean;
  readonly onAsk?: "deny" | "fail_run";
  readonly allowDeferred?: boolean;
}

export interface RawHarnessConfig {
  readonly type?: string | null;
  readonly model?: string | null;
  readonly reasoningLevel?: string | null;
  readonly auth?:
    | {
        readonly source: "secret";
        readonly secretName: string;
      }
    | {
        readonly source: "environment";
      }
    | null;
  readonly "x-turbo-baseUrl"?: string | null;
  readonly "x-turbo-command"?: string | null;
  readonly "x-turbo-args"?: readonly string[] | null;
}

export interface RawNetworkPolicy {
  readonly allowedHosts?: readonly string[];
  readonly deniedHosts?: readonly string[];
}

export type RawPromptParamValue = string | { readonly text: string };

export interface RawWorkerDefaults {
  readonly model?: string | null;
  readonly harness?: RawHarnessConfig;
  readonly runner?: string | null;
  readonly secrets?: readonly string[];
  readonly mcpServers?: Readonly<Record<string, Record<string, unknown>>>;
  readonly hooks?: readonly RawHookSource[];
}

export interface RawScorerDefaults {
  readonly model?: string;
  readonly runner?: string | null;
  readonly secrets?: readonly string[];
  readonly mcpServers?: Readonly<Record<string, Record<string, unknown>>>;
}

export interface RawGate {
  readonly when?: string;
  readonly prompt: string;
  readonly outputs: string;
}

export interface RawGateOverride {
  readonly when?: string;
  readonly prompt?: string;
  readonly outputs?: string;
}

export type RawEdgeSpec =
  | string
  | readonly {
      readonly stage: string;
      readonly when: string;
    }[];

export interface RawBlueprintStage {
  readonly displayName?: string | null;
  readonly description?: string | null;
  readonly worker?: string;
  readonly extends?: RawSharedRef;
  readonly params?: Readonly<Record<string, Readonly<Record<string, RawPromptParamValue>>>>;
  readonly staffing?: Readonly<Record<string, string>>;
  readonly workers?: Readonly<Record<string, string>>;
  readonly gateOverrides?: Readonly<
    Record<string, Readonly<Record<string, RawGateOverride | null>>>
  >;
  readonly inputs?: string;
  readonly outputs?: string;
  readonly "x-turbo-model"?: unknown;
  readonly "x-turbo-reasoningLevel"?: unknown;
  readonly "x-turbo-mergeGate"?: unknown;
  readonly prompt?: string | { readonly file: string };
  readonly gates?: Readonly<Record<string, RawGate>>;
  readonly to: RawEdgeSpec;
  readonly start?: { readonly to: RawEdgeSpec };
  readonly stages?: Readonly<Record<string, RawBlueprintStage>>;
}

export interface RawBlueprint {
  readonly extends?: RawSharedRef;
  readonly params?: Readonly<Record<string, Readonly<Record<string, RawPromptParamValue>>>>;
  readonly staffing?: Readonly<Record<string, string>>;
  readonly workers?: Readonly<Record<string, string>>;
  readonly gateOverrides?: Readonly<
    Record<string, Readonly<Record<string, RawGateOverride | null>>>
  >;
  readonly worker?: string;
  readonly start?: { readonly to: RawEdgeSpec };
  readonly stages?: Readonly<Record<string, RawBlueprintStage>>;
}

export interface RawSourceObject {
  readonly owner: string;
  readonly repo: string;
  readonly codeForge?: string | null;
  readonly ref?: string | null;
}

export type RawImportSource = string | RawSourceObject;

export interface RawCrossSourceRef {
  readonly source: RawImportSource;
  readonly path?: string;
  readonly name: string;
}

export type RawSharedRef = string | RawCrossSourceRef;

export interface RawSettingsDoc {
  readonly extends?: RawSharedRef | readonly RawSharedRef[];
  readonly description?: string | null;
  readonly secrets?: readonly string[];
  readonly mcpServers?: Readonly<Record<string, Record<string, unknown>>>;
  readonly hooks?: readonly RawHookSource[];
  readonly networkPolicy?: RawNetworkPolicy | null;
  readonly cloudProviders?: Record<string, unknown>;
  readonly integrations?: readonly Record<string, unknown>[];
  readonly "x-turbo-mergeGate"?: unknown;
  readonly workerDefaults?: RawWorkerDefaults;
  readonly agentDefaults?: RawWorkerDefaults;
  readonly scorerDefaults?: RawScorerDefaults;
}

export interface RawRepositoryEntry {
  readonly owner: string;
  readonly name: string;
  readonly codeForge?: RepoForgeKind;
  readonly deferred?: boolean;
  readonly "x-turbo-project"?: unknown;
  readonly "x-turbo-defaultBranch"?: unknown;
  readonly [key: string]: unknown;
}

export interface RawFactoryDoc {
  readonly schemaVersion: "0.2.0";
  readonly name: string;
  readonly description?: string | null;
  readonly codeForges?: readonly RepoForgeKind[];
  readonly repositories: readonly RawRepositoryEntry[];
  readonly secrets?: readonly string[];
  readonly mcpServers?: Readonly<Record<string, Record<string, unknown>>>;
  readonly hooks?: readonly RawHookSource[];
  readonly networkPolicy?: RawNetworkPolicy | null;
  readonly cloudProviders?: Record<string, unknown>;
  readonly integrations?: readonly Record<string, unknown>[];
  readonly extends?: string | readonly string[];
  readonly workerDefaults?: RawWorkerDefaults;
  readonly agentDefaults?: RawWorkerDefaults;
  readonly scorerDefaults?: RawScorerDefaults;
  readonly blueprint?: RawBlueprint;
  readonly [key: string]: unknown;
}

export interface RawWorkerFrontmatter {
  readonly extends?: RawSharedRef;
  readonly params?: Readonly<Record<string, RawPromptParamValue>>;
  readonly description?: string | null;
  readonly workerRole?: string | null;
  readonly spawnableBy?: readonly string[];
  readonly model?: string | null;
  readonly harness?: RawHarnessConfig;
  readonly runner?: string | null;
  readonly secrets?: readonly string[];
  readonly mcpServers?: Readonly<Record<string, Record<string, unknown>>>;
  readonly requiredRepos?: readonly RepoRef[];
  readonly hooks?: readonly RawHookSource[];
  readonly networkPolicy?: RawNetworkPolicy | null;
  readonly version?: string;
  readonly agentType?: string;
}

export interface RawRunnerDoc {
  readonly extends?: RawSharedRef;
  readonly description?: string | null;
  readonly setupCommands?: readonly (string | null)[];
  readonly instanceShape?: {
    readonly vcpus: number;
    readonly memoryGb: number;
  };
  readonly capabilities?: {
    readonly computerUse?: boolean;
  };
  readonly platform?: {
    readonly os?: "linux" | "macos" | "windows";
    readonly arch?: "x86_64" | "aarch64";
    readonly linux?: {
      readonly dockerImage: string;
      readonly registryCredentialSecretName?: string;
    };
    readonly mac?: {
      readonly version?: string;
    };
  };
  readonly [key: string]: unknown;
}

export interface RawAutomationTrigger {
  readonly provider: string;
  readonly event: string;
  readonly filter?: Readonly<Record<string, unknown>>;
  readonly schedule?: {
    readonly name?: string | null;
    readonly cron: string;
  };
}

export interface RawAutomationFrontmatter {
  readonly extends?: RawSharedRef;
  readonly displayName?: string | null;
  readonly enabled?: boolean;
  readonly worker?: string;
  readonly stage?: string;
  readonly model?: string | null;
  readonly harness?: RawHarnessConfig;
  readonly runner?: string | null;
  readonly secrets?: readonly string[];
  readonly mcpServers?: Readonly<Record<string, Record<string, unknown>>>;
  readonly requiredRepos?: readonly RepoRef[];
  readonly triggers?: readonly RawAutomationTrigger[];
}

export interface RawWebhookDoc {
  readonly authMode?: "token" | "url-token" | "signature";
  readonly signatureScheme?: string;
  readonly secretName: string;
  readonly deliveryIdHeader?: string;
  readonly enabled?: boolean;
}

export interface RawScorerLabel {
  readonly value: string;
  readonly score: number;
  readonly description?: string | null;
}

export interface RawScorerFrontmatter {
  readonly extends?: RawSharedRef;
  readonly name: string;
  readonly description?: string | null;
  readonly workers?: readonly string[];
  readonly stages?: readonly string[];
  readonly scopeMode?: "task";
  readonly output?: "classification";
  readonly labels?: readonly RawScorerLabel[];
  readonly passingScore?: number;
  readonly samplingRate?: number;
  readonly model?: string;
  readonly runner?: string | null;
  readonly secrets?: readonly string[];
  readonly mcpServers?: Readonly<Record<string, Record<string, unknown>>>;
}

export interface RawBenchmarkConfiguration {
  readonly name: string;
  readonly workers?: readonly {
    readonly worker: string;
    readonly model?: string;
    readonly harness?: {
      readonly type: string;
      readonly model: string;
      readonly reasoningLevel?: string | null;
      readonly auth?: RawHarnessConfig["auth"];
      readonly "x-turbo-baseUrl"?: string | null;
      readonly "x-turbo-command"?: string | null;
      readonly "x-turbo-args"?: readonly string[] | null;
    };
  }[];
}

export interface RawBenchmarkSuiteDoc {
  readonly name: string;
  readonly description?: string | null;
  readonly worker?: string;
  readonly stage?: string;
  readonly scopeMode?: "task";
  readonly correctnessScorer?: {
    readonly runner?: string;
    readonly model?: string;
  };
  readonly configurations?: readonly RawBenchmarkConfiguration[];
  readonly tasks?: readonly string[];
}

export type RawStartingRepoRef =
  | string
  | {
      readonly codeForge: string;
      readonly owner: string;
      readonly repo: string;
      readonly ref: string;
    };

export interface RawBenchmarkTaskDoc {
  readonly title: string;
  readonly prompt: string;
  readonly successCriteria: string;
  readonly tags?: readonly string[];
  readonly startingRepoRefs?: readonly RawStartingRepoRef[];
}

export interface RawImportSelector {
  readonly include: readonly string[];
  readonly exclude?: readonly string[];
}

export interface RawImportDoc {
  readonly source: RawImportSource;
  readonly path?: string;
  readonly bundles?: readonly string[];
  readonly blueprints?: RawImportSelector;
  readonly workers?: RawImportSelector;
  readonly settings?: RawImportSelector;
  readonly runners?: RawImportSelector;
  readonly automations?: RawImportSelector;
  readonly scorers?: RawImportSelector;
  readonly routers?: RawImportSelector;
  readonly skills?: RawImportSelector;
}

export interface RawBundleDef {
  readonly blueprints?: readonly string[];
  readonly workers?: readonly string[];
  readonly settings?: readonly string[];
  readonly runners?: readonly string[];
  readonly automations?: readonly string[];
  readonly scorers?: readonly string[];
  readonly routers?: readonly string[];
  readonly skills?: readonly string[];
}

export interface RawComponentExportsDoc {
  readonly schemaVersion: "0.2.0";
  readonly displayName?: string | null;
  readonly bundles?: Readonly<Record<string, RawBundleDef>>;
}

export interface SkillEntry {
  readonly name: string;
  readonly filePath: string;
  readonly relativePath: string;
}

export interface ParsedWorkerResource {
  readonly canonicalName: string;
  readonly isOverride: boolean;
  readonly filePath: string;
  readonly frontmatter: RawWorkerFrontmatter;
  readonly body: string;
  readonly skills: readonly SkillEntry[];
  readonly isWarpHosted?: boolean;
  readonly version?: string;
}

export interface ParsedRunnerResource {
  readonly canonicalName: string;
  readonly isOverride: boolean;
  readonly filePath: string;
  readonly data: RawRunnerDoc;
}

export interface ParsedAutomationResource {
  readonly canonicalName: string;
  readonly isOverride: boolean;
  readonly filePath: string;
  readonly frontmatter: RawAutomationFrontmatter;
  readonly body: string;
}

export interface ParsedScorerResource {
  readonly canonicalSlug: string;
  readonly isOverride: boolean;
  readonly filePath: string;
  readonly frontmatter: RawScorerFrontmatter;
  readonly body: string;
}

export interface ParsedWebhookResource {
  readonly name: string;
  readonly filePath: string;
  readonly data: RawWebhookDoc;
}

export interface ParsedBenchmarkSuiteResource {
  readonly slug: string;
  readonly filePath: string;
  readonly data: RawBenchmarkSuiteDoc;
  readonly tasks: readonly {
    readonly slug: string;
    readonly filePath: string;
    readonly data: RawBenchmarkTaskDoc;
  }[];
  readonly taskFilesOnDisk: readonly string[];
}

export interface ParsedBlueprintResource {
  readonly name: string;
  readonly baseDir: string;
  readonly filePath: string;
  readonly version?: string;
  readonly blueprint: RawBlueprint;
}

export interface ParsedSettingsResource {
  readonly name: string;
  readonly filePath: string;
  readonly data: RawSettingsDoc;
}

export interface SharedSourceContext {
  readonly sourceId: string;
  readonly rootDir: string;
  readonly alias?: string;
  readonly isWarpCore: boolean;
  readonly exportsDoc?: RawComponentExportsDoc;
  readonly selected: {
    readonly blueprints: ReadonlySet<string>;
    readonly workers: ReadonlySet<string>;
    readonly settings: ReadonlySet<string>;
    readonly runners: ReadonlySet<string>;
    readonly automations: ReadonlySet<string>;
    readonly scorers: ReadonlySet<string>;
    readonly routers: ReadonlySet<string>;
    readonly skills: readonly SkillEntry[];
  };
}

export interface CompilerContext {
  readonly factoryRoot: string;
  readonly diagnostics: Diagnostic[];
}

export function normalizeMcpServers(
  raw: Readonly<Record<string, Record<string, unknown>>>,
): Readonly<Record<string, McpServerConfig>> {
  const result: Record<string, McpServerConfig> = {};
  for (const [key, entry] of Object.entries(raw)) {
    const command = entry["command"];
    if (typeof command === "string") {
      const args = Array.isArray(entry["args"])
        ? entry["args"].filter((a): a is string => typeof a === "string")
        : undefined;
      const rawEnv = entry["env"];
      const env =
        rawEnv !== null && typeof rawEnv === "object" && !Array.isArray(rawEnv)
          ? toStringMap(rawEnv as Record<string, unknown>)
          : undefined;
      result[key] = {
        transport: "stdio",
        command,
        ...(args !== undefined ? { args } : {}),
        ...(env !== undefined ? { env } : {}),
      };
      continue;
    }
    const url = entry["url"];
    if (typeof url === "string") {
      const rawHeaders = entry["headers"];
      const headers =
        rawHeaders !== null &&
        typeof rawHeaders === "object" &&
        !Array.isArray(rawHeaders)
          ? toStringMap(rawHeaders as Record<string, unknown>)
          : undefined;
      result[key] = {
        transport: "http",
        url,
        ...(headers !== undefined ? { headers } : {}),
      };
    }
  }
  return result;
}

function toStringMap(
  record: Record<string, unknown>,
): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(record)) {
    if (typeof v === "string") {
      out[k] = v;
    }
  }
  return out;
}
