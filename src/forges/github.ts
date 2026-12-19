import type {
  BranchHealthInfo,
  ForgeAdapter,
  ForgeRepoCoordinate,
  MergePullRequestParams,
  PostCommentParams,
  PullRequestInfo,
  PullRequestSpec,
  PullRequestState,
  PushBranchParams,
} from "../contracts/index.js";
import {
  type FetchLike,
  ForgeError,
  type GitCommandRunner,
  assertForgeMatch,
  assertPositivePrNumber,
  defaultGitRunner,
  isRecord,
  normalizeBaseUrl,
  readArray,
  readBoolean,
  readNumber,
  readRecord,
  readString,
  requestJson,
  requireToken,
  runGitPush,
} from "./shared.js";

export interface GitHubForgeAdapterOptions {
  readonly apiBaseUrl?: string;
  readonly tokenProvider?: () => string | undefined;
  readonly fetchImpl?: FetchLike;
  readonly gitRunner?: GitCommandRunner;
  readonly allowForcePush?: boolean;
}

const DEFAULT_GITHUB_API_BASE_URL = "https://api.github.com";
const FAILING_CHECK_CONCLUSIONS = new Set([
  "failure",
  "timed_out",
  "cancelled",
  "action_required",
  "startup_failure",
]);
const PASSING_CHECK_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);

/**
 * GitHub REST API forge adapter supporting safe branch pushes, pull request
 * creation and idempotent updates, labels, status checks, and issue comments.
 */
export class GitHubForgeAdapter implements ForgeAdapter {
  readonly forge = "github" as const;

  private readonly apiBaseUrl: string;
  private readonly tokenProvider?: () => string | undefined;
  private readonly fetchImpl: FetchLike;
  private readonly gitRunner: GitCommandRunner;
  private readonly allowForcePush: boolean;

  constructor(options: GitHubForgeAdapterOptions = {}) {
    this.apiBaseUrl = normalizeBaseUrl(
      this.forge,
      options.apiBaseUrl ?? DEFAULT_GITHUB_API_BASE_URL,
    );
    if (options.tokenProvider !== undefined) {
      this.tokenProvider = options.tokenProvider;
    }
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.gitRunner = options.gitRunner ?? defaultGitRunner;
    this.allowForcePush = options.allowForcePush === true;
  }

  async pushBranch(
    params: PushBranchParams,
  ): Promise<{ readonly pushed: boolean; readonly commitSha: string }> {
    const token = this.getOptionalTokenForRedaction();
    return runGitPush(this.forge, params, {
      allowForcePush: this.allowForcePush,
      gitRunner: this.gitRunner,
      secrets: [token],
    });
  }

  async openOrUpdatePullRequest(spec: PullRequestSpec): Promise<PullRequestInfo> {
    assertForgeMatch(this.forge, spec.repo.forge);
    const token = this.resolveToken();
    const headers = this.buildHeaders(token);
    const repoPath = this.repoPath(spec.repo);

    const headQuery = `${spec.repo.owner}:${spec.headBranch}`;
    const listUrl =
      `${this.apiBaseUrl}${repoPath}/pulls` +
      `?head=${encodeURIComponent(headQuery)}` +
      `&base=${encodeURIComponent(spec.baseBranch)}` +
      `&state=open`;

    const existingPayload = await requestJson({
      forge: this.forge,
      fetchImpl: this.fetchImpl,
      url: listUrl,
      method: "GET",
      headers,
      secrets: [token],
    });

    if (!Array.isArray(existingPayload)) {
      throw new ForgeError(this.forge, "GitHub list pull requests response was not an array", {
        code: "INVALID_RESPONSE",
      });
    }

    const firstExisting = existingPayload.length > 0 ? existingPayload[0] : undefined;
    let rawPr: unknown;

    if (firstExisting !== undefined) {
      if (!isRecord(firstExisting)) {
        throw new ForgeError(this.forge, "GitHub pull request list entry was malformed", {
          code: "INVALID_RESPONSE",
        });
      }
      const existingNumber = readNumber(firstExisting, "number");
      if (existingNumber === undefined) {
        throw new ForgeError(this.forge, "GitHub pull request list entry missing number", {
          code: "INVALID_RESPONSE",
        });
      }
      rawPr = await requestJson({
        forge: this.forge,
        fetchImpl: this.fetchImpl,
        url: `${this.apiBaseUrl}${repoPath}/pulls/${existingNumber}`,
        method: "PATCH",
        headers,
        body: {
          title: spec.title,
          body: spec.body,
          base: spec.baseBranch,
        },
        secrets: [token],
      });
    } else {
      rawPr = await requestJson({
        forge: this.forge,
        fetchImpl: this.fetchImpl,
        url: `${this.apiBaseUrl}${repoPath}/pulls`,
        method: "POST",
        headers,
        body: {
          title: spec.title,
          body: spec.body,
          head: spec.headBranch,
          base: spec.baseBranch,
          draft: spec.draft ?? false,
        },
        secrets: [token],
      });
    }

    const parsed = this.parsePullRequest(rawPr, spec.headBranch, spec.baseBranch);

    if (spec.labels && spec.labels.length > 0) {
      await requestJson({
        forge: this.forge,
        fetchImpl: this.fetchImpl,
        url: `${this.apiBaseUrl}${repoPath}/issues/${parsed.number}/labels`,
        method: "POST",
        headers,
        body: { labels: [...spec.labels] },
        secrets: [token],
      });
    }

    const checksStatus = parsed.headSha
      ? await this.fetchChecksStatus(repoPath, parsed.headSha, headers, token)
      : "unknown";

    return { ...parsed, checksStatus };
  }

