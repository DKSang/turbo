import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { stdin as processStdin, stdout as processStdout } from "node:process";
import { promisify } from "node:util";
import {
  buildBlueprintGraph,
  createFactoryApiServer,
  renderBlueprintDot,
  renderBlueprintMermaid,
} from "../api/index.js";
import { createCompilerService } from "../compiler/index.js";
import type {
  AutomationRouter,
  AutomationTriggerProvider,
  BenchmarkCurator,
  BenchmarkRunner,
  BlueprintEngine,
  CompiledBlueprintScope,
  CompiledFactory,
  CompilerService,
  CronScheduler,
  Diagnostic,
  ForgeRegistry,
  ForgeRepoCoordinate,
  ForgeType,
  HarnessRegistry,
  HookEngine,
  InboundEvent,
  IssueTrackerRegistry,
  MergeGateEvaluator,
  MergeGatePolicy,
  MergeMethod,
  NotificationDispatcher,
  RunnerManager,
  RunStore,
  ScoreRecord,
  ScorerEngine,
  SelfImprovementLoop,
  TelemetryReporter,
  WebhookIngress,
} from "../contracts/index.js";
import { createBlueprintEngine } from "../engine/index.js";
import {
  createBenchmarkCurator,
  createBenchmarkRunner,
  createScorerEngine,
  createSelfImprovementLoop,
  formatBenchmarkReportMarkdown,
  isFullCommitSha,
  type ImprovementWorkerExecutor,
  type ScorerJudgeExecutor,
} from "../eval/index.js";
import {
  createForgeRegistry,
  createMergeGateEvaluator,
} from "../forges/index.js";
import { createHarnessRegistry } from "../harnesses/index.js";
import { createHookEngine } from "../hooks/index.js";
import {
  createIssueTrackerRegistry,
  createNotificationDispatcher,
} from "../integrations/index.js";
import { createFactoryMcpServer } from "../mcp/index.js";
import { createNoopTelemetryReporter } from "../observability/index.js";
import { createRunnerManager } from "../runners/index.js";
import { createRunStore } from "../store/index.js";
import {
  createAutomationRouter,
  createCronScheduler,
  createWebhookIngress,
} from "../triggers/index.js";
import {
  ejectCoreComponents,
  listFactoryComponents,
  validateComponentDirectory,
} from "./components.js";
import {
  initFactoryFromTemplate,
  type StarterForgeName,
  type StarterPresetName,
  type StarterTemplateName,
} from "./init.js";
import { buildSwarmHelpText, runSwarmCli } from "./swarm.js";

const execFileAsync = promisify(execFile);

/**
 * Result returned by `runCli`.
 */
export interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Injectable dependencies for running the `turbo` / `factory` CLI programmatically or in tests.
 */
export interface CliDeps {
  readonly binaryName?: string;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly repoPaths?: Readonly<Record<string, string>>;
  readonly compiler?: CompilerService;
  readonly hooks?: HookEngine;
  readonly runners?: RunnerManager;
  readonly harnesses?: HarnessRegistry;
  readonly store?: RunStore;
  readonly engine?: BlueprintEngine;
  readonly automationRouter?: AutomationRouter;
  readonly cronScheduler?: CronScheduler;
  readonly webhookIngress?: WebhookIngress;
  readonly forges?: ForgeRegistry;
  readonly trackers?: IssueTrackerRegistry;
  readonly notifications?: NotificationDispatcher;
  readonly mergeGateEvaluator?: MergeGateEvaluator;
  readonly scorerEngine?: ScorerEngine;
  readonly scorerJudge?: ScorerJudgeExecutor;
  readonly benchmarkRunner?: BenchmarkRunner;
  readonly benchmarkCurator?: BenchmarkCurator;
  readonly selfImprovementLoop?: SelfImprovementLoop;
  readonly improvementExecutor?: ImprovementWorkerExecutor;
  readonly telemetry?: TelemetryReporter;
  readonly signal?: AbortSignal;
  readonly mcpInput?: NodeJS.ReadableStream;
  readonly mcpOutput?: NodeJS.WritableStream;
  readonly writeStdout?: (text: string) => void;
  readonly writeStderr?: (text: string) => void;
}

const VALID_TRIGGER_PROVIDERS = new Set<AutomationTriggerProvider>([
  "github",
  "azure-devops",
  "linear",
  "jira",
  "microsoft-teams",
  "asana",
  "schedule",
  "webhook",
  "factory",
]);

interface ParsedArgs {
  readonly command?: string;
  readonly positionals: readonly string[];
  readonly flags: ReadonlyMap<string, readonly string[]>;
  readonly booleans: ReadonlySet<string>;
}

const BOOLEAN_FLAGS = new Set([
  "json",
  "help",
  "h",
  "push",
  "metrics",
  "gates",
  "open-pr",
  "evaluate-gate",
  "allow-unauthenticated",
]);

function resolveBinaryName(deps: CliDeps): "turbo" | "factory" {
  const candidate = deps.binaryName ?? process.argv[1] ?? "turbo";
  const base = basename(candidate)
    .toLowerCase()
    .replace(/\.(mjs|cjs|js|cmd|bat|ps1|exe)$/i, "");
  return base === "factory" ? "factory" : "turbo";
}

function parseCliArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string[]>();
  const booleans = new Set<string>();
  let command: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === undefined) {
      continue;
    }
    if (token === "-h" || token === "--help") {
      booleans.add("help");
      continue;
    }
    if (token.startsWith("--")) {
      const eqIndex = token.indexOf("=");
      if (eqIndex >= 0) {
        const key = token.slice(2, eqIndex);
        const value = token.slice(eqIndex + 1);
        if (BOOLEAN_FLAGS.has(key)) {
          if (value === "true" || value === "1" || value === "") {
            booleans.add(key);
          }
        } else {
          const existing = flags.get(key) ?? [];
          existing.push(value);
          flags.set(key, existing);
        }
        continue;
      }

      const key = token.slice(2);
      if (BOOLEAN_FLAGS.has(key)) {
        booleans.add(key);
        continue;
      }

      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`Missing value for option "--${key}".`);
      }
      const existing = flags.get(key) ?? [];
      existing.push(next);
      flags.set(key, existing);
      i += 1;
      continue;
    }

    if (command === undefined) {
      command = token;
    } else {
      positionals.push(token);
    }
  }

  return {
    ...(command !== undefined ? { command } : {}),
    positionals,
    flags,
    booleans,
  };
}

function getFlag(parsed: ParsedArgs, name: string): string | undefined {
  const values = parsed.flags.get(name);
  if (values === undefined || values.length === 0) {
    return undefined;
  }
  return values[values.length - 1];
}

function getFlagList(
  parsed: ParsedArgs,
  name: string,
): readonly string[] | undefined {
  const values = parsed.flags.get(name);
  if (values === undefined || values.length === 0) {
    return undefined;
  }
  return values;
}

function requireFlag(parsed: ParsedArgs, name: string): string {
  const value = getFlag(parsed, name);
  if (value === undefined || value.trim().length === 0) {
    throw new Error(`Missing required option "--${name}".`);
  }
  return value;
}

