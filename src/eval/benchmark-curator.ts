import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import type {
  BenchmarkCurator,
  CompiledFactory,
  CuratedBenchmarkCandidate,
  CuratedBenchmarkResult,
  RepoAttachment,
  ResolvedRepoCheckout,
  RunEvent,
  RunStore,
  ScoreRecord,
  StartingRepoRef,
  WorkerRunRecord,
  WorkItemRecord,
} from "../contracts/index.js";
import { isFullCommitSha } from "./benchmark-runner.js";

const SAFE_SLUG_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const DEFAULT_SAMPLE_SIZE = 20;
const DEFAULT_LIMIT = 10;

export interface DefaultBenchmarkCuratorOptions {
  readonly store: RunStore;
  readonly defaultCommitSha?: string;
  readonly resolveCommitSha?: (
    repo: RepoAttachment,
    workItem: WorkItemRecord,
  ) => Promise<string | undefined>;
  readonly preparedRepos?: readonly ResolvedRepoCheckout[];
  readonly writeToFactoryRoot?: boolean;
  readonly suiteName?: string;
  readonly description?: string;
}

interface ScoredCandidate {
  readonly candidate: CuratedBenchmarkCandidate;
  readonly taskSlug: string;
  readonly hardnessScore: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function slugify(value: string, fallback: string): string {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return cleaned.length > 0 ? cleaned : fallback;
}

function humanizeSlug(slug: string): string {
  const words = slug
    .split(/[-_]+/)
    .filter((word) => word.length > 0)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1));
  return words.length > 0 ? words.join(" ") : slug;
}

function computeRunDurationMs(
  workItem: WorkItemRecord,
  runs: readonly WorkerRunRecord[],
): number {
  let total = 0;
  let measuredAny = false;
  for (const run of runs) {
    if (run.finishedAt === undefined) {
      continue;
    }
    const startMs = Date.parse(run.startedAt);
    const endMs = Date.parse(run.finishedAt);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
      total += endMs - startMs;
      measuredAny = true;
    }
  }
  if (measuredAny) {
    return total;
  }
  const itemStartMs = Date.parse(workItem.createdAt);
  const itemEndMs = Date.parse(workItem.completedAt ?? workItem.updatedAt);
  if (
    Number.isFinite(itemStartMs) &&
    Number.isFinite(itemEndMs) &&
    itemEndMs >= itemStartMs
  ) {
    return itemEndMs - itemStartMs;
  }
  return 0;
}

function computeScoreStats(scores: readonly ScoreRecord[]): {
  readonly avgScore?: number;
  readonly variance: number;
} {
  if (scores.length === 0) {
    return { avgScore: undefined, variance: 0 };
  }
  const avg =
    scores.reduce((sum, entry) => sum + entry.score, 0) / scores.length;
  if (scores.length < 2) {
    return { avgScore: avg, variance: 0 };
  }
  const variance =
    scores.reduce((sum, entry) => sum + (entry.score - avg) ** 2, 0) /
    scores.length;
  return { avgScore: avg, variance };
}

function computeHardnessScore(params: {
  readonly turns: number;
  readonly durationMs: number;
  readonly stageTransitions: number;
  readonly hasDiff: boolean;
  readonly hasPr: boolean;
  readonly avgScore?: number;
  readonly scoreVariance: number;
}): number {
  const turnPoints = Math.min(params.turns, 20) * 1.5;
  const durationPoints = Math.log10(1 + params.durationMs / 1000) * 2;
  const stagePoints = params.stageTransitions * 2;
  const diffPoints = params.hasDiff ? 3 : 0;
  const prPoints = params.hasPr ? 2 : 0;
  const scorePoints =
    (params.avgScore !== undefined ? (1 - params.avgScore) * 3 : 0) +
    params.scoreVariance * 5;
  return (
    turnPoints +
    durationPoints +
    stagePoints +
    diffPoints +
    prPoints +
    scorePoints
  );
}

function extractCommitShaFromRecord(
  record: Readonly<Record<string, unknown>>,
  repoKey: string,
): string | undefined {
  const baseRefs = record.baseRefs;
  if (isRecord(baseRefs)) {
    const mapped = baseRefs[repoKey];
    if (typeof mapped === "string" && mapped.trim().length > 0) {
      return mapped.trim();
    }
  }
  const directKeys = ["baseCommitSha", "startingCommitSha", "commitSha"];
  for (const key of directKeys) {
    const raw = record[key];
    if (typeof raw !== "string" || raw.trim().length === 0) {
      continue;
    }
    const repoField = record.repo ?? record.repository;
    if (typeof repoField === "string" && repoField.trim() !== repoKey) {
      continue;
    }
    return raw.trim();
  }
  return undefined;
}

