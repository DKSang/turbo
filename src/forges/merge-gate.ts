import { exec } from "node:child_process";
import type {
  ForgeRepoCoordinate,
  MergeGateDecision,
  MergeGateEvaluateParams,
  MergeGateEvaluationResult,
  MergeGateEvaluator,
  MergeGatePolicy,
} from "../contracts/index.js";
import {
  type GitCommandResult,
  type GitCommandRunner,
  defaultGitRunner,
} from "./shared.js";
import type { ForgeRegistry } from "../contracts/index.js";

export type ShellCommandRunner = (
  command: string,
  cwd: string,
) => Promise<GitCommandResult>;

export interface DiffSummary {
  readonly changedFiles: readonly string[];
  readonly changedLines: number;
}

export interface MergeGateEvaluatorOptions {
  readonly forgeRegistry: ForgeRegistry;
  readonly gitRunner?: GitCommandRunner;
  readonly commandRunner?: ShellCommandRunner;
  readonly diffProvider?: (
    repo: ForgeRepoCoordinate,
    prNumber: number,
  ) => Promise<DiffSummary>;
}

function defaultShellRunner(command: string, cwd: string): Promise<GitCommandResult> {
  return new Promise((resolve) => {
    exec(
      command,
      { cwd, encoding: "utf8", maxBuffer: 10 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ stdout, stderr, exitCode: 0 });
          return;
        }
        const maybeCode = (error as { code?: unknown }).code;
        const exitCode = typeof maybeCode === "number" ? maybeCode : 1;
        resolve({
          stdout: typeof stdout === "string" ? stdout : "",
          stderr: typeof stderr === "string" ? stderr : error.message,
          exitCode,
        });
      },
    );
  });
}

function normalizePosixPath(filePath: string): string {
  let normalized = filePath.replaceAll("\\", "/");
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  while (normalized.startsWith("/")) {
    normalized = normalized.slice(1);
  }
  return normalized;
}

function globToRegExp(pattern: string): RegExp {
  const normalized = normalizePosixPath(pattern);
  let regex = "^";
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 3;
          continue;
        }
        regex += ".*";
        i += 2;
        continue;
      }
      regex += "[^/]*";
      i += 1;
      continue;
    }
    if (ch === "?") {
      regex += "[^/]";
      i += 1;
      continue;
    }
    if (ch !== undefined && /[.+^${}()|[\]\\]/.test(ch)) {
      regex += `\\${ch}`;
      i += 1;
      continue;
    }
    regex += ch ?? "";
    i += 1;
  }
  regex += "$";
  return new RegExp(regex);
}

export function matchesSensitiveGlob(filePath: string, pattern: string): boolean {
  return globToRegExp(pattern).test(normalizePosixPath(filePath));
}

function normalizeRenamedPath(rawPath: string): string {
  const braceMatch = /^(.*)\{[^}]*=>\s*([^}]*)\}(.*)$/.exec(rawPath);
  if (braceMatch !== null) {
    const joined = [braceMatch[1] ?? "", braceMatch[2] ?? "", braceMatch[3] ?? ""].join("");
    return joined.replaceAll("/" + "/", "/");
  }
  const arrowParts = rawPath.split(" => ");
  if (arrowParts.length === 2) {
    const target = arrowParts[1];
    if (target !== undefined && target.trim().length > 0) {
      return target.trim();
    }
  }
  return rawPath;
}

function parseGitNumstat(output: string): DiffSummary {
  const changedFiles: string[] = [];
  let changedLines = 0;
  const lines = output.split(/\r?\n/);
  for (const line of lines) {
    if (line.trim().length === 0) {
      continue;
    }
    const parts = line.split("\t");
    if (parts.length < 3) {
      continue;
    }
    const addedRaw = parts[0]?.trim() ?? "0";
    const deletedRaw = parts[1]?.trim() ?? "0";
    const rawFile = parts.slice(2).join("\t").trim();
    if (rawFile.length === 0) {
      continue;
    }
    changedFiles.push(normalizePosixPath(normalizeRenamedPath(rawFile)));
    const added = addedRaw === "-" ? 0 : Number.parseInt(addedRaw, 10);
    const deleted = deletedRaw === "-" ? 0 : Number.parseInt(deletedRaw, 10);
    if (Number.isFinite(added) && added > 0) {
      changedLines += added;
    }
    if (Number.isFinite(deleted) && deleted > 0) {
      changedLines += deleted;
    }
  }
  return { changedFiles, changedLines };
}

