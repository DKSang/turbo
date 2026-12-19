import type {
  CompiledBenchmarkSuite,
  CompiledFactory,
  CompiledScorer,
  StartingRepoRef,
} from "./compiled.js";
import type {
  RunEvent,
  WorkerRunRecord,
  WorkItemRecord,
} from "./runtime.js";

export interface ScoreRecord {
  readonly id: string;
  readonly scorerSlug: string;
  readonly scorerName: string;
  readonly workItemId: string;
  readonly workerRunId?: string;
  readonly stageName?: string;
  readonly label: string;
  readonly score: number;
  readonly passed: boolean;
  readonly rationale: string;
  readonly model?: string;
  readonly durationMs: number;
  readonly createdAt: string;
}

export interface ScorerEngine {
  evaluate(params: {
    readonly factory: CompiledFactory;
    readonly scorer: CompiledScorer;
    readonly workItem: WorkItemRecord;
    readonly runs: readonly WorkerRunRecord[];
    readonly events: readonly RunEvent[];
  }): Promise<ScoreRecord>;
  evaluateEligible(params: {
    readonly factory: CompiledFactory;
    readonly workItem: WorkItemRecord;
  }): Promise<readonly ScoreRecord[]>;
}

export interface BenchmarkVariantMetrics {
  readonly configName: string;
  readonly totalTasks: number;
  readonly passedTasks: number;
  readonly passRate: number;
  readonly avgScore: number;
  readonly avgDurationMs: number;
  readonly p50DurationMs?: number;
  readonly p95DurationMs?: number;
  readonly maxDurationMs?: number;
  readonly durationBallooned?: boolean;
  readonly totalCostUsd: number;
}

export interface BenchmarkTaskResult {
  readonly taskSlug: string;
  readonly configName: string;
  readonly workItemId: string;
  readonly passed: boolean;
  readonly score: number;
  readonly durationMs: number;
  readonly costUsd: number;
  readonly rationale?: string;
  readonly error?: string;
}

export interface BenchmarkSuiteReport {
  readonly suiteSlug: string;
  readonly suiteName: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly variants: readonly BenchmarkVariantMetrics[];
  readonly results: readonly BenchmarkTaskResult[];
}

export interface BenchmarkRunner {
  runSuite(params: {
    readonly factory: CompiledFactory;
    readonly suite: CompiledBenchmarkSuite;
    readonly configNames?: readonly string[];
    readonly taskSlugs?: readonly string[];
  }): Promise<BenchmarkSuiteReport>;
}

export interface CuratedBenchmarkCandidate {
  readonly workItemId: string;
  readonly title: string;
  readonly prompt: string;
  readonly successCriteria: string;
  readonly tags: readonly string[];
  readonly startingRepoRefs: readonly StartingRepoRef[];
  readonly score?: number;
  readonly durationMs: number;
  readonly costUsd: number;
}

export interface CuratedBenchmarkResult {
  readonly suiteSlug: string;
  readonly suiteDir: string;
  readonly sampledCount: number;
  readonly selectedCount: number;
  readonly candidates: readonly CuratedBenchmarkCandidate[];
  readonly suiteFilePath: string;
  readonly taskFilePaths: readonly string[];
}

export interface BenchmarkCurator {
  curate(params: {
    readonly factory: CompiledFactory;
    readonly suiteSlug: string;
    readonly sampleSize?: number;
    readonly limit?: number;
    readonly outputDir?: string;
  }): Promise<CuratedBenchmarkResult>;
}

export interface SelfImprovementProposal {
  readonly id: string;
  readonly createdAt: string;
  readonly failedScoreIds: readonly string[];
  readonly summary: string;
  readonly targetFiles: readonly string[];
  readonly patchBranch?: string;
  readonly pullRequestUrl?: string;
  readonly status: "proposed" | "pr_opened" | "skipped";
}

export interface SelfImprovementLoop {
  collectFailedScores(params: {
    readonly scorerSlug?: string;
    readonly minFailures?: number;
  }): Promise<readonly ScoreRecord[]>;
  proposeImprovements(params: {
    readonly factory: CompiledFactory;
    readonly failedScores: readonly ScoreRecord[];
    readonly openPullRequest?: boolean;
  }): Promise<SelfImprovementProposal>;
}