  async getPullRequest(repo: ForgeRepoCoordinate, prNumber: number): Promise<PullRequestInfo> {
    assertForgeMatch(this.forge, repo.forge);
    assertPositivePrNumber(this.forge, prNumber);
    const token = this.resolveToken();
    const headers = this.buildHeaders(token);
    const repoPath = this.repoPath(repo);

    const rawPr = await requestJson({
      forge: this.forge,
      fetchImpl: this.fetchImpl,
      url: `${this.apiBaseUrl}${repoPath}/pulls/${prNumber}`,
      method: "GET",
      headers,
      secrets: [token],
    });

    const parsed = this.parsePullRequest(rawPr);
    const checksStatus = parsed.headSha
      ? await this.fetchChecksStatus(repoPath, parsed.headSha, headers, token)
      : "unknown";

    return { ...parsed, checksStatus };
  }

  async getBranchHealth(
    repo: ForgeRepoCoordinate,
    branch: string,
  ): Promise<BranchHealthInfo> {
    assertForgeMatch(this.forge, repo.forge);
    const trimmedBranch = branch.trim();
    if (!trimmedBranch) {
      throw new ForgeError(this.forge, "Branch name is required for getBranchHealth", {
        code: "INVALID_BRANCH",
      });
    }
    const token = this.resolveToken();
    const headers = this.buildHeaders(token);
    const repoPath = this.repoPath(repo);

    const commitRaw = await requestJson({
      forge: this.forge,
      fetchImpl: this.fetchImpl,
      url: `${this.apiBaseUrl}${repoPath}/commits/${encodeURIComponent(trimmedBranch)}`,
      method: "GET",
      headers,
      secrets: [token],
    });
    if (!isRecord(commitRaw)) {
      throw new ForgeError(this.forge, "GitHub commit response was malformed", {
        code: "INVALID_RESPONSE",
      });
    }
    const headSha = readString(commitRaw, "sha") ?? "";
    const detail = headSha
      ? await this.fetchChecksDetail(repoPath, headSha, headers, token)
      : { status: "unknown" as const, failingChecks: [] as const };
    return {
      branch: trimmedBranch,
      headSha,
      status: detail.status,
      ...(detail.failingChecks.length > 0 ? { failingChecks: detail.failingChecks } : {}),
    };
  }

  async postComment(
    params: PostCommentParams,
  ): Promise<{ readonly commentId: string; readonly url?: string }> {
    assertForgeMatch(this.forge, params.repo.forge);
    assertPositivePrNumber(this.forge, params.prNumber);
    if (!params.body.trim()) {
      throw new ForgeError(this.forge, "Comment body must not be empty", {
        code: "INVALID_COMMENT",
      });
    }
    const token = this.resolveToken();
    const headers = this.buildHeaders(token);
    const repoPath = this.repoPath(params.repo);

    const raw = await requestJson({
      forge: this.forge,
      fetchImpl: this.fetchImpl,
      url: `${this.apiBaseUrl}${repoPath}/issues/${params.prNumber}/comments`,
      method: "POST",
      headers,
      body: { body: params.body },
      secrets: [token],
    });

    if (!isRecord(raw)) {
      throw new ForgeError(this.forge, "GitHub create comment response was malformed", {
        code: "INVALID_RESPONSE",
      });
    }
    const idValue = raw["id"];
    if (typeof idValue !== "number" && typeof idValue !== "string") {
      throw new ForgeError(this.forge, "GitHub create comment response missing id", {
        code: "INVALID_RESPONSE",
      });
    }
    const url = readString(raw, "html_url") ?? readString(raw, "url");
    return url === undefined
      ? { commentId: String(idValue) }
      : { commentId: String(idValue), url };
  }

