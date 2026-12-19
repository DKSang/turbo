import { randomUUID } from "node:crypto";
import type {
  CompiledFactory,
  CompiledWorker,
  ForgeRegistry,
  ForgeRepoCoordinate,
  ForgeType,
  HarnessDriver,
  HarnessRegistry,
  PreparedHookSession,
  RunnerLease,
  RunnerManager,
  RunStore,
  ScoreRecord,
  SelfImprovementLoop,
  SelfImprovementProposal,
} from "../contracts/index.js";

const FACTORY_EDITABLE_PATH_REGEX = /^(skills|stages|workers|runners)\/.+/;

export interface ImprovementWorkerInput {
  readonly factory: CompiledFactory;
  readonly failedScores: readonly ScoreRecord[];
  readonly lease: RunnerLease;
  readonly branchName: string;
  readonly prompt: string;
}

export interface ImprovementWorkerOutput {
  readonly summary: string;
  readonly targetFiles?: readonly string[];
}

export type ImprovementWorkerExecutor = (
  input: ImprovementWorkerInput,
) => Promise<ImprovementWorkerOutput>;

export interface DefaultSelfImprovementLoopOptions {
  readonly store: RunStore;
  readonly runners: RunnerManager;
  readonly forges?: ForgeRegistry;
  readonly harnesses?: HarnessRegistry;
  readonly workerExecutor?: ImprovementWorkerExecutor;
  readonly defaultDriver?: HarnessDriver;
  readonly defaultModel?: string;
  readonly baseBranch?: string;
  readonly idFactory?: () => string;
  readonly now?: () => Date;
}

function normalizeFactoryTargetPath(rawPath: string): string {
  return rawPath.trim().replace(/^"(.*)"$/, "$1").replaceAll("\\", "/");
}

function filterFactoryTargetFiles(paths: readonly string[]): readonly string[] {
  const unique = new Set<string>();
  for (const rawPath of paths) {
    const normalized = normalizeFactoryTargetPath(rawPath);
    if (FACTORY_EDITABLE_PATH_REGEX.test(normalized)) {
      unique.add(normalized);
    }
  }
  return [...unique].sort();
}

function parsePorcelainModifiedPaths(stdout: string): readonly string[] {
  const paths: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (line.length < 4) {
      continue;
    }
    const payload = line.slice(3).trim();
    const arrowIndex = payload.indexOf(" -> ");
    const target = arrowIndex >= 0 ? payload.slice(arrowIndex + 4) : payload;
    paths.push(target);
  }
  return paths;
}

function buildImprovementPrompt(
  factory: CompiledFactory,
  failedScores: readonly ScoreRecord[],
  branchName: string,
): string {
  const scoreDetails = failedScores
    .map(
      (score) =>
        `- id=${score.id} scorer=${score.scorerSlug} workItem=${score.workItemId} label=${score.label} score=${String(score.score)}\n  rationale: ${score.rationale}`,
    )
    .join("\n");

  return [
    `Analyze the following ${String(failedScores.length)} failed scorer evaluation(s) for factory "${factory.name}" and propose targeted improvements on branch "${branchName}".`,
    "Only modify Factory definition files under skills/**, stages/**, workers/**, or runners/**.",
    "",
    "Failed scores:",
    scoreDetails,
  ].join("\n");
}

