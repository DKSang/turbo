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
  readNumber,
  readRecord,
  readString,
  requestJson,
  requireToken,
  runGitPush,
} from "./shared.js";

export type GitLabAuthMode = "private-token" | "bearer";

export interface GitLabForgeAdapterOptions {
  readonly apiBaseUrl?: string;
  readonly authMode?: GitLabAuthMode;
  readonly tokenProvider?: () => string | undefined;
  readonly fetchImpl?: FetchLike;
  readonly gitRunner?: GitCommandRunner;
  readonly allowForcePush?: boolean;
}

const DEFAULT_GITLAB_API_BASE_URL = "https://gitlab.com";
const FAILING_PIPELINE_STATUSES = new Set(["failed", "canceled"]);
const PENDING_PIPELINE_STATUSES = new Set([
  "created",
  "waiting_for_resource",
  "preparing",
  "pending",
  "running",
  "scheduled",
]);
const PASSING_PIPELINE_STATUSES = new Set(["success", "skipped"]);

/**
 * GitLab REST API v4 forge adapter supporting safe branch pushes, merge request
 * creation and idempotent updates, labels, pipeline health checks, notes, and merges.
 */
export class GitLabForgeAdapter implements ForgeAdapter {
  readonly forge = "gitlab" as const;

  private readonly apiBaseUrl: string;
  private readonly authMode: GitLabAuthMode;
  private readonly tokenProvider?: () => string | undefined;
  private readonly fetchImpl: FetchLike;
  private readonly gitRunner: GitCommandRunner;
  private readonly allowForcePush: boolean;

  constructor(options: GitLabForgeAdapterOptions = {}) {
    this.apiBaseUrl = normalizeBaseUrl(
      this.forge,
      options.apiBaseUrl ?? DEFAULT_GITLAB_API_BASE_URL,
    );
    this.authMode = options.authMode ?? "private-token";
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
    const projectBase = this.projectBaseUrl(spec.repo);

    const listUrl =
      `${projectBase}/merge_requests` +
      `?source_branch=${encodeURIComponent(spec.headBranch)}` +
      `&target_branch=${encodeURIComponent(spec.baseBranch)}` +
      `&state=opened`;

    const existingPayload = await requestJson({
      forge: this.forge,
      fetchImpl: this.fetchImpl,
      url: listUrl,
      method: "GET",
      headers,
      secrets: [token],
    });

    if (!Array.isArray(existingPayload)) {
      throw new ForgeError(
        this.forge,
        "GitLab list merge requests response was not an array",
        { code: "INVALID_RESPONSE" },
      );
    }

    const firstExisting = existingPayload.length > 0 ? existingPayload[0] : undefined;
    const labelsCsv =
      spec.labels !== undefined && spec.labels.length > 0
        ? spec.labels.join(",")
        : undefined;
    const formattedTitle =
      spec.draft === true && !/^draft:\s*/i.test(spec.title)
        ? `Draft: ${spec.title}`
        : spec.title;

    let rawMr: unknown;
    if (firstExisting !== undefined) {
      if (!isRecord(firstExisting)) {
        throw new ForgeError(
          this.forge,
          "GitLab merge request list entry was malformed",
          { code: "INVALID_RESPONSE" },
        );
      }
      const existingIid = readNumber(firstExisting, "iid");
      if (existingIid === undefined) {
        throw new ForgeError(
          this.forge,
          "GitLab merge request list entry missing iid",
          { code: "INVALID_RESPONSE" },
        );
      }
      const updateBody: Record<string, unknown> = {
        title: spec.title,
        description: spec.body,
        target_branch: spec.baseBranch,
      };
      if (labelsCsv !== undefined) {
        updateBody["labels"] = labelsCsv;
      }
      rawMr = await requestJson({
        forge: this.forge,
        fetchImpl: this.fetchImpl,
        url: `${projectBase}/merge_requests/${existingIid}`,
        method: "PUT",
        headers,
        body: updateBody,
        secrets: [token],
      });
    } else {
      const createBody: Record<string, unknown> = {
        source_branch: spec.headBranch,
        target_branch: spec.baseBranch,
        title: formattedTitle,
        description: spec.body,
      };
      if (labelsCsv !== undefined) {
        createBody["labels"] = labelsCsv;
      }
      rawMr = await requestJson({
        forge: this.forge,
        fetchImpl: this.fetchImpl,
        url: `${projectBase}/merge_requests`,
        method: "POST",
        headers,
        body: createBody,
        secrets: [token],
      });
    }

    const parsed = this.parseMergeRequest(rawMr, spec.headBranch, spec.baseBranch);
    const checksStatus = await this.resolveMergeRequestChecksStatus(
      rawMr,
      projectBase,
      parsed.headSha,
      headers,
      token,
    );
    return { ...parsed, checksStatus };
  }

