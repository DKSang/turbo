import type { MergeGatePolicy } from "./compiled.js";

export type ForgeType = "github" | "azure-devops" | "gitlab";

export interface ForgeRepoCoordinate {
  readonly forge: ForgeType;
  readonly owner: string;
  readonly repo: string;
  readonly project?: string;
  readonly localPath?: string;
}

export interface PullRequestSpec {
  readonly repo: ForgeRepoCoordinate;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly title: string;
  readonly body: string;
  readonly draft?: boolean;
  readonly labels?: readonly string[];
}

export type PullRequestState = "open" | "closed" | "merged";

export interface PullRequestInfo {
  readonly id: string | number;
  readonly number: number;
  readonly url: string;
  readonly title: string;
  readonly state: PullRequestState;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly headSha: string;
  readonly mergeable?: boolean;
  readonly checksStatus?: "pending" | "passing" | "failing" | "unknown";
  readonly updatedAt?: string;
}

export interface PushBranchParams {
  readonly repo: ForgeRepoCoordinate;
  readonly checkoutDir: string;
  readonly branch: string;
  readonly force?: boolean;
}

export interface PostCommentParams {
  readonly repo: ForgeRepoCoordinate;
  readonly prNumber: number;
  readonly body: string;
}

export type MergeMethod = "merge" | "squash" | "rebase";

export interface MergePullRequestParams {
  readonly repo: ForgeRepoCoordinate;
  readonly prNumber: number;
  readonly mergeMethod?: MergeMethod;
  readonly commitTitle?: string;
}

export interface BranchHealthInfo {
  readonly branch: string;
  readonly headSha: string;
  readonly status: "passing" | "failing" | "pending" | "unknown";
  readonly failingChecks?: readonly string[];
}

export type MergeGateDecision =
  | "auto_merge"
  | "require_human_review"
  | "block_checks_failing"
  | "block_base_unhealthy"
  | "block_conflict";

export interface MergeGateEvaluationResult {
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
}

export interface MergeGateEvaluateParams {
  readonly policy: MergeGatePolicy;
  readonly repo: ForgeRepoCoordinate;
  readonly prNumber: number;
  readonly checkoutDir?: string;
  readonly executeMerge?: boolean;
}

export interface MergeGateEvaluator {
  evaluateAndMaybeMerge(
    params: MergeGateEvaluateParams,
  ): Promise<MergeGateEvaluationResult>;
}

export interface ForgeAdapter {
  readonly forge: ForgeType;
  pushBranch(params: PushBranchParams): Promise<{
    readonly pushed: boolean;
    readonly commitSha: string;
  }>;
  openOrUpdatePullRequest(spec: PullRequestSpec): Promise<PullRequestInfo>;
  getPullRequest(repo: ForgeRepoCoordinate, prNumber: number): Promise<PullRequestInfo>;
  getBranchHealth?(
    repo: ForgeRepoCoordinate,
    branch: string,
  ): Promise<BranchHealthInfo>;
  postComment(params: PostCommentParams): Promise<{
    readonly commentId: string;
    readonly url?: string;
  }>;
  mergePullRequest(params: MergePullRequestParams): Promise<{
    readonly merged: boolean;
    readonly sha?: string;
  }>;
}

export interface ForgeRegistry {
  get(forge: ForgeType): ForgeAdapter;
  has(forge: ForgeType): boolean;
}