function findCommitShaInEvents(
  events: readonly RunEvent[],
  repoKey: string,
): string | undefined {
  for (const event of events) {
    const found = extractCommitShaFromRecord(event.payload, repoKey);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

function deriveSuccessCriteria(
  workItem: WorkItemRecord,
  scores: readonly ScoreRecord[],
): string {
  const explicit = workItem.context.successCriteria;
  if (typeof explicit === "string" && explicit.trim().length > 0) {
    return explicit.trim();
  }
  const rationales = scores
    .map((score) => score.rationale.trim())
    .filter((text) => text.length > 0);
  if (rationales.length > 0) {
    return `Satisfy historical rubric expectations: ${rationales.slice(0, 3).join(" | ")}`;
  }
  return `Complete "${workItem.title}" matching the historical outcome and pass repository verification checks.`;
}

function deriveTags(params: {
  readonly runs: readonly WorkerRunRecord[];
  readonly events: readonly RunEvent[];
  readonly hasDiff: boolean;
  readonly hasPr: boolean;
}): readonly string[] {
  const tags = new Set<string>(["curated"]);
  for (const run of params.runs) {
    if (run.stageName !== undefined && run.stageName.trim().length > 0) {
      tags.add(slugify(run.stageName, run.stageName));
    }
  }
  for (const event of params.events) {
    if (event.stageName !== undefined && event.stageName.trim().length > 0) {
      tags.add(slugify(event.stageName, event.stageName));
    }
  }
  if (params.hasDiff) {
    tags.add("has-diff");
  }
  if (params.hasPr) {
    tags.add("has-pr");
  }
  return [...tags].sort();
}

function allocateUniqueSlug(
  baseSlug: string,
  usedSlugs: Set<string>,
  fallbackId: string,
): string {
  if (!usedSlugs.has(baseSlug)) {
    usedSlugs.add(baseSlug);
    return baseSlug;
  }
  const idSuffix = slugify(fallbackId, "item").slice(0, 8);
  const withId = `${baseSlug}-${idSuffix}`;
  if (!usedSlugs.has(withId)) {
    usedSlugs.add(withId);
    return withId;
  }
  let counter = 2;
  while (usedSlugs.has(`${baseSlug}-${String(counter)}`)) {
    counter += 1;
  }
  const unique = `${baseSlug}-${String(counter)}`;
  usedSlugs.add(unique);
  return unique;
}

function buildBaselineConfiguration(
  factory: CompiledFactory,
  targetWorkerName: string,
): Record<string, unknown> {
  const worker = factory.workers[targetWorkerName];
  if (worker?.harness !== undefined) {
    return {
      name: "baseline",
      workers: [
        {
          worker: targetWorkerName,
          harness: {
            type: worker.harness.type,
            model: worker.harness.model,
          },
        },
      ],
    };
  }
  if (worker?.model !== undefined) {
    return {
      name: "baseline",
      workers: [
        {
          worker: targetWorkerName,
          model: worker.model,
        },
      ],
    };
  }
  return {
    name: "baseline",
  };
}

/**
 * Mines historical completed work items from a `RunStore` into schema-valid v0.2.0 benchmark suites.
 */
export class DefaultBenchmarkCurator implements BenchmarkCurator {
  private readonly store: RunStore;
  private readonly defaultCommitSha?: string;
  private readonly resolveCommitSha?: (
    repo: RepoAttachment,
    workItem: WorkItemRecord,
  ) => Promise<string | undefined>;
  private readonly preparedRepos: readonly ResolvedRepoCheckout[];
  private readonly writeToFactoryRoot: boolean;
  private readonly suiteName?: string;
  private readonly description?: string;

  constructor(options: DefaultBenchmarkCuratorOptions) {
    this.store = options.store;
    this.defaultCommitSha = options.defaultCommitSha;
    this.resolveCommitSha = options.resolveCommitSha;
    this.preparedRepos = options.preparedRepos ?? [];
    this.writeToFactoryRoot = options.writeToFactoryRoot ?? true;
    this.suiteName = options.suiteName;
    this.description = options.description;
  }

  async curate(params: {
    readonly factory: CompiledFactory;
    readonly suiteSlug: string;
    readonly sampleSize?: number;
    readonly limit?: number;
    readonly outputDir?: string;
  }): Promise<CuratedBenchmarkResult> {
    const { factory, suiteSlug } = params;
    if (!SAFE_SLUG_REGEX.test(suiteSlug)) {
      throw new Error(
        `Invalid benchmark suiteSlug "${suiteSlug}": must contain only letters, digits, hyphens, or underscores.`,
      );
    }

    const sampleSize = params.sampleSize ?? DEFAULT_SAMPLE_SIZE;
    const limit = params.limit ?? DEFAULT_LIMIT;
    if (!Number.isInteger(sampleSize) || sampleSize < 1) {
      throw new Error(
        `Invalid sampleSize ${String(sampleSize)}: expected an integer >= 1.`,
      );
    }
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error(
        `Invalid limit ${String(limit)}: expected an integer >= 1.`,
      );
    }

    if (
      this.defaultCommitSha !== undefined &&
      !isFullCommitSha(this.defaultCommitSha)
    ) {
      throw new Error(
        `Invalid defaultCommitSha "${this.defaultCommitSha}": expected a 40-character hex SHA.`,
      );
    }

    const completedItems = await this.store.listWorkItems({
      status: "completed",
    });
    const sortedItems = [...completedItems].sort((a, b) => {
      const timeA = Date.parse(a.completedAt ?? a.updatedAt);
      const timeB = Date.parse(b.completedAt ?? b.updatedAt);
      if (Number.isFinite(timeA) && Number.isFinite(timeB) && timeA !== timeB) {
        return timeB - timeA;
      }
      return a.id.localeCompare(b.id);
    });
    const sampled = sortedItems.slice(0, sampleSize);

    const scoredCandidates: ScoredCandidate[] = [];
    for (const item of sampled) {
      const scored = await this.evaluateCandidate(factory, item);
      scoredCandidates.push(scored);
    }

    scoredCandidates.sort((a, b) => {
      if (b.hardnessScore !== a.hardnessScore) {
        return b.hardnessScore - a.hardnessScore;
      }
      if (b.candidate.durationMs !== a.candidate.durationMs) {
        return b.candidate.durationMs - a.candidate.durationMs;
      }
      return a.candidate.workItemId.localeCompare(b.candidate.workItemId);
    });

    const selected = scoredCandidates.slice(0, limit);
    const usedSlugs = new Set<string>();
    const finalized = selected.map((entry) => ({
      ...entry,
      taskSlug: allocateUniqueSlug(
        entry.taskSlug,
        usedSlugs,
        entry.candidate.workItemId,
      ),
    }));

    const suiteDir =
      params.outputDir ?? join(factory.rootDir, "benchmarks", suiteSlug);
    const suiteFilePath = join(suiteDir, "suite.yaml");
    const taskFilePaths = finalized.map((entry) =>
      join(suiteDir, "tasks", `${entry.taskSlug}.yaml`),
    );

    const shouldWrite =
      params.outputDir !== undefined || this.writeToFactoryRoot;
    if (shouldWrite) {
      await this.writeSuiteFiles({
        factory,
        suiteSlug,
        suiteDir,
        suiteFilePath,
        entries: finalized,
      });
    }

    return {
      suiteSlug,
      suiteDir,
      sampledCount: sampled.length,
      selectedCount: finalized.length,
      candidates: finalized.map((entry) => entry.candidate),
      suiteFilePath,
      taskFilePaths,
    };
  }

  private async evaluateCandidate(
    factory: CompiledFactory,
    workItem: WorkItemRecord,
  ): Promise<ScoredCandidate> {
    const runs = await this.store.listWorkerRuns(workItem.id);
    const events = await this.store.listEvents(workItem.id);
    const scores = await this.store.listScores({ workItemId: workItem.id });

    const distinctStages = new Set<string>();
    for (const run of runs) {
      if (run.stageName !== undefined) {
        distinctStages.add(run.stageName);
      }
    }
    let transitionEvents = 0;
    for (const event of events) {
      if (event.stageName !== undefined) {
        distinctStages.add(event.stageName);
      }
      if (
        event.type === "stage_entered" ||
        event.type === "stage_transition"
      ) {
        transitionEvents += 1;
      }
    }

    let hasDiff =
      runs.some((run) => run.diffPath !== undefined) ||
      workItem.artifacts.some((artifact) => artifact.kind === "DIFF");
    if (!hasDiff && typeof this.store.getRunDiff === "function") {
      for (const run of runs) {
        const diff = await this.store.getRunDiff(workItem.id, run.runId);
        if (diff !== undefined && diff.trim().length > 0) {
          hasDiff = true;
          break;
        }
      }
    }

    const hasPr = workItem.artifacts.some(
      (artifact) => artifact.kind === "PULL_REQUEST",
    );
    const durationMs = computeRunDurationMs(workItem, runs);
    const costUsd = runs.reduce(
      (sum, run) => sum + (run.usage?.totalCostUsd ?? 0),
      0,
    );
    const { avgScore, variance } = computeScoreStats(scores);
    const hardnessScore = computeHardnessScore({
      turns: runs.length,
      durationMs,
      stageTransitions: Math.max(distinctStages.size, transitionEvents),
      hasDiff,
      hasPr,
      avgScore,
      scoreVariance: variance,
    });

    const startingRepoRefs = await this.resolveStartingRepoRefs(
      factory,
      workItem,
      events,
    );

    const candidate: CuratedBenchmarkCandidate = {
      workItemId: workItem.id,
      title: workItem.title,
      prompt: workItem.prompt,
      successCriteria: deriveSuccessCriteria(workItem, scores),
      tags: deriveTags({ runs, events, hasDiff, hasPr }),
      startingRepoRefs,
      score: avgScore,
      durationMs,
      costUsd,
    };

    return {
      candidate,
      taskSlug: slugify(workItem.title, slugify(workItem.id, "task")),
      hardnessScore,
    };
  }

  private async resolveStartingRepoRefs(
    factory: CompiledFactory,
    workItem: WorkItemRecord,
    events: readonly RunEvent[],
  ): Promise<readonly StartingRepoRef[]> {
    const refs: StartingRepoRef[] = [];
    const activeRepos = factory.repositories.filter((repo) => !repo.deferred);
    for (const repo of activeRepos) {
      const repoKey = `${repo.owner}/${repo.name}`;
      const fromEvents = findCommitShaInEvents(events, repoKey);
      const fromContext = extractCommitShaFromRecord(workItem.context, repoKey);
      const fromPrepared = this.preparedRepos.find(
        (checkout) =>
          checkout.attachment.owner === repo.owner &&
          checkout.attachment.name === repo.name &&
          checkout.attachment.codeForge === repo.codeForge,
      )?.commitSha;
      const fromResolver =
        fromEvents === undefined &&
        fromContext === undefined &&
        fromPrepared === undefined &&
        this.resolveCommitSha !== undefined
          ? await this.resolveCommitSha(repo, workItem)
          : undefined;
      const commitSha =
        fromEvents ??
        fromContext ??
        fromPrepared ??
        fromResolver ??
        this.defaultCommitSha;

      if (commitSha === undefined) {
        throw new Error(
          `Benchmark curator failed closed: unable to resolve a 40-character starting commit SHA for repository "${repo.codeForge}:${repoKey}" on work item "${workItem.id}".`,
        );
      }
      if (!isFullCommitSha(commitSha)) {
        throw new Error(
          `Benchmark curator failed closed: invalid starting commit SHA "${commitSha}" for repository "${repo.codeForge}:${repoKey}" on work item "${workItem.id}": expected a 40-character hex SHA.`,
        );
      }
      refs.push({
        codeForge: repo.codeForge,
        owner: repo.owner,
        repo: repo.name,
        commitSha,
      });
    }
    return refs;
  }

  private async writeSuiteFiles(params: {
    readonly factory: CompiledFactory;
    readonly suiteSlug: string;
    readonly suiteDir: string;
    readonly suiteFilePath: string;
    readonly entries: readonly ScoredCandidate[];
  }): Promise<void> {
    const { factory, suiteSlug, suiteDir, suiteFilePath, entries } = params;
    const tasksDir = join(suiteDir, "tasks");
    await mkdir(tasksDir, { recursive: true });

    const targetWorker =
      factory.workers["task-worker"] !== undefined
        ? "task-worker"
        : factory.foremanWorker;
    const suiteManifest: Record<string, unknown> = {
      name: this.suiteName ?? humanizeSlug(suiteSlug),
      description:
        this.description ??
        `Curated benchmark suite mined from ${String(entries.length)} completed historical work item(s).`,
      worker: targetWorker,
      configurations: [buildBaselineConfiguration(factory, targetWorker)],
      tasks: entries.map((entry) => entry.taskSlug),
    };

    await writeFile(suiteFilePath, stringifyYaml(suiteManifest), "utf8");

    for (const entry of entries) {
      const taskManifest: Record<string, unknown> = {
        title: entry.candidate.title,
        prompt: entry.candidate.prompt,
        successCriteria: entry.candidate.successCriteria,
      };
      if (entry.candidate.tags.length > 0) {
        taskManifest.tags = [...entry.candidate.tags];
      }
      if (entry.candidate.startingRepoRefs.length > 0) {
        taskManifest.startingRepoRefs = entry.candidate.startingRepoRefs.map(
          (ref) => ({
            codeForge: ref.codeForge,
            owner: ref.owner,
            repo: ref.repo,
            ref: ref.commitSha,
          }),
        );
      }
      const taskPath = join(tasksDir, `${entry.taskSlug}.yaml`);
      await writeFile(taskPath, stringifyYaml(taskManifest), "utf8");
    }
  }
}

/**
 * Creates a `DefaultBenchmarkCurator` instance.
 */
export function createBenchmarkCurator(
  options: DefaultBenchmarkCuratorOptions,
): BenchmarkCurator {
  return new DefaultBenchmarkCurator(options);
}