  async getPullRequest(
    repo: ForgeRepoCoordinate,
    prNumber: number,
  ): Promise<PullRequestInfo> {
    assertForgeMatch(this.forge, repo.forge);
    assertPositivePrNumber(this.forge, prNumber);
    const token = this.resolveToken();
    const headers = this.buildHeaders(token);
    const projectBase = this.projectBaseUrl(repo);

    const rawMr = await requestJson({
      forge: this.forge,
      fetchImpl: this.fetchImpl,
      url: `${projectBase}/merge_requests/${prNumber}`,
      method: "GET",
      headers,
      secrets: [token],
    });

    const parsed = this.parseMergeRequest(rawMr);
    const checksStatus = await this.resolveMergeRequestChecksStatus(
      rawMr,
      projectBase,
      parsed.headSha,
      headers,
      token,
    );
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
    const projectBase = this.projectBaseUrl(repo);

    const commitRaw = await requestJson({
      forge: this.forge,
      fetchImpl: this.fetchImpl,
      url: `${projectBase}/repository/commits/${encodeURIComponent(trimmedBranch)}`,
      method: "GET",
      headers,
      secrets: [token],
    });
    if (!isRecord(commitRaw)) {
      throw new ForgeError(this.forge, "GitLab commit response was malformed", {
        code: "INVALID_RESPONSE",
      });
    }
    const headSha = readString(commitRaw, "id") ?? "";

    const pipelinesPayload = await this.tryRequestJson(
      `${projectBase}/pipelines?ref=${encodeURIComponent(trimmedBranch)}&per_page=20`,
      headers,
      token,
    );
    const detail = this.evaluatePipelines(pipelinesPayload, headSha);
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
    const projectBase = this.projectBaseUrl(params.repo);

    const raw = await requestJson({
      forge: this.forge,
      fetchImpl: this.fetchImpl,
      url: `${projectBase}/merge_requests/${params.prNumber}/notes`,
      method: "POST",
      headers,
      body: { body: params.body },
      secrets: [token],
    });

    if (!isRecord(raw)) {
      throw new ForgeError(this.forge, "GitLab create note response was malformed", {
        code: "INVALID_RESPONSE",
      });
    }
    const idValue = raw["id"];
    if (typeof idValue !== "number" && typeof idValue !== "string") {
      throw new ForgeError(this.forge, "GitLab create note response missing id", {
        code: "INVALID_RESPONSE",
      });
    }
    const url = readString(raw, "web_url") ?? readString(raw, "url");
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
    const projectBase = this.projectBaseUrl(params.repo);

    const body: Record<string, unknown> = {};
    if (params.mergeMethod === "squash") {
      body["squash"] = true;
    } else if (params.mergeMethod !== undefined) {
      body["squash"] = false;
    }
    if (params.commitTitle !== undefined && params.commitTitle.trim().length > 0) {
      body["merge_commit_message"] = params.commitTitle;
      if (params.mergeMethod === "squash") {
        body["squash_commit_message"] = params.commitTitle;
      }
    }

    const raw = await requestJson({
      forge: this.forge,
      fetchImpl: this.fetchImpl,
      url: `${projectBase}/merge_requests/${params.prNumber}/merge`,
      method: "PUT",
      headers,
      body,
      secrets: [token],
    });

    if (!isRecord(raw)) {
      throw new ForgeError(
        this.forge,
        "GitLab merge merge request response was malformed",
        { code: "INVALID_RESPONSE" },
      );
    }
    const state = readString(raw, "state");
    const mergedAt = readString(raw, "merged_at");
    const merged =
      state === "merged" || (mergedAt !== undefined && mergedAt.length > 0);
    const sha =
      readString(raw, "merge_commit_sha") ??
      readString(raw, "squash_commit_sha") ??
      readString(raw, "sha");
    return sha !== undefined && sha.length > 0 ? { merged, sha } : { merged };
  }

  private resolveToken(): string {
    return requireToken(this.forge, this.tokenProvider, ["GITLAB_TOKEN", "GL_TOKEN"]);
  }

  private getOptionalTokenForRedaction(): string | undefined {
    const raw = this.tokenProvider
      ? this.tokenProvider()
      : (process.env["GITLAB_TOKEN"] ?? process.env["GL_TOKEN"]);
    const trimmed = raw?.trim();
    return trimmed && trimmed.length > 0 ? trimmed : undefined;
  }

  private buildHeaders(token: string): Record<string, string> {
    if (this.authMode === "bearer") {
      return {
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
      };
    }
    return {
      Accept: "application/json",
      "PRIVATE-TOKEN": token,
    };
  }

  private projectBaseUrl(repo: ForgeRepoCoordinate): string {
    const owner = repo.owner.trim().replace(/^\/+|\/+$/g, "");
    const name = repo.repo.trim().replace(/^\/+|\/+$/g, "");
    if (!owner || !name) {
      throw new ForgeError(
        this.forge,
        "GitLab repository owner and name are required",
        { code: "INVALID_REPO" },
      );
    }
    const projectPath = `${owner}/${name}`;
    return `${this.apiBaseUrl}/api/v4/projects/${encodeURIComponent(projectPath)}`;
  }

