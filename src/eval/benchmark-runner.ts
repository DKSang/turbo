import type {
  BenchmarkConfiguration,
  BenchmarkRunner,
  BenchmarkSuiteReport,
  BenchmarkTaskResult,
  BenchmarkVariantMetrics,
  BlueprintEngine,
  CompiledBenchmarkSuite,
  CompiledBenchmarkTask,
  CompiledFactory,
  CompiledScorer,
  CompiledWorker,
  RunStore,
  ScorerEngine,
} from "../contracts/index.js";

const FULL_COMMIT_SHA_REGEX = /^[0-9a-fA-F]{40}$/;

export interface DefaultBenchmarkRunnerOptions {
  readonly engine: BlueprintEngine;
  readonly store: RunStore;
  readonly scorerEngine: ScorerEngine;
  readonly now?: () => Date;
}

/**
 * Returns true if and only if the value is a 40-character hexadecimal commit SHA.
 */
export function isFullCommitSha(value: string): boolean {
  return FULL_COMMIT_SHA_REGEX.test(value);
}

/**
 * Returns a shallowly overlaid `CompiledFactory` with a benchmark variant's worker overrides applied.
 */
export function applyBenchmarkConfiguration(
  factory: CompiledFactory,
  configuration: BenchmarkConfiguration,
): CompiledFactory {
  const nextWorkers: Record<string, CompiledWorker> = { ...factory.workers };

  for (const override of configuration.workers) {
    const existing = nextWorkers[override.worker];
    if (existing === undefined) {
      throw new Error(
        `Benchmark configuration "${configuration.name}" references unknown worker "${override.worker}".`,
      );
    }
    if (override.harness !== undefined && override.model !== undefined) {
      throw new Error(
        `Benchmark configuration "${configuration.name}" cannot set both model and harness for worker "${override.worker}".`,
      );
    }
    if (override.harness !== undefined) {
      const { model: _ignoredModel, ...withoutModel } = existing;
      nextWorkers[override.worker] = {
        ...withoutModel,
        harness: override.harness,
      };
    } else if (override.model !== undefined) {
      const { harness: _ignoredHarness, ...withoutHarness } = existing;
      nextWorkers[override.worker] = {
        ...withoutHarness,
        model: override.model,
      };
    }
  }

  return {
    ...factory,
    workers: nextWorkers,
  };
}

function selectConfigurations(
  suite: CompiledBenchmarkSuite,
  configNames?: readonly string[],
): readonly BenchmarkConfiguration[] {
  const seenNames = new Set<string>();
  for (const config of suite.configurations) {
    if (seenNames.has(config.name)) {
      throw new Error(
        `Benchmark suite "${suite.slug}" contains duplicate configuration name "${config.name}".`,
      );
    }
    seenNames.add(config.name);
  }

  if (configNames === undefined) {
    if (suite.configurations.length === 0) {
      throw new Error(
        `Benchmark suite "${suite.slug}" defines no configurations.`,
      );
    }
    return suite.configurations;
  }

  const byName = new Map(suite.configurations.map((c) => [c.name, c]));
  const selected: BenchmarkConfiguration[] = [];
  for (const name of configNames) {
    const match = byName.get(name);
    if (match === undefined) {
      throw new Error(
        `Benchmark suite "${suite.slug}" has no configuration named "${name}".`,
      );
    }
    selected.push(match);
  }
  if (selected.length === 0) {
    throw new Error(
      `Benchmark suite "${suite.slug}" selected zero configurations.`,
    );
  }
  return selected;
}

function selectTasks(
  suite: CompiledBenchmarkSuite,
  taskSlugs?: readonly string[],
): readonly CompiledBenchmarkTask[] {
  const seenSlugs = new Set<string>();
  for (const task of suite.tasks) {
    if (seenSlugs.has(task.slug)) {
      throw new Error(
        `Benchmark suite "${suite.slug}" contains duplicate task slug "${task.slug}".`,
      );
    }
    seenSlugs.add(task.slug);
  }

  if (taskSlugs === undefined) {
    if (suite.tasks.length === 0) {
      throw new Error(`Benchmark suite "${suite.slug}" defines no tasks.`);
    }
    return suite.tasks;
  }

  const bySlug = new Map(suite.tasks.map((t) => [t.slug, t]));
  const selected: CompiledBenchmarkTask[] = [];
  for (const slug of taskSlugs) {
    const match = bySlug.get(slug);
    if (match === undefined) {
      throw new Error(
        `Benchmark suite "${suite.slug}" has no task with slug "${slug}".`,
      );
    }
    selected.push(match);
  }
  if (selected.length === 0) {
    throw new Error(`Benchmark suite "${suite.slug}" selected zero tasks.`);
  }
  return selected;
}