function findSensitiveMatches(
  changedFiles: readonly string[],
  sensitiveGlobs: readonly string[],
): string[] {
  const matches: string[] = [];
  for (const filePath of changedFiles) {
    if (sensitiveGlobs.some((glob) => matchesSensitiveGlob(filePath, glob))) {
      matches.push(filePath);
    }
  }
  return matches;
}

function baseResult(params: {
  readonly decision: MergeGateDecision;
  readonly approvedForAutoMerge: boolean;
  readonly reasons: readonly string[];
  readonly changedFiles: readonly string[];
  readonly changedLines: number;
  readonly sensitiveMatches: readonly string[];
  readonly prChecksStatus: "pending" | "passing" | "failing" | "unknown";
  readonly baseBranchStatus: "pending" | "passing" | "failing" | "unknown";
  readonly rebased: boolean;
  readonly verified: boolean;
  readonly merged: boolean;
  readonly mergeSha?: string;
}): MergeGateEvaluationResult {
  return {
    decision: params.decision,
    approvedForAutoMerge: params.approvedForAutoMerge,
    reasons: params.reasons,
    changedFiles: params.changedFiles,
    changedLines: params.changedLines,
    sensitiveMatches: params.sensitiveMatches,
    prChecksStatus: params.prChecksStatus,
    baseBranchStatus: params.baseBranchStatus,
    rebased: params.rebased,
    verified: params.verified,
    merged: params.merged,
    ...(params.mergeSha !== undefined ? { mergeSha: params.mergeSha } : {}),
  };
}

/**
 * Evaluates a MergeGatePolicy against a pull request's diff, sensitive globs,
 * check status, base branch health, and optional auto-rebase verification before merging.
 */
export class DefaultMergeGateEvaluator implements MergeGateEvaluator {
  private readonly forgeRegistry: ForgeRegistry;
  private readonly gitRunner: GitCommandRunner;
  private readonly commandRunner: ShellCommandRunner;
  private readonly diffProvider?: (
    repo: ForgeRepoCoordinate,
    prNumber: number,
  ) => Promise<DiffSummary>;

  constructor(options: MergeGateEvaluatorOptions) {
    this.forgeRegistry = options.forgeRegistry;
    this.gitRunner = options.gitRunner ?? defaultGitRunner;
    this.commandRunner = options.commandRunner ?? defaultShellRunner;
    if (options.diffProvider !== undefined) {
      this.diffProvider = options.diffProvider;
    }
  }

