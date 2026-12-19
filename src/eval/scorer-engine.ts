import { createHash, randomUUID } from "node:crypto";
import type {
  CompiledFactory,
  CompiledScorer,
  CompiledWorker,
  HarnessDriver,
  HarnessRegistry,
  HookEngine,
  PreparedHookSession,
  RunEvent,
  RunnerManager,
  RunStore,
  ScoreRecord,
  ScorerEngine,
  ScorerLabel,
  WorkerRunRecord,
  WorkItemRecord,
} from "../contracts/index.js";
import {
  formatRunTraceExcerpts,
  loadRunTraceExcerpts,
  type RunTraceExcerpt,
} from "./traces.js";

export interface ScorerJudgeInput {
  readonly factory: CompiledFactory;
  readonly scorer: CompiledScorer;
  readonly workItem: WorkItemRecord;
  readonly runs: readonly WorkerRunRecord[];
  readonly events: readonly RunEvent[];
  readonly prompt: string;
  readonly model?: string;
}

export interface ScorerJudgeOutput {
  readonly rawText: string;
  readonly model?: string;
  readonly durationMs?: number;
}

export type ScorerJudgeExecutor = (
  input: ScorerJudgeInput,
) => Promise<ScorerJudgeOutput>;

export interface DefaultScorerEngineOptions {
  readonly store: RunStore;
  readonly judge?: ScorerJudgeExecutor;
  readonly harnesses?: HarnessRegistry;
  readonly runners?: RunnerManager;
  readonly hooks?: HookEngine;
  readonly defaultDriver?: HarnessDriver;
  readonly defaultModel?: string;
  readonly idFactory?: () => string;
  readonly now?: () => Date;
}

export interface ParsedScorerVerdict {
  readonly label: string;
  readonly rationale: string;
}

/**
 * Computes a deterministic uniform sample bucket in `[0, 1)` for a work item and scorer pair.
 */
export function computeDeterministicSampleBucket(
  workItemId: string,
  scorerSlug: string,
): number {
  const digest = createHash("sha256")
    .update(`${workItemId}:${scorerSlug}`, "utf8")
    .digest();
  const value = digest.readUInt32BE(0);
  return value / 0x100000000;
}

/**
 * Determines whether a scorer should sample a given work item for a rate in `[0, 1]`.
 */
export function shouldSampleScorer(
  samplingRate: number,
  workItemId: string,
  scorerSlug: string,
): boolean {
  if (!Number.isFinite(samplingRate) || samplingRate < 0 || samplingRate > 1) {
    throw new Error(
      `Invalid samplingRate ${String(samplingRate)} for scorer "${scorerSlug}": expected a number in [0, 1].`,
    );
  }
  if (samplingRate === 0) {
    return false;
  }
  if (samplingRate === 1) {
    return true;
  }
  return computeDeterministicSampleBucket(workItemId, scorerSlug) < samplingRate;
}

/**
 * Checks whether a scorer's target selector matches the supplied work item, runs, and events.
 */
export function isScorerEligible(
  scorer: CompiledScorer,
  workItem: WorkItemRecord,
  runs: readonly WorkerRunRecord[],
  events: readonly RunEvent[],
): boolean {
  switch (scorer.target.kind) {
    case "workers": {
      const targetWorkers = scorer.target.workers;
      return runs.some((run) => targetWorkers.includes(run.workerName));
    }
    case "stages": {
      const targetStages = scorer.target.stages;
      return (
        runs.some(
          (run) =>
            run.stageName !== undefined && targetStages.includes(run.stageName),
        ) ||
        events.some(
          (event) =>
            event.stageName !== undefined &&
            targetStages.includes(event.stageName),
        )
      );
    }
    case "task": {
      return workItem.status === "completed";
    }
  }
}

function unwrapJsonPayload(rawText: string): string {
  const trimmed = rawText.trim();
  const fenceMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  if (fenceMatch !== null) {
    const inner = fenceMatch[1];
    if (inner !== undefined) {
      return inner.trim();
    }
  }
  return trimmed;
}

/**
 * Parses and strictly validates a structured classification verdict JSON payload.
 */
