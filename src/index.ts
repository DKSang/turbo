export * from "./contracts/index.js";

export {
  FactoryCompiler,
  createCompilerService,
  expandPromptTemplate,
  parseFrontmatterMarkdown,
  parseStagePromptContent,
  parseYamlMapping,
  satisfiesSemver,
} from "./compiler/index.js";

export {
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_POST_TOOL_TIMEOUT_MS,
  DEFAULT_PRE_TOOL_TIMEOUT_MS,
  DefaultHookEngine,
  DefaultPreparedHookSession,
  createHookEngine,
  evaluateScopedMcpAllowlist,
  evaluateScopedMcpGuard,
  extractMcpServerName,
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
  type HookEngineOptions,
  type HookShimOptionsBase,
  type LoadedHookCommand,
} from "./hooks/index.js";

export {
  DefaultRunnerManager,
  DockerRunner,
  LocalWorktreeRunner,
  buildScopedSecretEnv,
  createRunnerManager,
  type DockerCommandSpawner,
  type DockerRunnerOptions,
  type LocalWorktreeRunnerOptions,
  type RunnerManagerOptions,
  type SpawnCommandRequest,
} from "./runners/index.js";

export {
  AgyAdapter,
  ClaudeCodeAdapter,
  CodexAdapter,
  CustomHarnessAdapter,
  DefaultHarnessRegistry,
  createHarnessRegistry,
  type AgyAdapterOptions,
  type ClaudeCodeAdapterOptions,
  type CodexAdapterOptions,
  type CustomHarnessAdapterOptions,
  type HarnessRegistryOptions,
} from "./harnesses/index.js";

export { FileRunStore, createRunStore } from "./store/index.js";

export {
  FactoryMcpServer,
  createFactoryMcpServer,
  type FactoryMcpServerDeps,
  type JsonRpcErrorObject,
  type JsonRpcId,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type McpToolCallResult,
  type McpToolDefinition,
  type McpToolTextContent,
} from "./mcp/index.js";

export {
  DefaultBlueprintEngine,
  createBlueprintEngine,
  type BlueprintEngineDeps,
} from "./engine/index.js";

export {
  DefaultAutomationRouter,
  DefaultCronScheduler,
  DefaultWebhookIngress,
  createAutomationRouter,
  createCronScheduler,
  createWebhookIngress,
  matchesCronUtc,
  type AutomationRouterOptions,
  type CronSchedulerOptions,
  type WebhookIngressOptions,
  type WebhookSecretResolver,
} from "./triggers/index.js";

export {
  DefaultFactoryApiServer,
  buildBlueprintGraph,
  createFactoryApiServer,
  renderBlueprintDot,
  renderBlueprintMermaid,
  type FactoryApiServerOptions,
} from "./api/index.js";

export {
  AzureDevOpsForgeAdapter,
  DefaultForgeRegistry,
  DefaultMergeGateEvaluator,
  ForgeError,
  GitHubForgeAdapter,
  createForgeRegistry,
  createMergeGateEvaluator,
  matchesSensitiveGlob,
  type AzureDevOpsAuthMode,
  type AzureDevOpsForgeAdapterOptions,
  type CreateForgeRegistryOptions,
  type DiffSummary,
  type FetchLike,
  type GitCommandResult,
  type GitCommandRunner,
  type GitHubForgeAdapterOptions,
  type MergeGateEvaluatorOptions,
  type ShellCommandRunner,
} from "./forges/index.js";

export {
  AzureDevOpsIssueTrackerAdapter,
  DefaultIssueTrackerRegistry,
  DefaultNotificationDispatcher,
  GitHubIssueTrackerAdapter,
  IntegrationError,
  JiraIssueTrackerAdapter,
  LinearIssueTrackerAdapter,
  createIssueTrackerRegistry,
  createNotificationDispatcher,
  type AzureDevOpsIssueTrackerAdapterOptions,
  type CreateIssueTrackerRegistryOptions,
  type GitHubIssueTrackerAdapterOptions,
  type IntegrationFetchLike,
  type JiraIssueTrackerAdapterOptions,
  type LinearIssueTrackerAdapterOptions,
  type NotificationDispatcherOptions,
} from "./integrations/index.js";

export {
  DefaultBenchmarkCurator,
  DefaultBenchmarkRunner,
  DefaultScorerEngine,
  DefaultSelfImprovementLoop,
  applyBenchmarkConfiguration,
  computeDeterministicSampleBucket,
  createBenchmarkCurator,
  createBenchmarkRunner,
  createScorerEngine,
  createSelfImprovementLoop,
  formatBenchmarkReportMarkdown,
  isFullCommitSha,
  isScorerEligible,
  parseScorerVerdict,
  shouldSampleScorer,
  type DefaultBenchmarkCuratorOptions,
  type DefaultBenchmarkRunnerOptions,
  type DefaultScorerEngineOptions,
  type DefaultSelfImprovementLoopOptions,
  type ImprovementWorkerExecutor,
  type ImprovementWorkerInput,
  type ImprovementWorkerOutput,
  type ParsedScorerVerdict,
  type ScorerJudgeExecutor,
  type ScorerJudgeInput,
  type ScorerJudgeOutput,
} from "./eval/index.js";

export {
  runCli,
  type CliDeps,
  type CliResult,
} from "./cli/index.js";

export {
  closeSentryTelemetry,
  createNoopTelemetryReporter,
  createSentryTelemetryReporter,
  flushSentryTelemetry,
  initSentryTelemetry,
  initSentryTelemetryFromEnv,
  resolveSentryConfigFromEnv,
  type SentryConfig,
  type SentryInitOptions,
} from "./observability/index.js";