  async evaluateAndMaybeMerge(
    params: MergeGateEvaluateParams,
  ): Promise<MergeGateEvaluationResult> {
    const { policy, repo, prNumber, checkoutDir, executeMerge } = params;
    const forge = this.forgeRegistry.get(repo.forge);
    const pr = await forge.getPullRequest(repo, prNumber);
    const prChecksStatus = pr.checksStatus ?? "unknown";

    if (!policy.enabled) {
      return baseResult({
        decision: "require_human_review",
        approvedForAutoMerge: false,
        reasons: ["Merge gate policy is disabled."],
        changedFiles: [],
        changedLines: 0,
        sensitiveMatches: [],
        prChecksStatus,
        baseBranchStatus: "unknown",
        rebased: false,
        verified: false,
        merged: false,
      });
    }

    let baseBranchStatus: "pending" | "passing" | "failing" | "unknown" = "unknown";
    let baseFailingChecks: readonly string[] = [];
    if (policy.requireBaseBranchHealthy && forge.getBranchHealth !== undefined) {
      const health = await forge.getBranchHealth(repo, pr.baseBranch);
      baseBranchStatus = health.status;
      baseFailingChecks = health.failingChecks ?? [];
    }

    let rebased = false;
    let verified = false;

    if (policy.autoRebase && checkoutDir !== undefined && pr.mergeable === false) {
      const fetchRes = await this.gitRunner(
        ["fetch", "origin", pr.baseBranch],
        checkoutDir,
      );
      if (fetchRes.exitCode !== 0) {
        return baseResult({
          decision: "block_conflict",
          approvedForAutoMerge: false,
          reasons: [
            `Auto-rebase failed during git fetch origin ${pr.baseBranch}: ${(fetchRes.stderr || fetchRes.stdout).trim()}`,
          ],
          changedFiles: [],
          changedLines: 0,
          sensitiveMatches: [],
          prChecksStatus,
          baseBranchStatus,
          rebased: false,
          verified: false,
          merged: false,
        });
      }

      const rebaseRes = await this.gitRunner(
        ["rebase", `origin/${pr.baseBranch}`],
        checkoutDir,
      );
      if (rebaseRes.exitCode !== 0) {
        await this.gitRunner(["rebase", "--abort"], checkoutDir);
        return baseResult({
          decision: "block_conflict",
          approvedForAutoMerge: false,
          reasons: [
            `Auto-rebase conflicted against origin/${pr.baseBranch}: ${(rebaseRes.stderr || rebaseRes.stdout).trim()}`,
          ],
          changedFiles: [],
          changedLines: 0,
          sensitiveMatches: [],
          prChecksStatus,
          baseBranchStatus,
          rebased: false,
          verified: false,
          merged: false,
        });
      }
      rebased = true;

      if (policy.verifyCommand !== undefined && policy.verifyCommand.trim().length > 0) {
        const verifyRes = await this.commandRunner(policy.verifyCommand, checkoutDir);
        if (verifyRes.exitCode !== 0) {
          return baseResult({
            decision: "block_checks_failing",
            approvedForAutoMerge: false,
            reasons: [
              `Post-rebase verifyCommand failed (exit ${verifyRes.exitCode}): ${(verifyRes.stderr || verifyRes.stdout).trim()}`,
            ],
            changedFiles: [],
            changedLines: 0,
            sensitiveMatches: [],
            prChecksStatus,
            baseBranchStatus,
            rebased: true,
            verified: false,
            merged: false,
          });
        }
        verified = true;
      }

      try {
        await forge.pushBranch({
          repo,
          checkoutDir,
          branch: pr.headBranch,
          force: false,
        });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return baseResult({
          decision: "block_conflict",
          approvedForAutoMerge: false,
          reasons: [`Post-rebase push failed: ${detail}`],
          changedFiles: [],
          changedLines: 0,
          sensitiveMatches: [],
          prChecksStatus,
          baseBranchStatus,
          rebased: true,
          verified,
          merged: false,
        });
      }
    }

    const diffOutcome = await this.resolveDiff(repo, prNumber, pr.baseBranch, checkoutDir);
    const { changedFiles, changedLines, diffError } = diffOutcome;
    const sensitiveMatches = findSensitiveMatches(changedFiles, policy.sensitiveGlobs);

    const decisionOutcome = this.classifyDecision({
      policy,
      prMergeable: pr.mergeable,
      prChecksStatus,
      baseBranchStatus,
      baseFailingChecks,
      changedLines,
      sensitiveMatches,
      rebased,
      diffError,
    });

    let merged = false;
    let mergeSha: string | undefined;
    if (decisionOutcome.approvedForAutoMerge && executeMerge !== false) {
      const mergeResult = await forge.mergePullRequest({
        repo,
        prNumber,
        ...(policy.mergeMethod !== undefined ? { mergeMethod: policy.mergeMethod } : {}),
      });
      merged = mergeResult.merged;
      mergeSha = mergeResult.sha;
    }

    return baseResult({
      decision: decisionOutcome.decision,
      approvedForAutoMerge: decisionOutcome.approvedForAutoMerge,
      reasons: decisionOutcome.reasons,
      changedFiles,
      changedLines,
      sensitiveMatches,
      prChecksStatus,
      baseBranchStatus,
      rebased,
      verified,
      merged,
      ...(mergeSha !== undefined ? { mergeSha } : {}),
    });
  }

