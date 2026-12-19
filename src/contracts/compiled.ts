import type { Diagnostic } from "./diagnostics.js";

export type RepoForgeKind =
  | "github"
  | "azure-devops"
  | "gitlab"
  | "bitbucket"
  | "local";

export interface RepoRef {
  readonly owner: string;
  readonly name: string;
  readonly codeForge?: RepoForgeKind;
}

export interface RepoAttachment {
  readonly codeForge: RepoForgeKind;
  readonly owner: string;
  readonly name: string;
  readonly project?: string;
  readonly defaultBranch?: string;
  readonly localPath?: string;
  readonly deferred: boolean;
}

export interface StdioMcpServerConfig {
  readonly transport: "stdio";
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

export interface HttpMcpServerConfig {
  readonly transport: "http";
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export type McpServerConfig = StdioMcpServerConfig | HttpMcpServerConfig;

export interface NetworkPolicy {
  readonly denyAllEgress: boolean;
  readonly allowedHosts: readonly string[];
  readonly deniedHosts: readonly string[];
}

export type HookFormat = "cursor" | (string & {});

export type HookOnAskPolicy = "deny" | "fail_run";

export type HookOrigin = "worker" | "factory";

export interface CompiledHookSource {
  readonly format: HookFormat;
  readonly path: string;
  readonly repository?: RepoRef;
  readonly strict: boolean;
  readonly onAsk: HookOnAskPolicy;
  readonly allowDeferred: boolean;
  readonly origin: HookOrigin;
}

export type HarnessAuthConfig =
  | {
      readonly source: "secret";
      readonly secretName: string;
    }
  | {
      readonly source: "environment";
    };

export interface CompiledHarnessConfig {
  readonly type: string;
  readonly model: string;
  readonly reasoningLevel?: string;
  readonly auth?: HarnessAuthConfig;
  readonly baseUrl?: string;
  readonly command?: string;
  readonly args?: readonly string[];
}

export interface CompiledGcpProvider {
  readonly projectNumber: string;
  readonly serviceAccountEmail?: string;
  readonly workloadIdentityFederationPoolId: string;
  readonly workloadIdentityFederationProviderId: string;
}

export interface CompiledAwsProvider {
  readonly roleArn: string;
}

export interface CompiledCloudProviders {
  readonly gcp?: CompiledGcpProvider;
  readonly aws?: CompiledAwsProvider;
}

export interface CompiledIntegration {
  readonly name: string;
  readonly type: "slack" | "microsoft-teams" | "linear" | "jira" | (string & {});
  readonly config?: Readonly<Record<string, unknown>>;
}

export interface CompiledOutputField {
  readonly name: string;
  readonly description: string;
  readonly allowedValues?: readonly string[];
  readonly required: boolean;
}

export interface StageRoleOverride {
  readonly model?: string;
  readonly reasoningLevel?: string;
}

export interface MergeGatePolicy {
  readonly enabled: boolean;
  readonly sensitiveGlobs: readonly string[];
  readonly maxChangedLines?: number;
  readonly requirePassingChecks: boolean;
  readonly requireBaseBranchHealthy: boolean;
  readonly autoRebase: boolean;
  readonly verifyCommand?: string;
  readonly mergeMethod?: "merge" | "squash" | "rebase";
}

export type WorkerRole =
  | "foreman"
  | "triage"
  | "spec"
  | "implement"
  | "review"
  | "verify"
  | "custom";

export interface CompiledEdge {
  readonly stage: string;
  readonly when?: string;
  readonly unconditional: boolean;
}

export interface CompiledGate {
  readonly name: string;
  readonly when?: string;
  readonly prompt: string;
  readonly outputs: string;
}

export interface CompiledLeafStage {
  readonly kind: "leaf";
  readonly name: string;
  readonly displayName?: string;
  readonly description?: string;
  readonly worker: string;
  readonly inputs?: string;
  readonly outputs?: string;
  readonly outputFields?: readonly CompiledOutputField[];
  readonly roleOverride?: StageRoleOverride;
  readonly mergeGate?: MergeGatePolicy;
  readonly prompt: string;
  readonly promptFile?: string;
  readonly gates: readonly CompiledGate[];
  readonly to: readonly CompiledEdge[];
}

export interface CompiledScopeStage {
  readonly kind: "scope";
  readonly name: string;
  readonly displayName?: string;
  readonly description?: string;
  readonly worker: string;
  readonly inputs?: string;
  readonly outputs?: string;
  readonly outputFields?: readonly CompiledOutputField[];
  readonly roleOverride?: StageRoleOverride;
  readonly mergeGate?: MergeGatePolicy;
  readonly scope: CompiledBlueprintScope;
  readonly gates: readonly CompiledGate[];
  readonly to: readonly CompiledEdge[];
}

export type CompiledStage = CompiledLeafStage | CompiledScopeStage;

export interface CompiledBlueprintScope {
  readonly worker: string;
  readonly start: readonly CompiledEdge[];
  readonly stages: Readonly<Record<string, CompiledStage>>;
  readonly stageOrder: readonly string[];
}

export interface CompiledWorker {
  readonly name: string;
  readonly description?: string;
  readonly workerRole: WorkerRole;
  readonly spawnableBy: readonly string[];
  readonly model?: string;
  readonly harness?: CompiledHarnessConfig;
  readonly runner?: string;
  readonly secrets: readonly string[];
  readonly mcpServers: Readonly<Record<string, McpServerConfig>>;
  readonly requiredRepos: readonly RepoRef[];
  readonly hooks: readonly CompiledHookSource[];
  readonly networkPolicy?: NetworkPolicy;
  readonly prompt: string;
  readonly skillPaths: readonly string[];
  readonly extendsRef?: string;
}

export type RunnerKind = "local-worktree" | "docker";

export type RunnerOs = "linux" | "macos" | "windows";

export type RunnerArch = "x86_64" | "aarch64";

export interface RunnerInstanceShape {
  readonly vcpus: number;
  readonly memoryGb: number;
}

export interface RunnerCapabilities {
  readonly computerUse: boolean;
}

export interface CompiledRunner {
  readonly name: string;
  readonly description?: string;
  readonly kind: RunnerKind;
  readonly os: RunnerOs;
  readonly arch?: RunnerArch;
  readonly dockerImage?: string;
  readonly registryCredentialSecretName?: string;
  readonly macVersion?: string;
  readonly instanceShape?: RunnerInstanceShape;
  readonly capabilities: RunnerCapabilities;
  readonly setupCommands: readonly string[];
  readonly extendsRef?: string;
}

export type AutomationTriggerProvider =
  | "github"
  | "azure-devops"
  | "gitlab"
  | "linear"
  | "jira"
  | "slack"
  | "microsoft-teams"
  | "asana"
  | "schedule"
  | "webhook"
  | "factory";

export interface CompiledSchedule {
  readonly name?: string;
  readonly cron: string;
}

export interface CompiledTrigger {
  readonly provider: AutomationTriggerProvider;
  readonly event: string;
  readonly filter: Readonly<Record<string, unknown>>;
  readonly schedule?: CompiledSchedule;
}

export type AutomationTarget =
  | {
      readonly kind: "worker";
      readonly worker: string;
    }
  | {
      readonly kind: "stage";
      readonly stage: string;
    };

export interface CompiledAutomation {
  readonly name: string;
  readonly displayName?: string;
  readonly enabled: boolean;
  readonly target: AutomationTarget;
  readonly triggers: readonly CompiledTrigger[];
  readonly prompt: string;
  readonly model?: string;
  readonly harness?: CompiledHarnessConfig;
  readonly runner?: string;
  readonly secrets?: readonly string[];
  readonly mcpServers?: Readonly<Record<string, McpServerConfig>>;
  readonly requiredRepos?: readonly RepoRef[];
  readonly extendsRef?: string;
}

export type WebhookAuthMode = "token" | "url-token" | "signature";

export type WebhookSignatureScheme =
  | "github"
  | "azure-devops"
  | "gitlab"
  | "slack"
  | "linear"
  | "jira"
  | "asana"
  | "standard-webhooks"
  | "stripe"
  | "sentry"
  | "pagerduty"
  | "vercel";

export interface CompiledWebhook {
  readonly name: string;
  readonly authMode: WebhookAuthMode;
  readonly signatureScheme?: WebhookSignatureScheme;
  readonly secretName: string;
  readonly deliveryIdHeader?: string;
  readonly enabled: boolean;
}

export type ScorerTarget =
  | {
      readonly kind: "workers";
      readonly workers: readonly string[];
    }
  | {
      readonly kind: "stages";
      readonly stages: readonly string[];
    }
  | {
      readonly kind: "task";
    };

export interface ScorerLabel {
  readonly value: string;
  readonly score: number;
  readonly description?: string;
}

export interface CompiledScorer {
  readonly slug: string;
  readonly name: string;
  readonly description?: string;
  readonly target: ScorerTarget;
  readonly output: "classification";
  readonly labels: readonly ScorerLabel[];
  readonly passingScore: number;
  readonly samplingRate: number;
  readonly model?: string;
  readonly runner?: string;
  readonly secrets: readonly string[];
  readonly mcpServers: Readonly<Record<string, McpServerConfig>>;
  readonly rubric: string;
  readonly extendsRef?: string;
}

export type BenchmarkTarget =
  | {
      readonly kind: "worker";
      readonly worker: string;
    }
  | {
      readonly kind: "stage";
      readonly stage: string;
    }
  | {
      readonly kind: "task";
    };

export interface BenchmarkWorkerOverride {
  readonly worker: string;
  readonly model?: string;
  readonly harness?: CompiledHarnessConfig;
}

export interface BenchmarkConfiguration {
  readonly name: string;
  readonly workers: readonly BenchmarkWorkerOverride[];
}

export interface StartingRepoRef {
  readonly codeForge: string;
  readonly owner: string;
  readonly repo: string;
  readonly commitSha: string;
}

export interface CompiledBenchmarkTask {
  readonly slug: string;
  readonly title: string;
  readonly prompt: string;
  readonly successCriteria: string;
  readonly tags: readonly string[];
  readonly startingRepoRefs: readonly StartingRepoRef[];
}

export interface CompiledBenchmarkSuite {
  readonly slug: string;
  readonly name: string;
  readonly description?: string;
  readonly target: BenchmarkTarget;
  readonly correctnessScorer?: {
    readonly runner?: string;
    readonly model?: string;
  };
  readonly configurations: readonly BenchmarkConfiguration[];
  readonly tasks: readonly CompiledBenchmarkTask[];
}

export interface CompiledFactory {
  readonly rootDir: string;
  readonly schemaVersion: "0.2.0";
  readonly name: string;
  readonly description?: string;
  readonly codeForges: readonly RepoForgeKind[];
  readonly repositories: readonly RepoAttachment[];
  readonly secrets: readonly string[];
  readonly mcpServers: Readonly<Record<string, McpServerConfig>>;
  readonly hooks: readonly CompiledHookSource[];
  readonly networkPolicy?: NetworkPolicy;
  readonly cloudProviders?: CompiledCloudProviders;
  readonly integrations?: readonly CompiledIntegration[];
  readonly mergeGate?: MergeGatePolicy;
  readonly foremanWorker: string;
  readonly blueprint?: CompiledBlueprintScope;
  readonly workers: Readonly<Record<string, CompiledWorker>>;
  readonly runners: Readonly<Record<string, CompiledRunner>>;
  readonly automations: Readonly<Record<string, CompiledAutomation>>;
  readonly webhooks: Readonly<Record<string, CompiledWebhook>>;
  readonly scorers: Readonly<Record<string, CompiledScorer>>;
  readonly benchmarks: Readonly<Record<string, CompiledBenchmarkSuite>>;
  readonly sharedSkillPaths: readonly string[];
  readonly diagnostics: readonly Diagnostic[];
  readonly extensions?: Readonly<Record<string, unknown>>;
}