  async mergePullRequest(
    params: MergePullRequestParams,
  ): Promise<{ readonly merged: boolean; readonly sha?: string }> {
    assertForgeMatch(this.forge, params.repo.forge);
    assertPositivePrNumber(this.forge, params.prNumber);
    const token = this.resolveToken();
    const headers = this.buildHeaders(token);
    const repoPath = this.repoPath(params.repo);

    const body: Record<string, unknown> = {};
    if (params.mergeMethod !== undefined) {
      body["merge_method"] = params.mergeMethod;
    }
    if (params.commitTitle !== undefined && params.commitTitle.trim().length > 0) {
      body["commit_title"] = params.commitTitle;
    }

    const raw = await requestJson({
      forge: this.forge,
      fetchImpl: this.fetchImpl,
      url: `${this.apiBaseUrl}${repoPath}/pulls/${params.prNumber}/merge`,
      method: "PUT",
      headers,
      body,
      secrets: [token],
    });

    if (!isRecord(raw)) {
      throw new ForgeError(this.forge, "GitHub merge pull request response was malformed", {
        code: "INVALID_RESPONSE",
      });
    }
    const merged = readBoolean(raw, "merged");
    if (merged === undefined) {
      throw new ForgeError(
        this.forge,
        "GitHub merge pull request response missing merged flag",
        { code: "INVALID_RESPONSE" },
      );
    }
    const sha = readString(raw, "sha");
    return sha !== undefined && sha.length > 0 ? { merged, sha } : { merged };
  }

  private resolveToken(): string {
    return requireToken(this.forge, this.tokenProvider, ["GITHUB_TOKEN"]);
  }

  private getOptionalTokenForRedaction(): string | undefined {
    const raw = this.tokenProvider ? this.tokenProvider() : process.env["GITHUB_TOKEN"];
    const trimmed = raw?.trim();
    return trimmed && trimmed.length > 0 ? trimmed : undefined;
  }

  private buildHeaders(token: string): Record<string, string> {
    return {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
    };
  }

  private repoPath(repo: ForgeRepoCoordinate): string {
    if (!repo.owner.trim() || !repo.repo.trim()) {
      throw new ForgeError(this.forge, "GitHub repository owner and name are required", {
        code: "INVALID_REPO",
      });
    }
    return `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}`;
  }

  private parsePullRequest(
    raw: unknown,
    fallbackHeadBranch?: string,
    fallbackBaseBranch?: string,
  ): PullRequestInfo {
    if (!isRecord(raw)) {
      throw new ForgeError(this.forge, "GitHub pull request response was malformed", {
        code: "INVALID_RESPONSE",
      });
    }
    const rawId = raw["id"];
    const number = readNumber(raw, "number");
    const title = readString(raw, "title");
    const url = readString(raw, "html_url") ?? readString(raw, "url");
    const head = readRecord(raw, "head");
    const base = readRecord(raw, "base");

    if (
      (typeof rawId !== "number" && typeof rawId !== "string") ||
      number === undefined ||
      title === undefined ||
      url === undefined
    ) {
      throw new ForgeError(this.forge, "GitHub pull request response missing required fields", {
        code: "INVALID_RESPONSE",
      });
    }

    const headBranch = (head ? readString(head, "ref") : undefined) ?? fallbackHeadBranch ?? "";
    const baseBranch = (base ? readString(base, "ref") : undefined) ?? fallbackBaseBranch ?? "";
    const headSha = (head ? readString(head, "sha") : undefined) ?? "";

    const mergedFlag = readBoolean(raw, "merged");
    const mergedAt = readString(raw, "merged_at");
    const rawState = readString(raw, "state");

    let state: PullRequestState;
    if (mergedFlag === true || (mergedAt !== undefined && mergedAt.length > 0)) {
      state = "merged";
    } else if (rawState === "closed") {
      state = "closed";
    } else if (rawState === "open") {
      state = "open";
    } else {
      throw new ForgeError(this.forge, `Unexpected GitHub PR state: ${String(rawState)}`, {
        code: "INVALID_RESPONSE",
      });
    }

    const mergeable = readBoolean(raw, "mergeable");
    const updatedAt = readString(raw, "updated_at");

    return {
      id: rawId,
      number,
      url,
      title,
      state,
      headBranch,
      baseBranch,
      headSha,
      ...(mergeable === undefined ? {} : { mergeable }),
      ...(updatedAt === undefined ? {} : { updatedAt }),
    };
  }