function buildPullRequestBody(
  proposalId: string,
  summary: string,
  failedScores: readonly ScoreRecord[],
  targetFiles: readonly string[],
): string {
  const lines = [
    "## Why",
    `Automated self-improvement proposal \`${proposalId}\` addressing ${String(failedScores.length)} failed score(s).`,
    "",
    "## What changed",
    summary,
    "",
    "## Failed scores addressed",
    ...failedScores.map(
      (score) =>
        `- \`${score.id}\` (\`${score.scorerSlug}\`, label \`${score.label}\`, score \`${String(score.score)}\`): ${score.rationale}`,
    ),
  ];

  if (targetFiles.length > 0) {
    lines.push(
      "",
      "## Scope",
      ...targetFiles.map((filePath) => `- \`${filePath}\``),
    );
  }

  return lines.join("\n");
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

function resolveForgeCoordinate(
  factory: CompiledFactory,
  forges: ForgeRegistry,
): {
  readonly forge: ForgeType;
  readonly repo: ForgeRepoCoordinate;
  readonly baseBranch: string;
} {
  const candidate = factory.repositories.find(
    (entry) =>
      !entry.deferred &&
      (entry.codeForge === "github" || entry.codeForge === "azure-devops") &&
      forges.has(entry.codeForge),
  );
  if (candidate === undefined) {
    throw new Error(
      `No supported registered forge repository found for factory "${factory.name}".`,
    );
  }
  const forge = candidate.codeForge as ForgeType;
  return {
    forge,
    repo: {
      forge,
      owner: candidate.owner,
      repo: candidate.name,
      project: candidate.project,
      localPath: candidate.localPath,
    },
    baseBranch: candidate.defaultBranch ?? "main",
  };
}

/**
 * Collects failed scorer evaluations and proposes non-auto-merged Factory improvements in an isolated branch.
 */
export class DefaultSelfImprovementLoop implements SelfImprovementLoop {
  private readonly store: RunStore;
  private readonly runners: RunnerManager;
  private readonly forges?: ForgeRegistry;
  private readonly harnesses?: HarnessRegistry;
  private readonly workerExecutor?: ImprovementWorkerExecutor;
  private readonly defaultDriver: HarnessDriver;
  private readonly defaultModel?: string;
  private readonly baseBranch?: string;
  private readonly idFactory: () => string;
  private readonly now: () => Date;

  constructor(options: DefaultSelfImprovementLoopOptions) {
    this.store = options.store;
    this.runners = options.runners;
    this.forges = options.forges;
    this.harnesses = options.harnesses;
    this.workerExecutor = options.workerExecutor;
    this.defaultDriver = options.defaultDriver ?? "claude-code";
    this.defaultModel = options.defaultModel;
    this.baseBranch = options.baseBranch;
    this.idFactory = options.idFactory ?? (() => randomUUID());
    this.now = options.now ?? (() => new Date());
  }

  async collectFailedScores(params: {
    readonly scorerSlug?: string;
    readonly minFailures?: number;
  }): Promise<readonly ScoreRecord[]> {
    const threshold = params.minFailures ?? 1;
    if (!Number.isInteger(threshold) || threshold < 1) {
      throw new Error(
        `Invalid minFailures ${String(params.minFailures)}: expected an integer >= 1.`,
      );
    }
    const failed = await this.store.listScores({
      scorerSlug: params.scorerSlug,
      passed: false,
    });
    return failed.length >= threshold ? failed : [];
  }

  async proposeImprovements(params: {
    readonly factory: CompiledFactory;
    readonly failedScores: readonly ScoreRecord[];
    readonly openPullRequest?: boolean;
  }): Promise<SelfImprovementProposal> {
    const { factory, failedScores, openPullRequest } = params;
    const id = this.idFactory();
    const createdAt = this.now().toISOString();

    if (failedScores.length === 0) {
      return {
        id,
        createdAt,
        failedScoreIds: [],
        summary: "No failed scores provided; skipped self-improvement pass.",
        targetFiles: [],
        status: "skipped",
      };
    }

    const runner = Object.values(factory.runners)[0];
    if (runner === undefined) {
      throw new Error(
        `Factory "${factory.name}" has no runners configured for self-improvement.`,
      );
    }

    const patchBranch = `factory/self-improve-${id}`;
    const requiredRepos = factory.repositories.filter((repo) => !repo.deferred);
    const lease = await this.runners.acquire({
      factory,
      runner,
      workItemId: `self-improve-${id}`,
      requiredRepos,
      branchName: patchBranch,
    });

    try {
      const prompt = buildImprovementPrompt(factory, failedScores, patchBranch);
      const output = await this.runImprovementWorker({
        factory,
        failedScores,
        lease,
        branchName: patchBranch,
        prompt,
      });

      const statusResult = await lease.exec("git status --porcelain", {
        cwd: lease.repos[0]?.checkoutPath ?? lease.workDir,
      });
      const gitModified =
        statusResult.exitCode === 0
          ? parsePorcelainModifiedPaths(statusResult.stdout)
          : [];
      const targetFiles = filterFactoryTargetFiles([
        ...(output.targetFiles ?? []),
        ...gitModified,
      ]);

      const failedScoreIds = failedScores.map((score) => score.id);

      if (openPullRequest === true) {
        if (this.forges === undefined) {
          throw new Error(
            "ForgeRegistry is required when openPullRequest is true.",
          );
        }
        const target = resolveForgeCoordinate(factory, this.forges);
        const adapter = this.forges.get(target.forge);
        const checkoutDir = lease.repos[0]?.checkoutPath ?? lease.workDir;
        await adapter.pushBranch({
          repo: target.repo,
          checkoutDir,
          branch: patchBranch,
        });
        const prInfo = await adapter.openOrUpdatePullRequest({
          repo: target.repo,
          headBranch: patchBranch,
          baseBranch: this.baseBranch ?? target.baseBranch,
          title: `chore(factory): self-improve ${factory.name} (${id.slice(0, 8)})`,
          body: buildPullRequestBody(
            id,
            output.summary,
            failedScores,
            targetFiles,
          ),
          draft: false,
        });
        return {
          id,
          createdAt,
          failedScoreIds,
          summary: output.summary,
          targetFiles,
          patchBranch,
          pullRequestUrl: prInfo.url,
          status: "pr_opened",
        };
      }

      return {
        id,
        createdAt,
        failedScoreIds,
        summary: output.summary,
        targetFiles,
        patchBranch,
        status: "proposed",
      };
    } finally {
      await lease.dispose();
    }
  }

  private async runImprovementWorker(
    input: ImprovementWorkerInput,
  ): Promise<ImprovementWorkerOutput> {
    if (this.workerExecutor !== undefined) {
      return this.workerExecutor(input);
    }
    if (this.harnesses === undefined) {
      throw new Error(
        "SelfImprovementLoop requires either a workerExecutor or a HarnessRegistry.",
      );
    }

    const sessionId = this.idFactory();
    const hooks = createEmptyHookSession(sessionId, input.branchName);
    const worker: CompiledWorker = {
      name: "self-improver",
      description: "Factory self-improvement analyst",
      workerRole: "custom",
      spawnableBy: [],
      model: this.defaultModel,
      runner: input.lease.runner.name,
      secrets: [],
      mcpServers: {},
      requiredRepos: [],
      hooks: [],
      prompt:
        "Propose minimal edits to skills/**, stages/**, workers/**, or runners/** addressing the cited failed scores.",
      skillPaths: [],
    };
    const result = await this.harnesses
      .get(this.defaultDriver)
      .runTurn({
        sessionId,
        workItemId: input.branchName,
        worker,
        prompt: input.prompt,
        systemPrompt: worker.prompt,
        lease: input.lease,
        hooks,
        model: this.defaultModel,
      });
    if (!result.success) {
      throw new Error(
        result.error ?? "Self-improvement worker turn failed.",
      );
    }
    return {
      summary: result.outputText,
    };
  }
}

/**
 * Creates a `DefaultSelfImprovementLoop` instance.
 */
export function createSelfImprovementLoop(
  options: DefaultSelfImprovementLoopOptions,
): SelfImprovementLoop {
  return new DefaultSelfImprovementLoop(options);
}