function validateAndBuildBaseRefs(
  task: CompiledBenchmarkTask,
): Readonly<Record<string, string>> {
  const baseRefs: Record<string, string> = {};
  for (const ref of task.startingRepoRefs) {
    if (!isFullCommitSha(ref.commitSha)) {
      throw new Error(
        `Benchmark task "${task.slug}" has invalid startingRepoRef commitSha "${ref.commitSha}" for ${ref.codeForge}:${ref.owner}/${ref.repo}: expected a 40-character hex SHA.`,
      );
    }
    const repoKey = `${ref.owner}/${ref.repo}`;
    const existing = baseRefs[repoKey];
    if (existing !== undefined && existing !== ref.commitSha) {
      throw new Error(
        `Benchmark task "${task.slug}" defines conflicting commit SHAs for repository "${repoKey}".`,
      );
    }
    baseRefs[repoKey] = ref.commitSha;
  }
  return baseRefs;
}

function buildCorrectnessScorer(
  suite: CompiledBenchmarkSuite,
  task: CompiledBenchmarkTask,
): CompiledScorer {
  return {
    slug: `benchmark-${suite.slug}-correctness`,
    name: `${suite.name} Correctness`,
    description: `Built-in correctness scorer for benchmark task "${task.slug}".`,
    target: { kind: "task" },
    output: "classification",
    labels: [
      { value: "pass", score: 1, description: "Meets all success criteria." },
      {
        value: "fail",
        score: 0,
        description: "Does not meet success criteria.",
      },
    ],
    passingScore: 1,
    samplingRate: 1,
    model: suite.correctnessScorer?.model,
    runner: suite.correctnessScorer?.runner,
    secrets: [],
    mcpServers: {},
    rubric: `Evaluate benchmark task "${task.title}" (${task.slug}) against the following success criteria:\n\n${task.successCriteria}`,
  };
}

function computePercentile(
  sortedValues: readonly number[],
  percentile: number,
): number {
  if (sortedValues.length === 0) {
    return 0;
  }
  const rank = Math.ceil((percentile / 100) * sortedValues.length) - 1;
  const clampedIndex = Math.max(0, Math.min(sortedValues.length - 1, rank));
  return sortedValues[clampedIndex] ?? 0;
}

function computeVariantMetrics(
  configName: string,
  results: readonly BenchmarkTaskResult[],
): BenchmarkVariantMetrics {
  const totalTasks = results.length;
  const passedTasks = results.filter((entry) => entry.passed).length;
  const totalScore = results.reduce((sum, entry) => sum + entry.score, 0);
  const totalDurationMs = results.reduce(
    (sum, entry) => sum + entry.durationMs,
    0,
  );
  const totalCostUsd = results.reduce((sum, entry) => sum + entry.costUsd, 0);
  const sortedDurations = results
    .map((entry) => entry.durationMs)
    .sort((a, b) => a - b);
  const p50DurationMs = computePercentile(sortedDurations, 50);
  const p95DurationMs = computePercentile(sortedDurations, 95);
  const maxDurationMs =
    sortedDurations.length === 0
      ? 0
      : (sortedDurations[sortedDurations.length - 1] ?? 0);

  return {
    configName,
    totalTasks,
    passedTasks,
    passRate: totalTasks === 0 ? 0 : passedTasks / totalTasks,
    avgScore: totalTasks === 0 ? 0 : totalScore / totalTasks,
    avgDurationMs: totalTasks === 0 ? 0 : totalDurationMs / totalTasks,
    p50DurationMs,
    p95DurationMs,
    maxDurationMs,
    durationBallooned: false,
    totalCostUsd,
  };
}