function assertAllowedFlags(
  parsed: ParsedArgs,
  allowedFlags: readonly string[],
  allowedBooleans: readonly string[],
): void {
  const flagSet = new Set(["factory", "state-dir", "repo-path", ...allowedFlags]);
  const boolSet = new Set(["json", "help", ...allowedBooleans]);
  for (const key of parsed.flags.keys()) {
    if (!flagSet.has(key)) {
      throw new Error(
        `Unknown option "--${key}" for command "${parsed.command ?? ""}".`,
      );
    }
  }
  for (const key of parsed.booleans) {
    if (!boolSet.has(key)) {
      throw new Error(
        `Unknown flag "--${key}" for command "${parsed.command ?? ""}".`,
      );
    }
  }
}

function parseRepoPathOverrides(
  parsed: ParsedArgs,
  cwd: string,
  baseRepoPaths?: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> | undefined {
  const entries = getFlagList(parsed, "repo-path");
  if (entries === undefined || entries.length === 0) {
    return baseRepoPaths;
  }
  const merged: Record<string, string> = { ...(baseRepoPaths ?? {}) };
  for (const entry of entries) {
    const eqIdx = entry.indexOf("=");
    if (eqIdx <= 0 || eqIdx === entry.length - 1) {
      throw new Error(
        `Invalid "--repo-path" value "${entry}". Expected "<owner/name>=<dir>".`,
      );
    }
    const key = entry.slice(0, eqIdx).trim();
    const rawDir = entry.slice(eqIdx + 1).trim();
    if (key.length === 0 || rawDir.length === 0) {
      throw new Error(
        `Invalid "--repo-path" value "${entry}". Expected "<owner/name>=<dir>".`,
      );
    }
    merged[key] = resolve(cwd, rawDir);
  }
  return merged;
}

function countScopeStages(scope: CompiledBlueprintScope | undefined): number {
  if (scope === undefined) {
    return 0;
  }
  let count = 0;
  for (const stage of Object.values(scope.stages)) {
    count += 1;
    if (stage.kind === "scope") {
      count += countScopeStages(stage.scope);
    }
  }
  return count;
}

function countHooks(factory: CompiledFactory): number {
  let total = factory.hooks.length;
  for (const worker of Object.values(factory.workers)) {
    total += worker.hooks.length;
  }
  return total;
}

function formatDiagnostic(diag: Diagnostic): string {
  const loc = diag.filePath
    ? `${diag.filePath}${diag.line !== undefined ? `:${String(diag.line)}` : ""}`
    : "<factory>";
  return `[${diag.severity.toUpperCase()}] ${diag.code} (${loc}): ${diag.message}`;
}

function buildUsageText(binName: "turbo" | "factory"): string {
  return [
    `Usage: ${binName} <command> [options]`,
    "",
    "Global options:",
    "  --factory <dir>               Factory root directory (default: .)",
    "  --state-dir <dir>             Runtime state directory (default: <factory>/.factory-state)",
    "  --repo-path <owner/name=dir>  Bind local checkout path for a repository (repeatable)",
    "  --json                        Emit machine-readable JSON output",
    "  -h, --help                    Show help",
    "",
    "Commands:",
    "  init [dir]            Scaffold a starter Factory from a bundled template",
    "  validate [dir]        Validate Factory configuration and report resource counts",
    "  visualize             Render Blueprint graph as mermaid, dot, or json",
    "  run                   Start a Blueprint work item",
    "  resume                Resume a paused human/merge gate",
    "  followup              Send a live follow-up steering prompt to a work item",
    "  ask                   Ask the foreman a read-only question on a work item",
    "  cancel                Cancel a work item",
    "  trigger               Dispatch an inbound automation event",
    "  pr                    Push branch (with --push) and open/update a forge PR",
    "  pr-merge              Merge an existing forge PR (with optional --evaluate-gate)",
    "  serve                 Start HTTP webhook/API server (default port 8080) and cron scheduler",
    "  mcp                   Start stdio MCP JSON-RPC 2.0 server",
    "  inspect               Inspect work items, open gates, or metrics",
    "  score                 Evaluate scorers against a work item",
    "  bench                 Run or curate a 40-char SHA benchmark suite",
    "  component             List, validate, or eject Factory components",
    "  self-improve          Collect failed scores and propose Factory improvements",
    "  swarm <subcommand>    Bridge Blueprints and .scratch batches to Antigravity /swarm",
  ].join("\n");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bindLocalRepoPaths(
  factory: CompiledFactory,
  factoryDir: string,
  repoPaths?: Readonly<Record<string, string>>,
): CompiledFactory {
  const nonDeferredCount = factory.repositories.filter((r) => !r.deferred).length;
  const factoryHasGit = existsSync(join(factoryDir, ".git"));
  let mutated = false;
  const repositories = factory.repositories.map((repo) => {
    const forgeKey = `${repo.codeForge}:${repo.owner}/${repo.name}`;
    const fullKey = `${repo.owner}/${repo.name}`;
    const projectForgeKey =
      repo.project !== undefined
        ? `${repo.codeForge}:${repo.owner}/${repo.project}/${repo.name}`
        : undefined;
    const projectKey =
      repo.project !== undefined
        ? `${repo.owner}/${repo.project}/${repo.name}`
        : undefined;
    const override =
      (projectForgeKey !== undefined ? repoPaths?.[projectForgeKey] : undefined) ??
      (projectKey !== undefined ? repoPaths?.[projectKey] : undefined) ??
      repoPaths?.[forgeKey] ??
      repoPaths?.[fullKey] ??
      repoPaths?.[repo.name];
    if (override !== undefined) {
      if (repo.localPath !== override) {
        mutated = true;
        return { ...repo, localPath: override };
      }
      return repo;
    }
    if (repo.localPath !== undefined) {
      return repo;
    }
    if (!repo.deferred && nonDeferredCount === 1 && factoryHasGit) {
      mutated = true;
      return { ...repo, localPath: factoryDir };
    }
    return repo;
  });
  return mutated ? { ...factory, repositories } : factory;
}

function createRuntimeContext(
  factoryDir: string,
  stateDir: string,
  deps: CliDeps,
) {
  const env = deps.env ?? process.env;
  const compiler = deps.compiler ?? createCompilerService();
  const hooks = deps.hooks ?? createHookEngine();
  const runners =
    deps.runners ??
    createRunnerManager({
      stateRoots: [stateDir],
    });
  const harnesses = deps.harnesses ?? createHarnessRegistry();
  const store = deps.store ?? createRunStore(stateDir);
  const forges =
    deps.forges ??
    createForgeRegistry({
      github: {
        tokenProvider: () => env["GITHUB_TOKEN"],
      },
      azureDevOps: {
        tokenProvider: () =>
          env["AZURE_DEVOPS_EXT_PAT"] ?? env["SYSTEM_ACCESSTOKEN"],
      },
    });
  const jiraBaseUrl = env["JIRA_BASE_URL"];
  const jiraEmail = env["JIRA_EMAIL"];
  const adoBaseUrl = env["AZURE_DEVOPS_BASE_URL"];
  const trackers =
    deps.trackers ??
    createIssueTrackerRegistry({
      linear: {
        tokenProvider: () => env["LINEAR_API_KEY"],
      },
      jira: {
        ...(jiraBaseUrl !== undefined ? { apiBaseUrl: jiraBaseUrl } : {}),
        ...(jiraEmail !== undefined ? { email: jiraEmail } : {}),
        tokenProvider: () => env["JIRA_API_TOKEN"],
      },
      github: {
        tokenProvider: () => env["GITHUB_TOKEN"],
      },
      azureDevOps: {
        ...(adoBaseUrl !== undefined ? { apiBaseUrl: adoBaseUrl } : {}),
        tokenProvider: () =>
          env["AZURE_DEVOPS_EXT_PAT"] ?? env["SYSTEM_ACCESSTOKEN"],
      },
    });
  const teamsWebhookUrl = env["TEAMS_WEBHOOK_URL"];
  const notifications =
    deps.notifications ??
    createNotificationDispatcher({
      ...(teamsWebhookUrl !== undefined && teamsWebhookUrl.trim().length > 0
        ? { teamsWebhookUrl: teamsWebhookUrl.trim() }
        : {}),
      forgeRegistry: forges,
    });
  const mergeGateEvaluator =
    deps.mergeGateEvaluator ??
    createMergeGateEvaluator({
      forgeRegistry: forges,
    });
  const engine =
    deps.engine ??
    createBlueprintEngine({
      store,
      runners,
      harnesses,
      hooks,
      notifications,
      resolveSecrets: (names) => {
        const resolved: Record<string, string> = {};
        for (const name of names) {
          const val = env[name];
          if (typeof val === "string" && val.length > 0) {
            resolved[name] = val;
          }
        }
        return resolved;
      },
    });
  const automationRouter =
    deps.automationRouter ??
    createAutomationRouter({
      engine,
      store,
    });
  const cronScheduler =
    deps.cronScheduler ??
    createCronScheduler({
      router: automationRouter,
      stateFilePath: join(stateDir, "cron", "slots.json"),
    });
  const webhookIngress =
    deps.webhookIngress ??
    createWebhookIngress({
      resolveSecret: (secretName) => {
        const val = env[secretName];
        return typeof val === "string" && val.length > 0 ? val : undefined;
      },
      stateFilePath: join(stateDir, "webhooks", "deliveries.json"),
    });
  const scorerEngine =
    deps.scorerEngine ??
    createScorerEngine({
      store,
      harnesses,
      runners,
      hooks,
      ...(deps.scorerJudge !== undefined ? { judge: deps.scorerJudge } : {}),
    });
  const benchmarkRunner =
    deps.benchmarkRunner ??
    createBenchmarkRunner({
      engine,
      store,
      scorerEngine,
    });
  const selfImprovementLoop =
    deps.selfImprovementLoop ??
    createSelfImprovementLoop({
      store,
      runners,
      forges,
      harnesses,
      hooks,
      ...(deps.improvementExecutor !== undefined
        ? { workerExecutor: deps.improvementExecutor }
        : {}),
    });

  return {
    factoryDir,
    stateDir,
    env,
    compiler,
    hooks,
    runners,
    harnesses,
    store,
    engine,
    automationRouter,
    cronScheduler,
    webhookIngress,
    forges,
    trackers,
    notifications,
    mergeGateEvaluator,
    scorerEngine,
    benchmarkRunner,
    selfImprovementLoop,
  };
}

async function resolveGitHeadSha(dir: string): Promise<string | undefined> {
  if (!existsSync(join(dir, ".git"))) {
    return undefined;
  }
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], {
      cwd: dir,
    });
    const sha = stdout.trim();
    return isFullCommitSha(sha) ? sha : undefined;
  } catch {
    return undefined;
  }
}