export function parseScorerVerdict(
  rawText: string,
  scorerSlug: string,
): ParsedScorerVerdict {
  const candidate = unwrapJsonPayload(rawText);
  if (candidate.length === 0) {
    throw new Error(`Scorer "${scorerSlug}" judge returned an empty verdict.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Scorer "${scorerSlug}" judge returned malformed JSON verdict: ${detail}`,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(
      `Scorer "${scorerSlug}" judge verdict must be a JSON object.`,
    );
  }
  const record = parsed as Record<string, unknown>;
  const label = record.label;
  const rationale = record.rationale;
  if (typeof label !== "string" || label.trim().length === 0) {
    throw new Error(
      `Scorer "${scorerSlug}" judge verdict must include a non-empty string "label".`,
    );
  }
  if (typeof rationale !== "string") {
    throw new Error(
      `Scorer "${scorerSlug}" judge verdict must include a string "rationale".`,
    );
  }
  return { label, rationale };
}

function matchScorerLabel(
  scorer: CompiledScorer,
  labelValue: string,
): ScorerLabel {
  const matched = scorer.labels.find((entry) => entry.value === labelValue);
  if (matched === undefined) {
    const allowed = scorer.labels.map((entry) => entry.value).join(", ");
    throw new Error(
      `Scorer "${scorer.slug}" judge returned unknown label "${labelValue}". Allowed labels: ${allowed}.`,
    );
  }
  return matched;
}

function buildScorerPrompt(
  scorer: CompiledScorer,
  workItem: WorkItemRecord,
  runs: readonly WorkerRunRecord[],
  events: readonly RunEvent[],
  traces: readonly RunTraceExcerpt[],
): string {
  const labelsBlock = scorer.labels
    .map((entry) => {
      const desc = entry.description ? ` - ${entry.description}` : "";
      return `- "${entry.value}" (score: ${String(entry.score)})${desc}`;
    })
    .join("\n");

  const runsSummary = runs.map((run) => ({
    runId: run.runId,
    workerName: run.workerName,
    stageName: run.stageName,
    status: run.status,
    model: run.model,
    error: run.error,
  }));

  const eventsSummary = events.map((event) => ({
    type: event.type,
    stageName: event.stageName,
    workerName: event.workerName,
    timestamp: event.timestamp,
    payload: event.payload,
  }));

  const sections = [
    `Scorer: ${scorer.name} (${scorer.slug})`,
    "",
    "Rubric:",
    scorer.rubric,
    "",
    "Allowed classification labels:",
    labelsBlock,
    "",
    "Work item:",
    JSON.stringify(
      {
        id: workItem.id,
        title: workItem.title,
        status: workItem.status,
        prompt: workItem.prompt,
        error: workItem.error,
        context: workItem.context,
        artifacts: workItem.artifacts,
      },
      null,
      2,
    ),
    "",
    "Worker runs:",
    JSON.stringify(runsSummary, null, 2),
    "",
    "Events:",
    JSON.stringify(eventsSummary, null, 2),
  ];

  if (traces.length > 0) {
    sections.push("", "Run transcripts and diffs:", formatRunTraceExcerpts(traces));
  }

  sections.push(
    "",
    'Respond with strictly one JSON object: {"label":"<allowed label>","rationale":"<concise rationale>"}',
  );

  return sections.join("\n");
}

function createEmptyHookSession(
  sessionId: string,
  workItemId: string,
): PreparedHookSession {
  return {
    sessionId,
    workItemId,
    sources: [],
    async evaluate() {
      return {
        decision: "allow",
        strict: false,
        durationMs: 0,
      };
    },
    async loadDeferred() {},
    getReport() {
      return {
        sessionId,
        workItemId,
        loadedSources: [],
        totalInvocations: 0,
        denials: [],
        failures: [],
      };
    },
    async dispose() {},
  };
}

function findMatchingRunId(
  scorer: CompiledScorer,
  runs: readonly WorkerRunRecord[],
): string | undefined {
  if (scorer.target.kind !== "workers") {
    return undefined;
  }
  const targetWorkers = scorer.target.workers;
  return runs.find((run) => targetWorkers.includes(run.workerName))?.runId;
}

function findMatchingStageName(
  scorer: CompiledScorer,
  runs: readonly WorkerRunRecord[],
  events: readonly RunEvent[],
): string | undefined {
  if (scorer.target.kind !== "stages") {
    return undefined;
  }
  const targetStages = scorer.target.stages;
  const runMatch = runs.find(
    (run) =>
      run.stageName !== undefined && targetStages.includes(run.stageName),
  )?.stageName;
  if (runMatch !== undefined) {
    return runMatch;
  }
  return events.find(
    (event) =>
      event.stageName !== undefined && targetStages.includes(event.stageName),
  )?.stageName;
}

/**
 * Evaluates Open Factory Spec v0.2.0 classification scorers against recorded work items.
 */
export class DefaultScorerEngine implements ScorerEngine {
  private readonly store: RunStore;
  private readonly judge?: ScorerJudgeExecutor;
  private readonly harnesses?: HarnessRegistry;
  private readonly runners?: RunnerManager;
  private readonly hooks?: HookEngine;
  private readonly defaultDriver: HarnessDriver;
  private readonly defaultModel?: string;
  private readonly idFactory: () => string;
  private readonly now: () => Date;

  constructor(options: DefaultScorerEngineOptions) {
    this.store = options.store;
    this.judge = options.judge;
    this.harnesses = options.harnesses;
    this.runners = options.runners;
    this.hooks = options.hooks;
    this.defaultDriver = options.defaultDriver ?? "claude-code";
    this.defaultModel = options.defaultModel;
    this.idFactory = options.idFactory ?? (() => randomUUID());
    this.now = options.now ?? (() => new Date());
  }

  async evaluate(params: {
    readonly factory: CompiledFactory;
    readonly scorer: CompiledScorer;
    readonly workItem: WorkItemRecord;
    readonly runs: readonly WorkerRunRecord[];
    readonly events: readonly RunEvent[];
  }): Promise<ScoreRecord> {
    const { factory, scorer, workItem, runs, events } = params;
    if (scorer.rubric.trim().length === 0) {
      throw new Error(`Scorer "${scorer.slug}" has an empty rubric.`);
    }
    if (scorer.labels.length < 2) {
      throw new Error(
        `Scorer "${scorer.slug}" must define at least 2 classification labels.`,
      );
    }
    if (
      !Number.isFinite(scorer.samplingRate) ||
      scorer.samplingRate < 0 ||
      scorer.samplingRate > 1
    ) {
      throw new Error(
        `Invalid samplingRate ${String(scorer.samplingRate)} for scorer "${scorer.slug}": expected a number in [0, 1].`,
      );
    }
    if (!isScorerEligible(scorer, workItem, runs, events)) {
      throw new Error(
        `Scorer "${scorer.slug}" is not eligible for work item "${workItem.id}".`,
      );
    }

    const traces = await loadRunTraceExcerpts(this.store, workItem.id, runs);
    const prompt = buildScorerPrompt(scorer, workItem, runs, events, traces);
    const model = scorer.model ?? this.defaultModel;
    const startedAtMs = this.now().getTime();
    const judgeOutput = await this.invokeJudge({
      factory,
      scorer,
      workItem,
      runs,
      events,
      prompt,
      model,
    });
    const measuredDurationMs =
      judgeOutput.durationMs ?? Math.max(0, this.now().getTime() - startedAtMs);

    const verdict = parseScorerVerdict(judgeOutput.rawText, scorer.slug);
    const matchedLabel = matchScorerLabel(scorer, verdict.label);
    const passed = matchedLabel.score >= scorer.passingScore;

    const record: ScoreRecord = {
      id: this.idFactory(),
      scorerSlug: scorer.slug,
      scorerName: scorer.name,
      workItemId: workItem.id,
      workerRunId: findMatchingRunId(scorer, runs),
      stageName: findMatchingStageName(scorer, runs, events),
      label: matchedLabel.value,
      score: matchedLabel.score,
      passed,
      rationale: verdict.rationale,
      model: judgeOutput.model ?? model,
      durationMs: measuredDurationMs,
      createdAt: this.now().toISOString(),
    };

    await this.store.recordScore(record);
    return record;
  }

  async evaluateEligible(params: {
    readonly factory: CompiledFactory;
    readonly workItem: WorkItemRecord;
  }): Promise<readonly ScoreRecord[]> {
    const { factory, workItem } = params;
    const runs = await this.store.listWorkerRuns(workItem.id);
    const events = await this.store.listEvents(workItem.id);
    const results: ScoreRecord[] = [];

    for (const scorer of Object.values(factory.scorers)) {
      if (!isScorerEligible(scorer, workItem, runs, events)) {
        continue;
      }
      if (!shouldSampleScorer(scorer.samplingRate, workItem.id, scorer.slug)) {
        continue;
      }
      const record = await this.evaluate({
        factory,
        scorer,
        workItem,
        runs,
        events,
      });
      results.push(record);
    }

    return results;
  }

  private async invokeJudge(input: ScorerJudgeInput): Promise<ScorerJudgeOutput> {
    if (this.judge !== undefined) {
      return this.judge(input);
    }
    if (this.harnesses === undefined || this.runners === undefined) {
      throw new Error(
        `ScorerEngine has no judge executor or harness/runner configured for scorer "${input.scorer.slug}".`,
      );
    }

    const runnerName = input.scorer.runner;
    const runner =
      runnerName !== undefined
        ? input.factory.runners[runnerName]
        : Object.values(input.factory.runners)[0];
    if (runner === undefined) {
      throw new Error(
        `Scorer "${input.scorer.slug}" cannot resolve runner "${runnerName ?? "<default>"}".`,
      );
    }

    const requiredHookRepos =
      this.hooks !== undefined
        ? input.factory.repositories.filter(
            (repo) =>
              !repo.deferred &&
              input.factory.hooks.some(
                (h) =>
                  !h.allowDeferred &&
                  h.repository !== undefined &&
                  h.repository.owner === repo.owner &&
                  h.repository.name === repo.name &&
                  (h.repository.codeForge === undefined ||
                    h.repository.codeForge === repo.codeForge),
              ),
          )
        : [];

    const lease = await this.runners.acquire({
      factory: input.factory,
      runner,
      workItemId: `score-${input.workItem.id}-${input.scorer.slug}`,
      requiredRepos: requiredHookRepos,
    });

    let hookSession: PreparedHookSession | undefined;
    try {
      const sessionId = this.idFactory();
      const worker: CompiledWorker = {
        name: `scorer:${input.scorer.slug}`,
        description: input.scorer.description,
        workerRole: "custom",
        spawnableBy: [],
        model: input.model,
        runner: runner.name,
        secrets: input.scorer.secrets,
        mcpServers: input.scorer.mcpServers,
        requiredRepos: [],
        hooks: [],
        prompt: input.scorer.rubric,
        skillPaths: [],
      };
      const hooks =
        this.hooks !== undefined
          ? (hookSession = await this.hooks.prepare({
              factory: input.factory,
              worker,
              workItemId: input.workItem.id,
              sessionId,
              workspaceDir: lease.workDir,
              preparedRepos: lease.repos,
            }))
          : createEmptyHookSession(sessionId, input.workItem.id);
      const turnResult = await this.harnesses
        .get(this.defaultDriver)
        .runTurn({
          sessionId,
          workItemId: input.workItem.id,
          worker,
          prompt: input.prompt,
          systemPrompt:
            'You are a strict rubric evaluator. Return only one JSON object matching {"label":"...","rationale":"..."}.',
          lease,
          hooks,
          model: input.model,
        });
      if (!turnResult.success) {
        throw new Error(
          turnResult.error ??
            `Scorer "${input.scorer.slug}" harness evaluation failed.`,
        );
      }
      return {
        rawText: turnResult.outputText,
        model: input.model,
        durationMs: turnResult.durationMs,
      };
    } finally {
      try {
        if (hookSession !== undefined) {
          await hookSession.dispose();
        }
      } finally {
        await lease.dispose();
      }
    }
  }
}

/**
 * Creates a `DefaultScorerEngine` instance.
 */
export function createScorerEngine(
  options: DefaultScorerEngineOptions,
): ScorerEngine {
  return new DefaultScorerEngine(options);
}
