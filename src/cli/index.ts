import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { createFactoryApiServer } from "../api/index.js";
import { createCompilerService } from "../compiler/index.js";
import type {
  AutomationRouter,
  AutomationTriggerProvider,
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
  MergeMethod,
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
  createBenchmarkRunner,
  createScorerEngine,
  createSelfImprovementLoop,
  formatBenchmarkReportMarkdown,
  type ImprovementWorkerExecutor,
  type ScorerJudgeExecutor,
} from "../eval/index.js";
import { createForgeRegistry } from "../forges/index.js";
import { createHarnessRegistry } from "../harnesses/index.js";
import { createHookEngine } from "../hooks/index.js";
import { createNoopTelemetryReporter } from "../observability/index.js";
import { createRunnerManager } from "../runners/index.js";
import { createRunStore } from "../store/index.js";
import {
  createAutomationRouter,
  createCronScheduler,
  createWebhookIngress,
} from "../triggers/index.js";

/**
 * Result returned by `runCli`.
 */
export interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Injectable dependencies for running the `factory` CLI programmatically or in tests.
 */
export interface CliDeps {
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
  readonly scorerEngine?: ScorerEngine;
  readonly scorerJudge?: ScorerJudgeExecutor;
  readonly benchmarkRunner?: BenchmarkRunner;
  readonly selfImprovementLoop?: SelfImprovementLoop;
  readonly improvementExecutor?: ImprovementWorkerExecutor;
  readonly telemetry?: TelemetryReporter;
  readonly signal?: AbortSignal;
  readonly writeStdout?: (text: string) => void;
  readonly writeStderr?: (text: string) => void;
}

const VALID_TRIGGER_PROVIDERS = new Set<AutomationTriggerProvider>([
  "github",
  "azure-devops",
  "gitlab",
  "linear",
  "jira",
  "slack",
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
]);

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

function getFlagList(parsed: ParsedArgs, name: string): readonly string[] | undefined {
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
  const flagSet = new Set(["factory", "state-dir", ...allowedFlags]);
  const boolSet = new Set(["json", "help", ...allowedBooleans]);
  for (const key of parsed.flags.keys()) {
    if (!flagSet.has(key)) {
      throw new Error(`Unknown option "--${key}" for command "${parsed.command ?? ""}".`);
    }
  }
  for (const key of parsed.booleans) {
    if (!boolSet.has(key)) {
      throw new Error(`Unknown flag "--${key}" for command "${parsed.command ?? ""}".`);
    }
  }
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

function buildUsageText(): string {
  return [
    "Usage: factory <command> [options]",
    "",
    "Global options:",
    "  --factory <dir>       Factory root directory (default: .)",
    "  --state-dir <dir>     Runtime state directory (default: <factory>/.factory-state)",
    "  --json                Emit machine-readable JSON output",
    "  -h, --help            Show help",
    "",
    "Commands:",
    "  validate [dir]        Validate Factory configuration and report resource counts",
    "  run                   Start a Blueprint work item",
    "  resume                Resume a paused human/merge gate",
    "  followup              Send a live follow-up steering prompt to a work item",
    "  cancel                Cancel a work item",
    "  trigger               Dispatch an inbound automation event",
    "  pr                    Push branch (with --push) and open/update a forge PR",
    "  pr-merge              Merge an existing forge pull request",
    "  serve                 Start HTTP webhook/API server and UTC cron scheduler",
    "  inspect               Inspect work items, open gates, or metrics",
    "  score                 Evaluate scorers against a work item",
    "  bench                 Run a benchmark suite and print variant comparison",
    "  self-improve          Collect failed scores and propose Factory improvements",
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
    if (repo.localPath !== undefined) {
      return repo;
    }
    const forgeKey = `${repo.codeForge}:${repo.owner}/${repo.name}`;
    const fullKey = `${repo.owner}/${repo.name}`;
    const override =
      repoPaths?.[forgeKey] ?? repoPaths?.[fullKey] ?? repoPaths?.[repo.name];
    if (override !== undefined) {
      mutated = true;
      return { ...repo, localPath: override };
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
  const engine =
    deps.engine ??
    createBlueprintEngine({
      store,
      runners,
      harnesses,
      hooks,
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
    });
  const webhookIngress =
    deps.webhookIngress ??
    createWebhookIngress({
      resolveSecret: (secretName) => {
        const val = env[secretName];
        return typeof val === "string" && val.length > 0 ? val : undefined;
      },
    });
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
  const scorerEngine =
    deps.scorerEngine ??
    createScorerEngine({
      store,
      harnesses,
      runners,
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
    scorerEngine,
    benchmarkRunner,
    selfImprovementLoop,
  };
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
 * Executes the Open Factory `factory` CLI and returns structured exit code and output.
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
    emitStdout(buildUsageText());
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
      : undefined;
  const factoryDir = resolve(cwd, rawFactoryFlag ?? positionalFactory ?? ".");
  const rawStateDir = getFlag(parsed, "state-dir");
  const stateDir =
    rawStateDir !== undefined
      ? resolve(cwd, rawStateDir)
      : resolve(factoryDir, ".factory-state");

  const ctx = createRuntimeContext(factoryDir, stateDir, deps);
  const telemetry = deps.telemetry ?? createNoopTelemetryReporter();

  const compileFactory = async (): Promise<CompiledFactory> => {
    const compiled = await ctx.compiler.compile(factoryDir);
    return bindLocalRepoPaths(compiled, factoryDir, deps.repoPaths);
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
        let pushResult: { readonly pushed: boolean; readonly commitSha: string } | undefined;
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
          ["forge", "owner", "repo", "project", "pr", "method", "title"],
          [],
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

        const repo: ForgeRepoCoordinate = {
          forge,
          owner,
          repo: repoName,
          ...(project !== undefined ? { project } : {}),
        };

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
        assertAllowedFlags(parsed, ["port", "host"], []);
        const portRaw = getFlag(parsed, "port");
        let port = 0;
        if (portRaw !== undefined) {
          port = Number(portRaw);
          if (!Number.isInteger(port) || port < 0 || port > 65535) {
            return fail(`Invalid port "${portRaw}".`);
          }
        }
        const host = getFlag(parsed, "host") ?? "127.0.0.1";

        const factory = await compileFactory();
        const server = createFactoryApiServer({
          factory,
          store: ctx.store,
          engine: ctx.engine,
          webhookIngress: ctx.webhookIngress,
          automationRouter: ctx.automationRouter,
          host,
          port,
          telemetry,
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

      default:
        return fail(`Unknown command "${parsed.command}". Run "factory --help" for usage.`);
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