async function waitForShutdownSignal(externalSignal?: AbortSignal): Promise<void> {
  if (externalSignal?.aborted) {
    return;
  }
  await new Promise<void>((resolveWait) => {
    let settled = false;
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      externalSignal?.removeEventListener("abort", onAbort);
      resolveWait();
    };
    const onSignal = () => {
      finish();
    };
    const onAbort = () => {
      finish();
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    externalSignal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Executes the Open Factory `turbo` / `factory` CLI and returns structured exit code and output.
 */
export async function runCli(
  argv: readonly string[],
  deps: CliDeps = {},
): Promise<CliResult> {
  let stdoutBuffer = "";
  let stderrBuffer = "";

  const emitStdout = (text: string): void => {
    const chunk = text.endsWith("\n") ? text : `${text}\n`;
    stdoutBuffer += chunk;
    deps.writeStdout?.(chunk);
  };

  const emitStderr = (text: string): void => {
    const chunk = text.endsWith("\n") ? text : `${text}\n`;
    stderrBuffer += chunk;
    deps.writeStderr?.(chunk);
  };

  const binName = resolveBinaryName(deps);

  let parsed: ParsedArgs;
  try {
    parsed = parseCliArgs(argv);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    emitStderr(message);
    return { exitCode: 1, stdout: stdoutBuffer, stderr: stderrBuffer };
  }

  const jsonMode = parsed.booleans.has("json");

  if (parsed.booleans.has("help") || parsed.command === undefined) {
    if (parsed.command === "swarm") {
      emitStdout(buildSwarmHelpText(binName, parsed.positionals[0]));
      return { exitCode: 0, stdout: stdoutBuffer, stderr: stderrBuffer };
    }
    emitStdout(buildUsageText(binName));
    return {
      exitCode: parsed.command === undefined && !parsed.booleans.has("help") ? 1 : 0,
      stdout: stdoutBuffer,
      stderr: stderrBuffer,
    };
  }

  const cwd = resolve(deps.cwd ?? process.cwd());
  const rawFactoryFlag = getFlag(parsed, "factory");
  const positionalFactory =
    parsed.command === "validate" && parsed.positionals[0] !== undefined
      ? parsed.positionals[0]
      : parsed.command === "swarm" &&
          parsed.positionals[0] === "prepare" &&
          parsed.positionals[1] !== undefined
        ? parsed.positionals[1]
        : undefined;
  const factoryDir = resolve(cwd, rawFactoryFlag ?? positionalFactory ?? ".");
  const rawStateDir = getFlag(parsed, "state-dir");
  const stateDir =
    rawStateDir !== undefined
      ? resolve(cwd, rawStateDir)
      : resolve(factoryDir, ".factory-state");

  let repoPaths: Readonly<Record<string, string>> | undefined;
  try {
    repoPaths = parseRepoPathOverrides(parsed, cwd, deps.repoPaths);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (jsonMode) {
      emitStdout(JSON.stringify({ error: message }, null, 2));
    } else {
      emitStderr(message);
    }
    return { exitCode: 1, stdout: stdoutBuffer, stderr: stderrBuffer };
  }

  const ctx = createRuntimeContext(factoryDir, stateDir, deps);
  const telemetry = deps.telemetry ?? createNoopTelemetryReporter();

  const compileFactory = async (): Promise<CompiledFactory> => {
    const compiled = await ctx.compiler.compile(factoryDir);
    return bindLocalRepoPaths(compiled, factoryDir, repoPaths);
  };

  const fail = (message: string, details?: unknown): CliResult => {
    if (jsonMode) {
      emitStdout(
        JSON.stringify(
          details !== undefined ? { error: message, details } : { error: message },
          null,
          2,
        ),
      );
    } else {
      emitStderr(message);
    }
    return { exitCode: 1, stdout: stdoutBuffer, stderr: stderrBuffer };
  };

  const executeCommand = async (): Promise<CliResult> => {
    switch (parsed.command) {
      case "init": {
        assertAllowedFlags(
          parsed,
          ["name", "template", "preset", "forge"],
          [],
        );
        if (parsed.positionals.length > 1) {
          return fail(
            `Unexpected positional arguments for init: ${parsed.positionals.slice(1).join(" ")}`,
          );
        }
        const targetDir = resolve(cwd, parsed.positionals[0] ?? ".");
        const name = getFlag(parsed, "name");
        const templateRaw = getFlag(parsed, "template") ?? "engineering";
        const presetRaw = getFlag(parsed, "preset") ?? "high-quality";
        const forgeRaw = getFlag(parsed, "forge") ?? "github";

        if (
          templateRaw !== "engineering" &&
          templateRaw !== "growth" &&
          templateRaw !== "markdown-app"
        ) {
          return fail(
            `Unsupported template "${templateRaw}". Expected "engineering", "growth", or "markdown-app".`,
          );
        }
        if (presetRaw !== "high-quality" && presetRaw !== "cost-efficient") {
          return fail(
            `Unsupported preset "${presetRaw}". Expected "high-quality" or "cost-efficient".`,
          );
        }
        if (forgeRaw !== "github" && forgeRaw !== "azure-devops") {
          return fail(
            `Unsupported forge "${forgeRaw}". Expected "github" or "azure-devops".`,
          );
        }

        const result = await initFactoryFromTemplate({
          targetDir,
          ...(name !== undefined ? { name } : {}),
          template: templateRaw as StarterTemplateName,
          preset: presetRaw as StarterPresetName,
          forge: forgeRaw as StarterForgeName,
        });

        if (jsonMode) {
          emitStdout(JSON.stringify(result, null, 2));
        } else {
          emitStdout(
            [
              `Initialized "${result.factoryName}" in ${result.factoryDir}`,
              `Template=${result.template} Preset=${result.preset} Forge=${result.forge} Files=${String(result.filesCreated.length)}`,
            ].join("\n"),
          );
        }
        return { exitCode: 0, stdout: stdoutBuffer, stderr: stderrBuffer };
      }

      case "validate": {
        assertAllowedFlags(parsed, [], []);
        if (parsed.positionals.length > 1) {
          return fail(
            `Unexpected positional arguments for validate: ${parsed.positionals.slice(1).join(" ")}`,
          );
        }
        const validation = await ctx.compiler.validate(factoryDir);
        const factory = validation.value;
        const counts = factory
          ? {
              stages: countScopeStages(factory.blueprint),
              workers: Object.keys(factory.workers).length,
              runners: Object.keys(factory.runners).length,
              hooks: countHooks(factory),
              automations: Object.keys(factory.automations).length,
              webhooks: Object.keys(factory.webhooks).length,
              scorers: Object.keys(factory.scorers).length,
              benchmarks: Object.keys(factory.benchmarks).length,
            }
          : {
              stages: 0,
              workers: 0,
              runners: 0,
              hooks: 0,
              automations: 0,
              webhooks: 0,
              scorers: 0,
              benchmarks: 0,
            };

        const payload = {
          valid: validation.valid,
          ...(factory !== undefined ? { factoryName: factory.name } : {}),
          factoryDir,
          counts,
          diagnostics: validation.diagnostics,
        };

        if (jsonMode) {
          emitStdout(JSON.stringify(payload, null, 2));
        } else {
          const lines = [
            `Factory "${factory?.name ?? factoryDir}": ${validation.valid ? "VALID" : "INVALID"}`,
            `Counts: stages=${String(counts.stages)} workers=${String(counts.workers)} runners=${String(counts.runners)} hooks=${String(counts.hooks)} automations=${String(counts.automations)} webhooks=${String(counts.webhooks)} scorers=${String(counts.scorers)} benchmarks=${String(counts.benchmarks)}`,
          ];
          for (const diag of validation.diagnostics) {
            lines.push(formatDiagnostic(diag));
          }
          emitStdout(lines.join("\n"));
        }

        return {
          exitCode: validation.valid ? 0 : 1,
          stdout: stdoutBuffer,
          stderr: stderrBuffer,
        };
      }

      case "visualize": {
        assertAllowedFlags(parsed, ["format", "output"], []);
        const formatRaw = getFlag(parsed, "format") ?? "mermaid";
        if (
          formatRaw !== "mermaid" &&
          formatRaw !== "dot" &&
          formatRaw !== "json"
        ) {
          return fail(
            `Unsupported visualization format "${formatRaw}". Expected "mermaid", "dot", or "json".`,
          );
        }
        const outputFlag = getFlag(parsed, "output");
        const factory = await compileFactory();
        const graph = buildBlueprintGraph(factory);
        const rendered =
          formatRaw === "mermaid"
            ? renderBlueprintMermaid(graph)
            : formatRaw === "dot"
              ? renderBlueprintDot(graph)
              : JSON.stringify(graph, null, 2);

        if (outputFlag !== undefined) {
          const outputPath = resolve(cwd, outputFlag);
          await mkdir(dirname(outputPath), { recursive: true });
          await writeFile(outputPath, `${rendered}\n`, "utf8");
          if (jsonMode) {
            emitStdout(
              JSON.stringify(
                {
                  format: formatRaw,
                  outputPath,
                  scopes: graph.scopes.length,
                  nodes: graph.nodes.length,
                  edges: graph.edges.length,
                },
                null,
                2,
              ),
            );
          } else {
            emitStdout(
              `Wrote ${formatRaw} Blueprint visualization to ${outputPath}`,
            );
          }
          return { exitCode: 0, stdout: stdoutBuffer, stderr: stderrBuffer };
        }

        if (formatRaw === "json") {
          emitStdout(rendered);
        } else if (jsonMode) {
          emitStdout(
            JSON.stringify({ format: formatRaw, content: rendered, graph }, null, 2),
          );
        } else {
          emitStdout(rendered);
        }
        return { exitCode: 0, stdout: stdoutBuffer, stderr: stderrBuffer };
      }

      case "run": {
        assertAllowedFlags(
          parsed,
          ["prompt", "title", "stage", "worker", "automation"],
          [],
        );
        const prompt = requireFlag(parsed, "prompt");
        const title = getFlag(parsed, "title");
        const entryStage = getFlag(parsed, "stage");
        const entryWorker = getFlag(parsed, "worker");
        const automationName = getFlag(parsed, "automation");

        const factory = await compileFactory();
        const workItem = await ctx.engine.startWorkItem({
          factory,
          prompt,
          ...(title !== undefined ? { title } : {}),
          ...(entryStage !== undefined ? { entryStage } : {}),
          ...(entryWorker !== undefined ? { entryWorker } : {}),
          ...(automationName !== undefined ? { automationName } : {}),
        });

        const scores: readonly ScoreRecord[] =
          workItem.status === "completed"
            ? await ctx.scorerEngine.evaluateEligible({ factory, workItem })
            : [];

        if (jsonMode) {
          emitStdout(JSON.stringify({ workItem, scores }, null, 2));
        } else {
          emitStdout(
            [
              `Work item ${workItem.id}: ${workItem.status}`,
              ...(workItem.currentStage !== undefined
                ? [`Stage: ${workItem.currentStage}`]
                : []),
              ...(workItem.openGateId !== undefined
                ? [`Open gate: ${workItem.openGateId}`]
                : []),
              ...(scores.length > 0
                ? [`Scores evaluated: ${String(scores.length)}`]
                : []),
              ...(workItem.error !== undefined ? [`Error: ${workItem.error}`] : []),
            ].join("\n"),
          );
        }

        return {
          exitCode: workItem.status === "failed" ? 1 : 0,
          stdout: stdoutBuffer,
          stderr: stderrBuffer,
        };
      }

      case "resume": {
        assertAllowedFlags(parsed, ["work-item", "gate", "answer", "by"], []);
        const workItemId = requireFlag(parsed, "work-item");
        const gateId = requireFlag(parsed, "gate");
        const answer = requireFlag(parsed, "answer");
        const answeredBy = getFlag(parsed, "by");

        const factory = await compileFactory();
        const workItem = await ctx.engine.resumeGate({
          factory,
          workItemId,
          gateId,
          answer,
          ...(answeredBy !== undefined ? { answeredBy } : {}),
        });

        const scores: readonly ScoreRecord[] =
          workItem.status === "completed"
            ? await ctx.scorerEngine.evaluateEligible({ factory, workItem })
            : [];

        if (jsonMode) {
          emitStdout(JSON.stringify({ workItem, scores }, null, 2));
        } else {
          emitStdout(
            [
              `Work item ${workItem.id}: ${workItem.status}`,
              ...(workItem.openGateId !== undefined
                ? [`Open gate: ${workItem.openGateId}`]
                : []),
              ...(scores.length > 0
                ? [`Scores evaluated: ${String(scores.length)}`]
                : []),
            ].join("\n"),
          );
        }

        return {
          exitCode: workItem.status === "failed" ? 1 : 0,
          stdout: stdoutBuffer,
          stderr: stderrBuffer,
        };
      }

      case "cancel": {
        assertAllowedFlags(parsed, ["work-item", "reason"], []);
        const workItemId = requireFlag(parsed, "work-item");
        const reason = getFlag(parsed, "reason");
        const workItem = await ctx.engine.cancelWorkItem(workItemId, reason);

        if (jsonMode) {
          emitStdout(JSON.stringify({ workItem }, null, 2));
        } else {
          emitStdout(`Work item ${workItem.id}: ${workItem.status}`);
        }

        return { exitCode: 0, stdout: stdoutBuffer, stderr: stderrBuffer };
      }

      case "followup": {
        assertAllowedFlags(parsed, ["work-item", "prompt", "author"], []);
        const workItemId = requireFlag(parsed, "work-item");
        const prompt = requireFlag(parsed, "prompt");
        const author = getFlag(parsed, "author");

        const factory = await compileFactory();
        const workItem = await ctx.engine.sendFollowup({
          factory,
          workItemId,
          prompt,
          ...(author !== undefined ? { author } : {}),
        });

        const scores: readonly ScoreRecord[] =
          workItem.status === "completed"
            ? await ctx.scorerEngine.evaluateEligible({ factory, workItem })
            : [];

        if (jsonMode) {
          emitStdout(JSON.stringify({ workItem, scores }, null, 2));
        } else {
          emitStdout(
            [
              `Work item ${workItem.id}: ${workItem.status}`,
              ...(workItem.openGateId !== undefined
                ? [`Open gate: ${workItem.openGateId}`]
                : []),
              ...(scores.length > 0
                ? [`Scores evaluated: ${String(scores.length)}`]
                : []),
              ...(workItem.error !== undefined ? [`Error: ${workItem.error}`] : []),
            ].join("\n"),
          );
        }

        return {
          exitCode: workItem.status === "failed" ? 1 : 0,
          stdout: stdoutBuffer,
          stderr: stderrBuffer,
        };
      }

      case "ask": {
        assertAllowedFlags(parsed, ["work-item", "question"], []);
        const workItemId = requireFlag(parsed, "work-item");
        const question = requireFlag(parsed, "question");

        if (ctx.engine.askForeman === undefined) {
          return fail("Active BlueprintEngine does not implement askForeman.");
        }

        const factory = await compileFactory();
        const reply = await ctx.engine.askForeman({
          factory,
          workItemId,
          question,
        });

        if (jsonMode) {
          emitStdout(JSON.stringify({ workItemId, ...reply }, null, 2));
        } else {
          emitStdout(
            [
              `Work item ${workItemId} [${reply.status}${reply.currentStage !== undefined ? ` / ${reply.currentStage}` : ""}]`,
              reply.answer,
            ].join("\n"),
          );
        }
        return { exitCode: 0, stdout: stdoutBuffer, stderr: stderrBuffer };
      }

      case "trigger": {
        assertAllowedFlags(parsed, ["provider", "event", "payload"], []);
        const providerRaw = requireFlag(parsed, "provider");
        if (!VALID_TRIGGER_PROVIDERS.has(providerRaw as AutomationTriggerProvider)) {
          return fail(`Unsupported trigger provider "${providerRaw}".`);
        }
        const provider = providerRaw as AutomationTriggerProvider;
        const eventName = requireFlag(parsed, "event");
        const payloadRaw = getFlag(parsed, "payload");

        let payload: Record<string, unknown> = {};
        if (payloadRaw !== undefined) {
          let parsedPayload: unknown;
          try {
            parsedPayload = JSON.parse(payloadRaw);
          } catch {
            return fail('Option "--payload" must be valid JSON.');
          }
          if (!isPlainObject(parsedPayload)) {
            return fail('Option "--payload" must be a JSON object.');
          }
          payload = parsedPayload;
        }

        const factory = await compileFactory();
        const inboundEvent: InboundEvent = {
          id: randomUUID(),
          provider,
          event: eventName,
          receivedAt: new Date().toISOString(),
          payload,
        };
        const workItems = await ctx.automationRouter.dispatch(factory, inboundEvent);
        const allScores: ScoreRecord[] = [];
        for (const item of workItems) {
          if (item.status === "completed") {
            const evaluated = await ctx.scorerEngine.evaluateEligible({
              factory,
              workItem: item,
            });
            allScores.push(...evaluated);
          }
        }

        if (jsonMode) {
          emitStdout(
            JSON.stringify(
              {
                event: inboundEvent,
                dispatchedCount: workItems.length,
                workItems,
                scores: allScores,
              },
              null,
              2,
            ),
          );
        } else {
          emitStdout(
            `Dispatched ${String(workItems.length)} work item(s) for ${provider}:${eventName}`,
          );
        }

        return { exitCode: 0, stdout: stdoutBuffer, stderr: stderrBuffer };
      }

      case "pr": {
        assertAllowedFlags(
          parsed,
          ["forge", "owner", "repo", "project", "head", "base", "title", "body", "checkout"],
          ["push"],
        );
        const forgeRaw = requireFlag(parsed, "forge");
        if (forgeRaw !== "github" && forgeRaw !== "azure-devops") {
          return fail(
            `Unsupported forge "${forgeRaw}". Expected "github" or "azure-devops".`,
          );
        }
        const forge: ForgeType = forgeRaw;
        const owner = requireFlag(parsed, "owner");
        const repoName = requireFlag(parsed, "repo");
        const project = getFlag(parsed, "project");
        const headBranch = requireFlag(parsed, "head");
        const baseBranch = requireFlag(parsed, "base");
        const title = requireFlag(parsed, "title");
        const body = getFlag(parsed, "body") ?? "";
        const checkoutRaw = getFlag(parsed, "checkout");
        const shouldPush = parsed.booleans.has("push");

        const repo: ForgeRepoCoordinate = {
          forge,
          owner,
          repo: repoName,
          ...(project !== undefined ? { project } : {}),
        };

        const adapter = ctx.forges.get(forge);
        let pushResult:
          | { readonly pushed: boolean; readonly commitSha: string }
          | undefined;
        if (shouldPush) {
          const checkoutDir = resolve(cwd, checkoutRaw ?? factoryDir);
          pushResult = await adapter.pushBranch({
            repo,
            checkoutDir,
            branch: headBranch,
          });
        }

        const pullRequest = await adapter.openOrUpdatePullRequest({
          repo,
          headBranch,
          baseBranch,
          title,
          body,
          draft: false,
        });

        if (jsonMode) {
          emitStdout(
            JSON.stringify(
              {
                ...(pushResult !== undefined ? { push: pushResult } : {}),
                pullRequest,
              },
              null,
              2,
            ),
          );
        } else {
          emitStdout(
            `PR #${String(pullRequest.number)} (${pullRequest.state}): ${pullRequest.url}`,
          );
        }

        return { exitCode: 0, stdout: stdoutBuffer, stderr: stderrBuffer };
      }

      case "pr-merge": {
        assertAllowedFlags(
          parsed,
          ["forge", "owner", "repo", "project", "pr", "method", "title", "checkout"],
          ["evaluate-gate"],
        );
        const forgeRaw = requireFlag(parsed, "forge");
        if (forgeRaw !== "github" && forgeRaw !== "azure-devops") {
          return fail(
            `Unsupported forge "${forgeRaw}". Expected "github" or "azure-devops".`,
          );
        }
        const forge: ForgeType = forgeRaw;
        const owner = requireFlag(parsed, "owner");
        const repoName = requireFlag(parsed, "repo");
        const project = getFlag(parsed, "project");
        const prRaw = requireFlag(parsed, "pr");
        const prNumber = Number(prRaw);
        if (!Number.isInteger(prNumber) || prNumber <= 0) {
          return fail(`Invalid "--pr" value "${prRaw}". Expected a positive integer.`);
        }
        const methodRaw = getFlag(parsed, "method");
        let mergeMethod: MergeMethod | undefined;
        if (methodRaw !== undefined) {
          if (methodRaw !== "merge" && methodRaw !== "squash" && methodRaw !== "rebase") {
            return fail(
              `Unsupported merge method "${methodRaw}". Expected "merge", "squash", or "rebase".`,
            );
          }
          mergeMethod = methodRaw;
        }
        const commitTitle = getFlag(parsed, "title");
        const checkoutRaw = getFlag(parsed, "checkout");
        const evaluateGate = parsed.booleans.has("evaluate-gate");

        const repo: ForgeRepoCoordinate = {
          forge,
          owner,
          repo: repoName,
          ...(project !== undefined ? { project } : {}),
        };

        if (evaluateGate) {
          const factory = await compileFactory();
          const matchedLocalRepo = factory.repositories.find(
            (r) =>
              r.codeForge === forge &&
              r.owner === owner &&
              r.name === repoName &&
              (project === undefined || r.project === project),
          );
          const checkoutDir =
            checkoutRaw !== undefined
              ? resolve(cwd, checkoutRaw)
              : matchedLocalRepo?.localPath;
          const basePolicy: MergeGatePolicy = factory.mergeGate ?? {
            enabled: true,
            sensitiveGlobs: [],
            requirePassingChecks: true,
            requireBaseBranchHealthy: true,
            autoRebase: false,
          };
          const policy: MergeGatePolicy =
            mergeMethod !== undefined
              ? { ...basePolicy, mergeMethod }
              : basePolicy;
          const evaluation = await ctx.mergeGateEvaluator.evaluateAndMaybeMerge({
            policy,
            repo,
            prNumber,
            ...(checkoutDir !== undefined ? { checkoutDir } : {}),
            executeMerge: true,
          });

          if (jsonMode) {
            emitStdout(
              JSON.stringify(
                {
                  prNumber,
                  merged: evaluation.merged,
                  ...(evaluation.mergeSha !== undefined
                    ? { sha: evaluation.mergeSha }
                    : {}),
                  evaluation,
                },
                null,
                2,
              ),
            );
          } else {
            emitStdout(
              `PR #${String(prNumber)} gate=${evaluation.decision} merged=${String(evaluation.merged)}${evaluation.reasons.length > 0 ? `: ${evaluation.reasons.join("; ")}` : ""}`,
            );
          }

          return {
            exitCode: evaluation.merged ? 0 : 1,
            stdout: stdoutBuffer,
            stderr: stderrBuffer,
          };
        }

        const adapter = ctx.forges.get(forge);
        const mergeResult = await adapter.mergePullRequest({
          repo,
          prNumber,
          ...(mergeMethod !== undefined ? { mergeMethod } : {}),
          ...(commitTitle !== undefined ? { commitTitle } : {}),
        });

        if (jsonMode) {
          emitStdout(
            JSON.stringify(
              {
                prNumber,
                ...mergeResult,
              },
              null,
              2,
            ),
          );
        } else {
          emitStdout(
            `PR #${String(prNumber)} ${mergeResult.merged ? "merged" : "not merged"}${mergeResult.sha !== undefined ? ` (${mergeResult.sha})` : ""}`,
          );
        }

        return {
          exitCode: mergeResult.merged ? 0 : 1,
          stdout: stdoutBuffer,
          stderr: stderrBuffer,
        };
      }

      case "serve": {
        assertAllowedFlags(parsed, ["port", "host"], ["allow-unauthenticated"]);
        const portRaw = getFlag(parsed, "port");
        let port = 8080;
        if (portRaw !== undefined) {
          port = Number(portRaw);
          if (!Number.isInteger(port) || port < 0 || port > 65535) {
            return fail(`Invalid port "${portRaw}".`);
          }
        }
        const host = getFlag(parsed, "host") ?? "127.0.0.1";
        const allowUnauthenticated = parsed.booleans.has("allow-unauthenticated");
        const rawAuthToken = ctx.env["TURBO_API_TOKEN"];
        const authToken =
          rawAuthToken !== undefined && rawAuthToken.trim().length > 0
            ? rawAuthToken.trim()
            : undefined;

        await ctx.store.recoverInterruptedRuns?.();
        await ctx.runners.cleanupStale(0);

        const factory = await compileFactory();
        const server = createFactoryApiServer({
          factory,
          store: ctx.store,
          engine: ctx.engine,
          webhookIngress: ctx.webhookIngress,
          automationRouter: ctx.automationRouter,
          scorerEngine: ctx.scorerEngine,
          host,
          port,
          telemetry,
          ...(authToken !== undefined ? { authToken } : {}),
          ...(allowUnauthenticated ? { allowUnauthenticatedPublicBind: true } : {}),
        });

        const bound = await server.start();
        try {
          await ctx.cronScheduler.start(factory);
          const jobs = ctx.cronScheduler.listJobs();
          if (jsonMode) {
            emitStdout(
              JSON.stringify(
                {
                  url: bound.url,
                  port: bound.port,
                  jobs,
                },
                null,
                2,
              ),
            );
          } else {
            emitStdout(
              `Factory server listening on ${bound.url} (${String(jobs.length)} scheduled cron job(s))`,
            );
          }
          await waitForShutdownSignal(deps.signal);
        } finally {
          await ctx.cronScheduler.stop();
          await server.stop();
        }

        return { exitCode: 0, stdout: stdoutBuffer, stderr: stderrBuffer };
      }

      case "mcp": {
        assertAllowedFlags(parsed, [], []);
        if (parsed.positionals.length > 0) {
          return fail(
            `Unexpected positional arguments for mcp: ${parsed.positionals.join(" ")}`,
          );
        }
        const factoryName = existsSync(join(factoryDir, "factory.yaml"))
          ? (await compileFactory()).name
          : undefined;
        const mcpServer = createFactoryMcpServer({
          store: ctx.store,
          trackers: ctx.trackers,
          ...(factoryName !== undefined ? { factoryName } : {}),
        });
        await mcpServer.serveStdio(
          deps.mcpInput ?? processStdin,
          deps.mcpOutput ?? processStdout,
        );
        return { exitCode: 0, stdout: stdoutBuffer, stderr: stderrBuffer };
      }

      case "inspect": {
        assertAllowedFlags(parsed, ["work-item"], ["metrics", "gates"]);
        const workItemId = getFlag(parsed, "work-item");
        const showMetrics = parsed.booleans.has("metrics");
        const showGates = parsed.booleans.has("gates");

        if (workItemId !== undefined) {
          const workItem = await ctx.store.getWorkItem(workItemId);
          if (workItem === undefined) {
            return fail(`Work item "${workItemId}" not found.`);
          }
          const [runs, events, openGates, scores] = await Promise.all([
            ctx.store.listWorkerRuns(workItemId),
            ctx.store.listEvents(workItemId),
            ctx.store.listOpenGates(workItemId),
            ctx.store.listScores({ workItemId }),
          ]);
          const detail = { workItem, runs, events, openGates, scores };
          if (jsonMode) {
            emitStdout(JSON.stringify(detail, null, 2));
          } else {
            emitStdout(
              [
                `WorkItem ${workItem.id}: ${workItem.title} [${workItem.status}]`,
                `Runs=${String(runs.length)} Events=${String(events.length)} OpenGates=${String(openGates.length)} Scores=${String(scores.length)}`,
              ].join("\n"),
            );
          }
          return { exitCode: 0, stdout: stdoutBuffer, stderr: stderrBuffer };
        }

        if (showGates) {
          const gates = await ctx.store.listOpenGates();
          if (jsonMode) {
            emitStdout(JSON.stringify({ gates }, null, 2));
          } else {
            emitStdout(
              gates.length === 0
                ? "No open gates."
                : gates
                    .map(
                      (gate) =>
                        `${gate.id} (workItem=${gate.workItemId}, stage=${gate.stageName}, gate=${gate.gateName}): ${gate.prompt}`,
                    )
                    .join("\n"),
            );
          }
          return { exitCode: 0, stdout: stdoutBuffer, stderr: stderrBuffer };
        }

        if (showMetrics) {
          const metrics = await ctx.store.getMetricsSummary();
          if (jsonMode) {
            emitStdout(JSON.stringify({ metrics }, null, 2));
          } else {
            emitStdout(
              `WorkItems=${String(metrics.totalWorkItems)} Runs=${String(metrics.totalRuns)} OpenGates=${String(metrics.openGates)} HookDenials=${String(metrics.hookDenials)} Tokens=${String(metrics.totalInputTokens)}/${String(metrics.totalOutputTokens)} Cost=$${metrics.totalCostUsd.toFixed(4)} MergedPRs=${String(metrics.mergedPullRequests)} CostPerMergedPR=${metrics.costPerMergedPrUsd !== null ? `$${metrics.costPerMergedPrUsd.toFixed(4)}` : "n/a"}`,
            );
          }
          return { exitCode: 0, stdout: stdoutBuffer, stderr: stderrBuffer };
        }

        const [metrics, workItems, openGates] = await Promise.all([
          ctx.store.getMetricsSummary(),
          ctx.store.listWorkItems(),
          ctx.store.listOpenGates(),
        ]);
        if (jsonMode) {
          emitStdout(
            JSON.stringify({ metrics, workItems, openGates }, null, 2),
          );
        } else {
          emitStdout(
            `WorkItems=${String(workItems.length)} Runs=${String(metrics.totalRuns)} OpenGates=${String(openGates.length)} HookDenials=${String(metrics.hookDenials)}`,
          );
        }
        return { exitCode: 0, stdout: stdoutBuffer, stderr: stderrBuffer };
      }

      case "score": {
        assertAllowedFlags(parsed, ["work-item", "scorer"], []);
        const workItemId = requireFlag(parsed, "work-item");
        const scorerSlug = getFlag(parsed, "scorer");

        const factory = await compileFactory();
        const workItem = await ctx.store.getWorkItem(workItemId);
        if (workItem === undefined) {
          return fail(`Work item "${workItemId}" not found.`);
        }

        let scores: readonly ScoreRecord[];
        if (scorerSlug !== undefined) {
          const scorer = factory.scorers[scorerSlug];
          if (scorer === undefined) {
            return fail(`Scorer "${scorerSlug}" not found in factory "${factory.name}".`);
          }
          const [runs, events] = await Promise.all([
            ctx.store.listWorkerRuns(workItemId),
            ctx.store.listEvents(workItemId),
          ]);
          const score = await ctx.scorerEngine.evaluate({
            factory,
            scorer,
            workItem,
            runs,
            events,
          });
          scores = [score];
        } else {
          scores = await ctx.scorerEngine.evaluateEligible({
            factory,
            workItem,
          });
        }

        if (jsonMode) {
          emitStdout(JSON.stringify({ workItemId, scores }, null, 2));
        } else {
          emitStdout(
            scores.length === 0
              ? `No eligible scorers evaluated for work item ${workItemId}.`
              : scores
                  .map(
                    (s) =>
                      `${s.scorerSlug}: ${s.label} (score=${String(s.score)}, passed=${String(s.passed)})`,
                  )
                  .join("\n"),
          );
        }
        return { exitCode: 0, stdout: stdoutBuffer, stderr: stderrBuffer };
      }

      case "bench": {
        const subcommand = parsed.positionals[0];
        if (subcommand === "curate") {
          assertAllowedFlags(
            parsed,
            ["suite", "sample", "limit", "commit-sha"],
            [],
          );
          const suiteSlug = requireFlag(parsed, "suite");
          const sampleRaw = getFlag(parsed, "sample");
          const limitRaw = getFlag(parsed, "limit");
          const commitSha = getFlag(parsed, "commit-sha");

          let sampleSize: number | undefined;
          if (sampleRaw !== undefined) {
            sampleSize = Number(sampleRaw);
            if (!Number.isInteger(sampleSize) || sampleSize < 1) {
              return fail(`Invalid "--sample" value "${sampleRaw}".`);
            }
          }
          let limit: number | undefined;
          if (limitRaw !== undefined) {
            limit = Number(limitRaw);
            if (!Number.isInteger(limit) || limit < 1) {
              return fail(`Invalid "--limit" value "${limitRaw}".`);
            }
          }
          if (commitSha !== undefined && !isFullCommitSha(commitSha)) {
            return fail(
              `Invalid "--commit-sha" value "${commitSha}". Expected a 40-character hex SHA.`,
            );
          }

          const factory = await compileFactory();
          const curator =
            deps.benchmarkCurator ??
            createBenchmarkCurator({
              store: ctx.store,
              ...(commitSha !== undefined ? { defaultCommitSha: commitSha } : {}),
              resolveCommitSha: async (repo) =>
                resolveGitHeadSha(repo.localPath ?? factoryDir),
            });

          const result = await curator.curate({
            factory,
            suiteSlug,
            ...(sampleSize !== undefined ? { sampleSize } : {}),
            ...(limit !== undefined ? { limit } : {}),
          });

          if (jsonMode) {
            emitStdout(JSON.stringify(result, null, 2));
          } else {
            emitStdout(
              `Curated ${String(result.selectedCount)} task(s) from ${String(result.sampledCount)} sampled work item(s) into ${result.suiteFilePath}`,
            );
          }
          return { exitCode: 0, stdout: stdoutBuffer, stderr: stderrBuffer };
        }

        if (subcommand !== undefined && subcommand !== "run") {
          return fail(
            `Unknown bench subcommand "${subcommand}". Expected "run" or "curate".`,
          );
        }

        assertAllowedFlags(parsed, ["suite", "config", "task"], []);
        const suiteSlug = requireFlag(parsed, "suite");
        const configNames = getFlagList(parsed, "config");
        const taskSlugs = getFlagList(parsed, "task");

        const factory = await compileFactory();
        const suite = factory.benchmarks[suiteSlug];
        if (suite === undefined) {
          return fail(
            `Benchmark suite "${suiteSlug}" not found in factory "${factory.name}".`,
          );
        }

        const report = await ctx.benchmarkRunner.runSuite({
          factory,
          suite,
          ...(configNames !== undefined ? { configNames } : {}),
          ...(taskSlugs !== undefined ? { taskSlugs } : {}),
        });

        if (jsonMode) {
          emitStdout(JSON.stringify(report, null, 2));
        } else {
          emitStdout(formatBenchmarkReportMarkdown(report));
        }

        return { exitCode: 0, stdout: stdoutBuffer, stderr: stderrBuffer };
      }

      case "component": {
        assertAllowedFlags(parsed, [], []);
        const subcommand = parsed.positionals[0];
        if (subcommand === undefined) {
          return fail(
            `Missing component subcommand. Expected "list", "validate", or "eject".`,
          );
        }
        if (parsed.positionals.length > 2) {
          return fail(
            `Unexpected positional arguments for component: ${parsed.positionals.slice(2).join(" ")}`,
          );
        }

        switch (subcommand) {
          case "list": {
            const components = listFactoryComponents(factoryDir);
            if (jsonMode) {
              emitStdout(JSON.stringify({ components }, null, 2));
            } else {
              emitStdout(
                components.length === 0
                  ? "No components found."
                  : components
                      .map((entry) => {
                        const bundleNames = Object.keys(entry.bundles).join(", ");
                        return `${entry.name} [${entry.source}] -> ${entry.path}${bundleNames.length > 0 ? ` (bundles: ${bundleNames})` : ""}`;
                      })
                      .join("\n"),
              );
            }
            return { exitCode: 0, stdout: stdoutBuffer, stderr: stderrBuffer };
          }

          case "validate": {
            const target = parsed.positionals[1];
            const compDir =
              target !== undefined ? resolve(cwd, target) : factoryDir;
            const validation = validateComponentDirectory(compDir);
            if (jsonMode) {
              emitStdout(JSON.stringify(validation, null, 2));
            } else {
              const lines = [
                `Component "${validation.componentDir}": ${validation.valid ? "VALID" : "INVALID"}`,
                ...validation.diagnostics.map(formatDiagnostic),
              ];
              emitStdout(lines.join("\n"));
            }
            return {
              exitCode: validation.valid ? 0 : 1,
              stdout: stdoutBuffer,
              stderr: stderrBuffer,
            };
          }

          case "eject": {
            const target = parsed.positionals[1];
            const targetDir =
              target !== undefined
                ? resolve(cwd, target)
                : join(factoryDir, "components", "core");
            const ejected = await ejectCoreComponents(targetDir);
            if (jsonMode) {
              emitStdout(JSON.stringify(ejected, null, 2));
            } else {
              emitStdout(
                `Ejected ${String(ejected.filesCopied.length)} core component file(s) to ${ejected.targetDir}`,
              );
            }
            return { exitCode: 0, stdout: stdoutBuffer, stderr: stderrBuffer };
          }

          default:
            return fail(
              `Unknown component subcommand "${subcommand}". Expected "list", "validate", or "eject".`,
            );
        }
      }

      case "self-improve": {
        assertAllowedFlags(parsed, ["scorer", "min-failures"], ["open-pr"]);
        const scorerSlug = getFlag(parsed, "scorer");
        const minFailuresRaw = getFlag(parsed, "min-failures");
        const openPullRequest = parsed.booleans.has("open-pr");

        let minFailures: number | undefined;
        if (minFailuresRaw !== undefined) {
          minFailures = Number(minFailuresRaw);
          if (!Number.isInteger(minFailures) || minFailures < 1) {
            return fail(`Invalid "--min-failures" value "${minFailuresRaw}".`);
          }
        }

        const factory = await compileFactory();
        const failedScores = await ctx.selfImprovementLoop.collectFailedScores({
          ...(scorerSlug !== undefined ? { scorerSlug } : {}),
          ...(minFailures !== undefined ? { minFailures } : {}),
        });
        const proposal = await ctx.selfImprovementLoop.proposeImprovements({
          factory,
          failedScores,
          openPullRequest,
        });

        if (jsonMode) {
          emitStdout(JSON.stringify({ proposal }, null, 2));
        } else {
          emitStdout(
            `Self-improvement proposal ${proposal.id} [${proposal.status}]: ${proposal.summary}`,
          );
        }

        return { exitCode: 0, stdout: stdoutBuffer, stderr: stderrBuffer };
      }

      case "swarm": {
        const result = await runSwarmCli({
          cwd,
          factoryDir,
          stateDir,
          jsonMode,
          binName,
          store: ctx.store,
          compileFactory,
          positionals: parsed.positionals,
          flags: parsed.flags,
          booleans: parsed.booleans,
          emitStdout,
          emitStderr,
        });
        return {
          exitCode: result.exitCode,
          stdout: stdoutBuffer,
          stderr: stderrBuffer,
        };
      }

      default:
        return fail(
          `Unknown command "${parsed.command}". Run "${binName} --help" for usage.`,
        );
    }
  };

  try {
    if (telemetry.enabled) {
      return await telemetry.withSpan(
        {
          name: `factory ${parsed.command}`,
          op: "cli.command",
          attributes: { command: parsed.command },
        },
        executeCommand,
      );
    }
    return await executeCommand();
  } catch (error) {
    telemetry.captureException(error, {
      component: "cli",
      command: parsed.command,
    });
    const message = error instanceof Error ? error.message : String(error);
    return fail(message);
  }
}