function applyDurationBallooningFlags(
  variants: readonly BenchmarkVariantMetrics[],
): readonly BenchmarkVariantMetrics[] {
  const passingAvgs = variants
    .filter((variant) => variant.passedTasks > 0)
    .map((variant) => variant.avgDurationMs);
  const fastestPassingAvg =
    passingAvgs.length > 0 ? Math.min(...passingAvgs) : undefined;

  return variants.map((variant) => {
    const p50 = variant.p50DurationMs ?? 0;
    const p95 = variant.p95DurationMs ?? 0;
    const max = variant.maxDurationMs ?? 0;
    const crossVariantBallooned =
      fastestPassingAvg !== undefined &&
      fastestPassingAvg >= 50 &&
      (variant.avgDurationMs > 3 * fastestPassingAvg ||
        p95 > 3 * fastestPassingAvg);
    const intraVariantBallooned =
      variant.totalTasks >= 3 && p50 > 0 && max > 3 * p50;
    return {
      ...variant,
      durationBallooned: crossVariantBallooned || intraVariantBallooned,
    };
  });
}

function escapeMarkdownCell(value: string): string {
  return value.replaceAll("|", "\\|").replaceAll("\n", " ").trim();
}

/**
 * Formats a `BenchmarkSuiteReport` as a human-readable Markdown comparison report.
 */