  private parseMergeRequest(
    raw: unknown,
    fallbackHeadBranch?: string,
    fallbackBaseBranch?: string,
  ): PullRequestInfo {
    if (!isRecord(raw)) {
      throw new ForgeError(this.forge, "GitLab merge request response was malformed", {
        code: "INVALID_RESPONSE",
      });
    }
    const rawId = raw["id"];
    const iid = readNumber(raw, "iid");
    const title = readString(raw, "title");
    const url = readString(raw, "web_url") ?? readString(raw, "url");
    if (
      (typeof rawId !== "number" && typeof rawId !== "string") ||
      iid === undefined ||
      title === undefined ||
      url === undefined
    ) {
      throw new ForgeError(
        this.forge,
        "GitLab merge request response missing required fields",
        { code: "INVALID_RESPONSE" },
      );
    }

    const headBranch = readString(raw, "source_branch") ?? fallbackHeadBranch ?? "";
    const baseBranch = readString(raw, "target_branch") ?? fallbackBaseBranch ?? "";
    const diffRefs = readRecord(raw, "diff_refs");
    const headSha =
      readString(raw, "sha") ??
      (diffRefs ? readString(diffRefs, "head_sha") : undefined) ??
      "";

    const rawState = readString(raw, "state");
    let state: PullRequestState;
    if (rawState === "merged") {
      state = "merged";
    } else if (rawState === "closed") {
      state = "closed";
    } else if (rawState === "opened") {
      state = "open";
    } else {
      throw new ForgeError(this.forge, `Unexpected GitLab MR state: ${String(rawState)}`, {
        code: "INVALID_RESPONSE",
      });
    }

    const mergeStatus =
      readString(raw, "detailed_merge_status") ?? readString(raw, "merge_status");
    const mergeable =
      mergeStatus === "can_be_merged" || mergeStatus === "mergeable"
        ? true
        : mergeStatus === "cannot_be_merged" || mergeStatus === "conflict"
          ? false
          : undefined;

    const updatedAt = readString(raw, "updated_at");

    return {
      id: rawId,
      number: iid,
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

  private async resolveMergeRequestChecksStatus(
    rawMr: unknown,
    projectBase: string,
    headSha: string,
    headers: Readonly<Record<string, string>>,
    token: string,
  ): Promise<"pending" | "passing" | "failing" | "unknown"> {
    if (isRecord(rawMr)) {
      const headPipeline = readRecord(rawMr, "head_pipeline");
      const status = headPipeline ? readString(headPipeline, "status") : undefined;
      const mapped = this.mapPipelineStatus(status);
      if (mapped !== "unknown") {
        return mapped;
      }
    }
    if (!headSha) {
      return "unknown";
    }
    const pipelinesPayload = await this.tryRequestJson(
      `${projectBase}/pipelines?sha=${encodeURIComponent(headSha)}&per_page=20`,
      headers,
      token,
    );
    return this.evaluatePipelines(pipelinesPayload, headSha).status;
  }

  private mapPipelineStatus(
    status: string | undefined,
  ): "pending" | "passing" | "failing" | "unknown" {
    if (status === undefined) {
      return "unknown";
    }
    if (FAILING_PIPELINE_STATUSES.has(status)) {
      return "failing";
    }
    if (PENDING_PIPELINE_STATUSES.has(status)) {
      return "pending";
    }
    if (PASSING_PIPELINE_STATUSES.has(status)) {
      return "passing";
    }
    return "unknown";
  }

  private evaluatePipelines(
    payload: unknown,
    headSha: string,
  ): {
    readonly status: "pending" | "passing" | "failing" | "unknown";
    readonly failingChecks: readonly string[];
  } {
    const items = Array.isArray(payload)
      ? payload
      : isRecord(payload)
        ? (readArray(payload, "pipelines") ?? [])
        : [];
    const records = items.filter(isRecord);
    if (records.length === 0) {
      return { status: "unknown", failingChecks: [] };
    }
    const matchingSha =
      headSha.length > 0
        ? records.filter((entry) => readString(entry, "sha") === headSha)
        : [];
    const relevant = matchingSha.length > 0 ? matchingSha : records;
    const latest = relevant[0];
    if (latest === undefined) {
      return { status: "unknown", failingChecks: [] };
    }
    const status = this.mapPipelineStatus(readString(latest, "status"));
    if (status === "failing") {
      const pipelineId = latest["id"];
      const name =
        readString(latest, "name") ??
        (pipelineId !== undefined ? `pipeline:${String(pipelineId)}` : "pipeline");
      return { status, failingChecks: [name] };
    }
    return { status, failingChecks: [] };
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