  private async fetchChecksStatus(
    repoPath: string,
    headSha: string,
    headers: Readonly<Record<string, string>>,
    token: string,
  ): Promise<"pending" | "passing" | "failing" | "unknown"> {
    const detail = await this.fetchChecksDetail(repoPath, headSha, headers, token);
    return detail.status;
  }

  private async fetchChecksDetail(
    repoPath: string,
    headSha: string,
    headers: Readonly<Record<string, string>>,
    token: string,
  ): Promise<{
    readonly status: "pending" | "passing" | "failing" | "unknown";
    readonly failingChecks: readonly string[];
  }> {
    const encodedSha = encodeURIComponent(headSha);
    let sawFailure = false;
    let sawPending = false;
    let sawPassing = false;
    const failingChecks: string[] = [];

    const statusPayload = await this.tryRequestJson(
      `${this.apiBaseUrl}${repoPath}/commits/${encodedSha}/status`,
      headers,
      token,
    );
    if (isRecord(statusPayload)) {
      const totalCount = readNumber(statusPayload, "total_count") ?? 0;
      const state = readString(statusPayload, "state");
      if (totalCount > 0) {
        if (state === "failure" || state === "error") {
          sawFailure = true;
        } else if (state === "pending") {
          sawPending = true;
        } else if (state === "success") {
          sawPassing = true;
        }
      }
      const statuses = readArray(statusPayload, "statuses") ?? [];
      for (const entry of statuses) {
        if (!isRecord(entry)) {
          continue;
        }
        const entryState = readString(entry, "state");
        if (entryState === "failure" || entryState === "error") {
          sawFailure = true;
          const context = readString(entry, "context");
          if (context !== undefined && context.length > 0) {
            failingChecks.push(context);
          }
        }
      }
    }

    const checkRunsPayload = await this.tryRequestJson(
      `${this.apiBaseUrl}${repoPath}/commits/${encodedSha}/check-runs`,
      headers,
      token,
    );
    if (isRecord(checkRunsPayload)) {
      const runs = readArray(checkRunsPayload, "check_runs") ?? [];
      for (const run of runs) {
        if (!isRecord(run)) {
          continue;
        }
        const status = readString(run, "status");
        const conclusion = readString(run, "conclusion");
        if (status !== "completed") {
          sawPending = true;
        } else if (conclusion !== undefined && FAILING_CHECK_CONCLUSIONS.has(conclusion)) {
          sawFailure = true;
          const name = readString(run, "name");
          if (name !== undefined && name.length > 0) {
            failingChecks.push(name);
          }
        } else if (conclusion !== undefined && PASSING_CHECK_CONCLUSIONS.has(conclusion)) {
          sawPassing = true;
        }
      }
    }

    if (sawFailure) {
      return { status: "failing", failingChecks };
    }
    if (sawPending) {
      return { status: "pending", failingChecks: [] };
    }
    if (sawPassing) {
      return { status: "passing", failingChecks: [] };
    }
    return { status: "unknown", failingChecks: [] };
  }

  private async tryRequestJson(
    url: string,
    headers: Readonly<Record<string, string>>,
    token: string,
  ): Promise<unknown | undefined> {
    try {
      return await requestJson({
        forge: this.forge,
        fetchImpl: this.fetchImpl,
        url,
        method: "GET",
        headers,
        secrets: [token],
      });
    } catch (error) {
      if (
        error instanceof ForgeError &&
        (error.statusCode === 403 || error.statusCode === 404 || error.statusCode === 501)
      ) {
        return undefined;
      }
      if (error instanceof ForgeError && error.code === "INVALID_RESPONSE") {
        return undefined;
      }
      throw error;
    }
  }
}