export function formatBenchmarkReportMarkdown(
  report: BenchmarkSuiteReport,
): string {
  const lines: string[] = [
    `# Benchmark Report: ${report.suiteName} (\`${report.suiteSlug}\`)`,
    "",
    `- Started: \`${report.startedAt}\``,
    `- Finished: \`${report.finishedAt}\``,
    "",
    "## Variant Summary",
    "",
    "| Config | Passed | Pass Rate | Avg Score | Avg Duration (ms) | P50 (ms) | P95 (ms) | Max (ms) | Total Cost (USD) | Status |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];

  const ballooningConfigs: string[] = [];
  for (const variant of report.variants) {
    const p50 = Math.round(variant.p50DurationMs ?? 0);
    const p95 = Math.round(variant.p95DurationMs ?? 0);
    const max = Math.round(variant.maxDurationMs ?? 0);
    const statusFlag = variant.durationBallooned === true ? "[BALLOONING]" : "OK";
    if (variant.durationBallooned === true) {
      ballooningConfigs.push(variant.configName);
    }
    lines.push(
      `| ${escapeMarkdownCell(variant.configName)} | ${String(variant.passedTasks)}/${String(variant.totalTasks)} | ${(variant.passRate * 100).toFixed(1)}% | ${variant.avgScore.toFixed(2)} | ${Math.round(variant.avgDurationMs)} | ${p50} | ${p95} | ${max} | $${variant.totalCostUsd.toFixed(4)} | ${statusFlag} |`,
    );
  }

  if (ballooningConfigs.length > 0) {
    lines.push(
      "",
      `> [BALLOONING] Duration ballooning detected in variant(s): ${ballooningConfigs.join(", ")}.`,
    );
  }

  lines.push(
    "",
    "## Task Matrix",
    "",
    "| Task | Config | Passed | Score | Duration (ms) | Cost (USD) | Notes |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  );

  for (const result of report.results) {
    const note = result.error ?? result.rationale ?? "";
    lines.push(
      `| ${escapeMarkdownCell(result.taskSlug)} | ${escapeMarkdownCell(result.configName)} | ${result.passed ? "PASS" : "FAIL"} | ${result.score.toFixed(2)} | ${Math.round(result.durationMs)} | $${result.costUsd.toFixed(4)} | ${escapeMarkdownCell(note)} |`,
    );
  }

  return lines.join("\n");
}

/**
 * Executes reproducible configuration-by-task benchmark matrices pinned to 40-char commit SHAs.
 */
export class DefaultBenchmarkRunner implements BenchmarkRunner {
  private readonly engine: BlueprintEngine;
  private readonly store: RunStore;
  private readonly scorerEngine: ScorerEngine;
  private readonly now: () => Date;

  constructor(options: DefaultBenchmarkRunnerOptions) {
    this.engine = options.engine;
    this.store = options.store;
    this.scorerEngine = options.scorerEngine;
    this.now = options.now ?? (() => new Date());
  }

  async runSuite(params: {
    readonly factory: CompiledFactory;
    readonly suite: CompiledBenchmarkSuite;
    readonly configNames?: readonly string[];
    readonly taskSlugs?: readonly string[];
  }): Promise<BenchmarkSuiteReport> {
    const { factory, suite, configNames, taskSlugs } = params;
    const startedAt = this.now().toISOString();
    const configurations = selectConfigurations(suite, configNames);
    const tasks = selectTasks(suite, taskSlugs);

    const taskBaseRefs = new Map<string, Readonly<Record<string, string>>>();
    for (const task of tasks) {
      taskBaseRefs.set(task.slug, validateAndBuildBaseRefs(task));
    }

    const allResults: BenchmarkTaskResult[] = [];
    const variants: BenchmarkVariantMetrics[] = [];

    for (const configuration of configurations) {
      const overlaidFactory = applyBenchmarkConfiguration(
        factory,
        configuration,
      );
      const variantResults: BenchmarkTaskResult[] = [];

      for (const task of tasks) {
        const baseRefs = taskBaseRefs.get(task.slug) ?? {};
        const result = await this.runTrial(
          overlaidFactory,
          suite,
          configuration,
          task,
          baseRefs,
        );
        variantResults.push(result);
        allResults.push(result);
      }

      variants.push(computeVariantMetrics(configuration.name, variantResults));
    }

    const flaggedVariants = applyDurationBallooningFlags(variants);
    const finishedAt = this.now().toISOString();
    return {
      suiteSlug: suite.slug,
      suiteName: suite.name,
      startedAt,
      finishedAt,
      variants: flaggedVariants,
      results: allResults,
    };
  }

  private async runTrial(
    factory: CompiledFactory,
    suite: CompiledBenchmarkSuite,
    configuration: BenchmarkConfiguration,
    task: CompiledBenchmarkTask,
    baseRefs: Readonly<Record<string, string>>,
  ): Promise<BenchmarkTaskResult> {
    const startedMs = this.now().getTime();
    let workItemId = "";
    let costUsd = 0;

    try {
      const entryStage =
        suite.target.kind === "stage" ? suite.target.stage : undefined;
      const entryWorker =
        suite.target.kind === "worker" ? suite.target.worker : undefined;

      const workItem = await this.engine.startWorkItem({
        factory,
        prompt: task.prompt,
        title: `[${suite.slug}/${configuration.name}] ${task.title}`,
        entryStage,
        entryWorker,
        context: {
          benchmarkSuite: suite.slug,
          benchmarkConfig: configuration.name,
          benchmarkTask: task.slug,
          successCriteria: task.successCriteria,
        },
        baseRefs,
      });
      workItemId = workItem.id;

      const runs = await this.store.listWorkerRuns(workItem.id);
      const events = await this.store.listEvents(workItem.id);
      costUsd = runs.reduce(
        (sum, run) => sum + (run.usage?.totalCostUsd ?? 0),
        0,
      );

      if (workItem.status !== "completed") {
        return {
          taskSlug: task.slug,
          configName: configuration.name,
          workItemId,
          passed: false,
          score: 0,
          durationMs: Math.max(0, this.now().getTime() - startedMs),
          costUsd,
          error:
            workItem.error ??
            `Work item finished with status "${workItem.status}".`,
        };
      }

      const scorer = buildCorrectnessScorer(suite, task);
      const scoreRecord = await this.scorerEngine.evaluate({
        factory,
        scorer,
        workItem,
        runs,
        events,
      });

      return {
        taskSlug: task.slug,
        configName: configuration.name,
        workItemId,
        passed: scoreRecord.passed,
        score: scoreRecord.score,
        durationMs: Math.max(0, this.now().getTime() - startedMs),
        costUsd,
        rationale: scoreRecord.rationale,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        taskSlug: task.slug,
        configName: configuration.name,
        workItemId,
        passed: false,
        score: 0,
        durationMs: Math.max(0, this.now().getTime() - startedMs),
        costUsd,
        error: message,
      };
    }
  }
}

/**
 * Creates a `DefaultBenchmarkRunner` instance.
 */
export function createBenchmarkRunner(
  options: DefaultBenchmarkRunnerOptions,
): BenchmarkRunner {
  return new DefaultBenchmarkRunner(options);
}
