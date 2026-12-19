export type ForgeType = "github" | "azure-devops";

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

export interface ForgeAdapter {
  readonly forge: ForgeType;
  pushBranch(params: PushBranchParams): Promise<{
    readonly pushed: boolean;
    readonly commitSha: string;
  }>;
  openOrUpdatePullRequest(spec: PullRequestSpec): Promise<PullRequestInfo>;
  getPullRequest(repo: ForgeRepoCoordinate, prNumber: number): Promise<PullRequestInfo>;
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