  private async resolveDiff(
    repo: ForgeRepoCoordinate,
    prNumber: number,
    baseBranch: string,
    checkoutDir: string | undefined,
  ): Promise<{
    readonly changedFiles: readonly string[];
    readonly changedLines: number;
    readonly diffError?: string;
  }> {
    if (checkoutDir !== undefined) {
      let diffResult = await this.gitRunner(
        ["diff", "--numstat", `origin/${baseBranch}...HEAD`],
        checkoutDir,
      );
      if (diffResult.exitCode !== 0) {
        diffResult = await this.gitRunner(
          ["diff", "--numstat", `${baseBranch}...HEAD`],
          checkoutDir,
        );
      }
      if (diffResult.exitCode !== 0) {
        return {
          changedFiles: [],
          changedLines: 0,
          diffError: `Failed to compute git diff against ${baseBranch}: ${(diffResult.stderr || diffResult.stdout).trim()}`,
        };
      }
      const parsed = parseGitNumstat(diffResult.stdout);
      return {
        changedFiles: parsed.changedFiles,
        changedLines: parsed.changedLines,
      };
    }
    if (this.diffProvider !== undefined) {
      const parsed = await this.diffProvider(repo, prNumber);
      return {
        changedFiles: parsed.changedFiles,
        changedLines: parsed.changedLines,
      };
    }
    return {
      changedFiles: [],
      changedLines: 0,
    };
  }

  private classifyDecision(params: {
    readonly policy: MergeGatePolicy;
    readonly prMergeable: boolean | undefined;
    readonly prChecksStatus: "pending" | "passing" | "failing" | "unknown";
    readonly baseBranchStatus: "pending" | "passing" | "failing" | "unknown";
    readonly baseFailingChecks: readonly string[];
    readonly changedLines: number;
    readonly sensitiveMatches: readonly string[];
    readonly rebased: boolean;
    readonly diffError?: string;
  }): {
    readonly decision: MergeGateDecision;
    readonly approvedForAutoMerge: boolean;
    readonly reasons: readonly string[];
  } {
    const {
      policy,
      prMergeable,
      prChecksStatus,
      baseBranchStatus,
      baseFailingChecks,
      changedLines,
      sensitiveMatches,
      rebased,
      diffError,
    } = params;

    if (prMergeable === false && !rebased) {
      return {
        decision: "block_conflict",
        approvedForAutoMerge: false,
        reasons: ["Pull request has merge conflicts and was not auto-rebased."],
      };
    }

    if (policy.requireBaseBranchHealthy && baseBranchStatus !== "passing") {
      const detail =
        baseFailingChecks.length > 0
          ? ` (failing: ${baseFailingChecks.join(", ")})`
          : "";
      return {
        decision: "block_base_unhealthy",
        approvedForAutoMerge: false,
        reasons: [`Base branch health is "${baseBranchStatus}"${detail}.`],
      };
    }

    if (policy.requirePassingChecks && prChecksStatus !== "passing") {
      return {
        decision: "block_checks_failing",
        approvedForAutoMerge: false,
        reasons: [`Pull request checks status is "${prChecksStatus}".`],
      };
    }

    const reviewReasons: string[] = [];
    if (diffError !== undefined) {
      reviewReasons.push(diffError);
    }
    if (sensitiveMatches.length > 0) {
      reviewReasons.push(
        `Changed sensitive path(s): ${sensitiveMatches.join(", ")}.`,
      );
    }
    if (
      policy.maxChangedLines !== undefined &&
      changedLines > policy.maxChangedLines
    ) {
      reviewReasons.push(
        `Diff size (${changedLines} lines) exceeds maxChangedLines (${policy.maxChangedLines}).`,
      );
    }
    if (reviewReasons.length > 0) {
      return {
        decision: "require_human_review",
        approvedForAutoMerge: false,
        reasons: reviewReasons,
      };
    }

    return {
      decision: "auto_merge",
      approvedForAutoMerge: true,
      reasons: ["All merge gate checks passed and diff is low risk."],
    };
  }
}

export function createMergeGateEvaluator(
  options: MergeGateEvaluatorOptions,
): MergeGateEvaluator {
  return new DefaultMergeGateEvaluator(options);
}
