import type {
  BranchHealthInfo,
  ForgeAdapter,
  ForgeRepoCoordinate,
  MergeMethod,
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

export type AzureDevOpsAuthMode = "pat" | "bearer";

export interface AzureDevOpsForgeAdapterOptions {
  readonly apiBaseUrl?: string;
  readonly authMode?: AzureDevOpsAuthMode;
  readonly tokenProvider?: () => string | undefined;
  readonly fetchImpl?: FetchLike;
  readonly gitRunner?: GitCommandRunner;
  readonly allowForcePush?: boolean;
}

const DEFAULT_ADO_API_BASE_URL = "https://dev.azure.com";
const ADO_API_VERSION = "7.1";
const REFS_HEADS_PREFIX = "refs/heads/";

function stripRefsHeads(refName: string | undefined): string {
  if (!refName) {
    return "";
  }
  return refName.startsWith(REFS_HEADS_PREFIX)
    ? refName.slice(REFS_HEADS_PREFIX.length)
    : refName;
}

function mapAdoMergeStrategy(method: MergeMethod | undefined): string {
  switch (method) {
    case "squash":
      return "squash";
    case "rebase":
      return "rebase";
    case "merge":
    case undefined:
      return "noFastForward";
  }
}

/**
 * Azure DevOps Git REST API forge adapter supporting PAT Basic and Bearer auth,
 * org/project resolution, branch pushes, pull requests, and PR comment threads.
 */
export class AzureDevOpsForgeAdapter implements ForgeAdapter {
  readonly forge = "azure-devops" as const;

  private readonly apiBaseUrl: string;
  private readonly authMode: AzureDevOpsAuthMode;
  private readonly tokenProvider?: () => string | undefined;
  private readonly fetchImpl: FetchLike;
  private readonly gitRunner: GitCommandRunner;
  private readonly allowForcePush: boolean;

  constructor(options: AzureDevOpsForgeAdapterOptions = {}) {
    this.apiBaseUrl = normalizeBaseUrl(
      this.forge,
      options.apiBaseUrl ?? DEFAULT_ADO_API_BASE_URL,
    );
    this.authMode = options.authMode ?? "pat";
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
    assertForgeMatch(this.forge, params.repo.forge);
    this.resolveOrgAndProject(params.repo);
    const token = this.getOptionalTokenForRedaction();
    const secrets = this.buildSecretsList(token);
    return runGitPush(this.forge, params, {
      allowForcePush: this.allowForcePush,
      gitRunner: this.gitRunner,
      secrets,
    });
  }

  async openOrUpdatePullRequest(spec: PullRequestSpec): Promise<PullRequestInfo> {
    assertForgeMatch(this.forge, spec.repo.forge);
    const { org, project } = this.resolveOrgAndProject(spec.repo);
    const token = this.resolveToken();
    const secrets = this.buildSecretsList(token);
    const headers = this.buildHeaders(token);
    const prsBaseUrl = this.pullRequestsBaseUrl(org, project, spec.repo.repo);

    const searchUrl =
      `${prsBaseUrl}` +
      `?searchCriteria.sourceRefName=${encodeURIComponent(`${REFS_HEADS_PREFIX}${spec.headBranch}`)}` +
      `&searchCriteria.targetRefName=${encodeURIComponent(`${REFS_HEADS_PREFIX}${spec.baseBranch}`)}` +
      `&searchCriteria.status=active` +
      `&api-version=${ADO_API_VERSION}`;

    const existingPayload = await requestJson({
      forge: this.forge,
      fetchImpl: this.fetchImpl,
      url: searchUrl,
      method: "GET",
      headers,
      secrets,
    });

    if (!isRecord(existingPayload)) {
      throw new ForgeError(this.forge, "Azure DevOps list pull requests response was malformed", {
        code: "INVALID_RESPONSE",
      });
    }
    const existingList = readArray(existingPayload, "value");
    if (!existingList) {
      throw new ForgeError(
        this.forge,
        "Azure DevOps list pull requests response missing value array",
        { code: "INVALID_RESPONSE" },
      );
    }

    const firstExisting = existingList.length > 0 ? existingList[0] : undefined;
    let rawPr: unknown;

    if (firstExisting !== undefined) {
      if (!isRecord(firstExisting)) {
        throw new ForgeError(this.forge, "Azure DevOps pull request list entry was malformed", {
          code: "INVALID_RESPONSE",
        });
      }
      const existingId = readNumber(firstExisting, "pullRequestId");
      if (existingId === undefined) {
        throw new ForgeError(
          this.forge,
          "Azure DevOps pull request list entry missing pullRequestId",
          { code: "INVALID_RESPONSE" },
        );
      }
      rawPr = await requestJson({
        forge: this.forge,
        fetchImpl: this.fetchImpl,
        url: `${prsBaseUrl}/${existingId}?api-version=${ADO_API_VERSION}`,
        method: "PATCH",
        headers,
        body: {
          title: spec.title,
          description: spec.body,
          isDraft: spec.draft ?? false,
        },
        secrets,
      });
    } else {
      const createBody: Record<string, unknown> = {
        sourceRefName: `${REFS_HEADS_PREFIX}${spec.headBranch}`,
        targetRefName: `${REFS_HEADS_PREFIX}${spec.baseBranch}`,
        title: spec.title,
        description: spec.body,
        isDraft: spec.draft ?? false,
      };
      if (spec.labels && spec.labels.length > 0) {
        createBody["labels"] = spec.labels.map((name) => ({ name }));
      }
      rawPr = await requestJson({
        forge: this.forge,
        fetchImpl: this.fetchImpl,
        url: `${prsBaseUrl}?api-version=${ADO_API_VERSION}`,
        method: "POST",
        headers,
        body: createBody,
        secrets,
      });
    }

    return this.parsePullRequest(
      rawPr,
      org,
      project,
      spec.repo.repo,
      spec.headBranch,
      spec.baseBranch,
    );
  }

  async getPullRequest(repo: ForgeRepoCoordinate, prNumber: number): Promise<PullRequestInfo> {
    assertForgeMatch(this.forge, repo.forge);
    assertPositivePrNumber(this.forge, prNumber);
    const { org, project } = this.resolveOrgAndProject(repo);
    const token = this.resolveToken();
    const secrets = this.buildSecretsList(token);
    const headers = this.buildHeaders(token);
    const prsBaseUrl = this.pullRequestsBaseUrl(org, project, repo.repo);

    const rawPr = await requestJson({
      forge: this.forge,
      fetchImpl: this.fetchImpl,
      url: `${prsBaseUrl}/${prNumber}?api-version=${ADO_API_VERSION}`,
      method: "GET",
      headers,
      secrets,
    });

    const parsed = this.parsePullRequest(rawPr, org, project, repo.repo);
    const checksStatus = await this.fetchPullRequestChecksStatus(
      org,
      project,
      repo.repo,
      prNumber,
      parsed.headSha,
      headers,
      secrets,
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
    const { org, project } = this.resolveOrgAndProject(repo);
    const token = this.resolveToken();
    const secrets = this.buildSecretsList(token);
    const headers = this.buildHeaders(token);
    const repoBase = this.repositoryBaseUrl(org, project, repo.repo);
    const targetRef = trimmedBranch.startsWith(REFS_HEADS_PREFIX)
      ? trimmedBranch
      : `${REFS_HEADS_PREFIX}${trimmedBranch}`;
    const filterName = targetRef.slice("refs/".length);

    const refsRaw = await requestJson({
      forge: this.forge,
      fetchImpl: this.fetchImpl,
      url: `${repoBase}/refs?filter=${encodeURIComponent(filterName)}&api-version=${ADO_API_VERSION}`,
      method: "GET",
      headers,
      secrets,
    });
    if (!isRecord(refsRaw)) {
      throw new ForgeError(this.forge, "Azure DevOps refs response was malformed", {
        code: "INVALID_RESPONSE",
      });
    }
    const refsList = readArray(refsRaw, "value") ?? [];
    const matchedRef = refsList.find(
      (entry) => isRecord(entry) && readString(entry, "name") === targetRef,
    );
    const headSha =
      matchedRef !== undefined && isRecord(matchedRef)
        ? (readString(matchedRef, "objectId") ?? "")
        : "";

    const detail = await this.fetchBranchStatusDetail(
      org,
      project,
      repo.repo,
      targetRef,
      headSha,
      headers,
      secrets,
    );
    return {
      branch: stripRefsHeads(targetRef),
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
    const { org, project } = this.resolveOrgAndProject(params.repo);
    const token = this.resolveToken();
    const secrets = this.buildSecretsList(token);
    const headers = this.buildHeaders(token);
    const prsBaseUrl = this.pullRequestsBaseUrl(org, project, params.repo.repo);

    const raw = await requestJson({
      forge: this.forge,
      fetchImpl: this.fetchImpl,
      url: `${prsBaseUrl}/${params.prNumber}/threads?api-version=${ADO_API_VERSION}`,
      method: "POST",
      headers,
      body: {
        comments: [
          {
            parentCommentId: 0,
            content: params.body,
            commentType: 1,
          },
        ],
        status: 1,
      },
      secrets,
    });

    if (!isRecord(raw)) {
      throw new ForgeError(this.forge, "Azure DevOps create thread response was malformed", {
        code: "INVALID_RESPONSE",
      });
    }
    const idValue = raw["id"];
    if (typeof idValue !== "number" && typeof idValue !== "string") {
      throw new ForgeError(this.forge, "Azure DevOps create thread response missing id", {
        code: "INVALID_RESPONSE",
      });
    }
    const links = readRecord(raw, "_links");
    const selfLink = links ? readRecord(links, "self") : undefined;
    const url = selfLink ? readString(selfLink, "href") : undefined;
    return url === undefined
      ? { commentId: String(idValue) }
      : { commentId: String(idValue), url };
  }

  async mergePullRequest(
    params: MergePullRequestParams,
  ): Promise<{ readonly merged: boolean; readonly sha?: string }> {
    assertForgeMatch(this.forge, params.repo.forge);
    assertPositivePrNumber(this.forge, params.prNumber);
    const { org, project } = this.resolveOrgAndProject(params.repo);
    const token = this.resolveToken();
    const secrets = this.buildSecretsList(token);
    const headers = this.buildHeaders(token);
    const prsBaseUrl = this.pullRequestsBaseUrl(org, project, params.repo.repo);
    const prUrl = `${prsBaseUrl}/${params.prNumber}?api-version=${ADO_API_VERSION}`;

    const currentPr = await requestJson({
      forge: this.forge,
      fetchImpl: this.fetchImpl,
      url: prUrl,
      method: "GET",
      headers,
      secrets,
    });
    if (!isRecord(currentPr)) {
      throw new ForgeError(this.forge, "Azure DevOps pull request response was malformed", {
        code: "INVALID_RESPONSE",
      });
    }
    const sourceCommit = readRecord(currentPr, "lastMergeSourceCommit");
    const sourceCommitId = sourceCommit ? readString(sourceCommit, "commitId") : undefined;
    if (sourceCommitId === undefined || sourceCommitId.length === 0) {
      throw new ForgeError(
        this.forge,
        "Azure DevOps pull request missing lastMergeSourceCommit.commitId",
        { code: "INVALID_RESPONSE" },
      );
    }

    const completionOptions: Record<string, unknown> = {
      mergeStrategy: mapAdoMergeStrategy(params.mergeMethod),
      ...(params.commitTitle !== undefined && params.commitTitle.trim().length > 0
        ? { mergeCommitMessage: params.commitTitle }
        : {}),
    };

    const updatedRaw = await requestJson({
      forge: this.forge,
      fetchImpl: this.fetchImpl,
      url: prUrl,
      method: "PATCH",
      headers,
      body: {
        status: "completed",
        lastMergeSourceCommit: { commitId: sourceCommitId },
        completionOptions,
      },
      secrets,
    });

    if (!isRecord(updatedRaw)) {
      throw new ForgeError(
        this.forge,
        "Azure DevOps merge pull request response was malformed",
        { code: "INVALID_RESPONSE" },
      );
    }
    const status = readString(updatedRaw, "status");
    if (status === undefined) {
      throw new ForgeError(
        this.forge,
        "Azure DevOps merge pull request response missing status",
        { code: "INVALID_RESPONSE" },
      );
    }
    const mergeCommit = readRecord(updatedRaw, "lastMergeCommit");
    const sha =
      (mergeCommit ? readString(mergeCommit, "commitId") : undefined) ??
      sourceCommitId;
    return {
      merged: status === "completed",
      ...(sha.length > 0 ? { sha } : {}),
    };
  }

  private resolveOrgAndProject(repo: ForgeRepoCoordinate): {
    readonly org: string;
    readonly project: string;
  } {
    if (!repo.repo.trim()) {
      throw new ForgeError(this.forge, "Azure DevOps repository name is required", {
        code: "INVALID_REPO",
      });
    }
    const explicitProject = repo.project?.trim();
    if (explicitProject) {
      const org = repo.owner.trim();
      if (!org) {
        throw new ForgeError(this.forge, "Azure DevOps organization (owner) is required", {
          code: "INVALID_REPO",
        });
      }
      return { org, project: explicitProject };
    }
    const segments = repo.owner
      .split("/")
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    const org = segments[0];
    const project = segments[1];
    if (segments.length !== 2 || !org || !project) {
      throw new ForgeError(
        this.forge,
        `Azure DevOps project cannot be resolved from owner "${repo.owner}"; provide repo.project or owner as "org/project"`,
        { code: "MISSING_PROJECT" },
      );
    }
    return { org, project };
  }

  private resolveToken(): string {
    return requireToken(this.forge, this.tokenProvider, [
      "AZURE_DEVOPS_EXT_PAT",
      "SYSTEM_ACCESSTOKEN",
    ]);
  }

  private getOptionalTokenForRedaction(): string | undefined {
    const raw = this.tokenProvider
      ? this.tokenProvider()
      : (process.env["AZURE_DEVOPS_EXT_PAT"] ?? process.env["SYSTEM_ACCESSTOKEN"]);
    const trimmed = raw?.trim();
    return trimmed && trimmed.length > 0 ? trimmed : undefined;
  }

  private encodePat(token: string): string {
    return Buffer.from(`:${token}`, "utf8").toString("base64");
  }

  private buildSecretsList(token: string | undefined): readonly (string | undefined)[] {
    if (!token) {
      return [];
    }
    return [token, this.encodePat(token)];
  }

  private buildHeaders(token: string): Record<string, string> {
    const authorization =
      this.authMode === "bearer"
        ? `Bearer ${token}`
        : `Basic ${this.encodePat(token)}`;
    return {
      Accept: "application/json",
      Authorization: authorization,
    };
  }

  private repositoryBaseUrl(org: string, project: string, repoName: string): string {
    return (
      `${this.apiBaseUrl}/${encodeURIComponent(org)}/${encodeURIComponent(project)}` +
      `/_apis/git/repositories/${encodeURIComponent(repoName)}`
    );
  }

  private pullRequestsBaseUrl(org: string, project: string, repoName: string): string {
    return `${this.repositoryBaseUrl(org, project, repoName)}/pullrequests`;
  }

  private evaluateStatusEntries(payload: unknown): {
    readonly status: "pending" | "passing" | "failing" | "unknown";
    readonly failingChecks: readonly string[];
  } {
    const entries = isRecord(payload)
      ? (readArray(payload, "value") ?? [])
      : Array.isArray(payload)
        ? payload
        : [];
    let sawFailure = false;
    let sawPending = false;
    let sawPassing = false;
    const failingChecks: string[] = [];

    for (const entry of entries) {
      if (!isRecord(entry)) {
        continue;
      }
      const state = readString(entry, "state")?.toLowerCase();
      const status = readString(entry, "status")?.toLowerCase();
      const context = readRecord(entry, "context");
      const name =
        (context ? readString(context, "name") : undefined) ??
        readString(entry, "description");
      const normalized = state ?? status;
      if (normalized === "failed" || normalized === "error" || normalized === "rejected") {
        sawFailure = true;
        if (name !== undefined && name.length > 0) {
          failingChecks.push(name);
        }
      } else if (normalized === "pending" || normalized === "queued" || normalized === "running") {
        sawPending = true;
      } else if (normalized === "succeeded" || normalized === "approved" || normalized === "notapplicable") {
        sawPassing = true;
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

  private evaluatePolicyEvaluations(payload: unknown): {
    readonly status: "pending" | "passing" | "failing" | "unknown";
    readonly failingChecks: readonly string[];
  } {
    const entries = isRecord(payload)
      ? (readArray(payload, "value") ?? [])
      : Array.isArray(payload)
        ? payload
        : [];
    let sawFailure = false;
    let sawPending = false;
    let sawPassing = false;
    const failingChecks: string[] = [];

    for (const entry of entries) {
      if (!isRecord(entry)) {
        continue;
      }
      const status = readString(entry, "status")?.toLowerCase();
      const config = readRecord(entry, "configuration");
      const policyType = config ? readRecord(config, "type") : undefined;
      const name = policyType ? readString(policyType, "displayName") : undefined;
      if (status === "rejected" || status === "broken") {
        sawFailure = true;
        if (name !== undefined && name.length > 0) {
          failingChecks.push(name);
        }
      } else if (status === "queued" || status === "running") {
        sawPending = true;
      } else if (status === "approved") {
        sawPassing = true;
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

  private mergeCheckDetails(
    ...details: readonly {
      readonly status: "pending" | "passing" | "failing" | "unknown";
      readonly failingChecks: readonly string[];
    }[]
  ): {
    readonly status: "pending" | "passing" | "failing" | "unknown";
    readonly failingChecks: readonly string[];
  } {
    const failingChecks = details.flatMap((d) => d.failingChecks);
    if (details.some((d) => d.status === "failing")) {
      return { status: "failing", failingChecks };
    }
    if (details.some((d) => d.status === "pending")) {
      return { status: "pending", failingChecks: [] };
    }
    if (details.some((d) => d.status === "passing")) {
      return { status: "passing", failingChecks: [] };
    }
    return { status: "unknown", failingChecks: [] };
  }

  private async fetchPullRequestChecksStatus(
    org: string,
    project: string,
    repoName: string,
    prNumber: number,
    headSha: string,
    headers: Readonly<Record<string, string>>,
    secrets: readonly (string | undefined)[],
  ): Promise<"pending" | "passing" | "failing" | "unknown"> {
    const prsBaseUrl = this.pullRequestsBaseUrl(org, project, repoName);
    const prStatusesRaw = await this.tryRequestJson(
      `${prsBaseUrl}/${prNumber}/statuses?api-version=${ADO_API_VERSION}`,
      headers,
      secrets,
    );
    const prDetail = this.evaluateStatusEntries(prStatusesRaw);
    if (prDetail.status !== "unknown") {
      return prDetail.status;
    }
    if (headSha.length > 0) {
      const repoBase = this.repositoryBaseUrl(org, project, repoName);
      const commitStatusesRaw = await this.tryRequestJson(
        `${repoBase}/commits/${encodeURIComponent(headSha)}/statuses?api-version=${ADO_API_VERSION}`,
        headers,
        secrets,
      );
      const commitDetail = this.evaluateStatusEntries(commitStatusesRaw);
      if (commitDetail.status !== "unknown") {
        return commitDetail.status;
      }
    }
    return "unknown";
  }

  private async fetchBranchStatusDetail(
    org: string,
    project: string,
    repoName: string,
    targetRef: string,
    headSha: string,
    headers: Readonly<Record<string, string>>,
    secrets: readonly (string | undefined)[],
  ): Promise<{
    readonly status: "pending" | "passing" | "failing" | "unknown";
    readonly failingChecks: readonly string[];
  }> {
    const repoBase = this.repositoryBaseUrl(org, project, repoName);
    const commitDetail =
      headSha.length > 0
        ? this.evaluateStatusEntries(
            await this.tryRequestJson(
              `${repoBase}/commits/${encodeURIComponent(headSha)}/statuses?api-version=${ADO_API_VERSION}`,
              headers,
              secrets,
            ),
          )
        : { status: "unknown" as const, failingChecks: [] as const };

    const policyPayload = await this.tryRequestJson(
      `${this.apiBaseUrl}/${encodeURIComponent(org)}/${encodeURIComponent(project)}` +
        `/_apis/policy/evaluations?artifactId=${encodeURIComponent(targetRef)}&api-version=${ADO_API_VERSION}`,
      headers,
      secrets,
    );
    const policyDetail = this.evaluatePolicyEvaluations(policyPayload);

    return this.mergeCheckDetails(commitDetail, policyDetail);
  }

  private async tryRequestJson(
    url: string,
    headers: Readonly<Record<string, string>>,
    secrets: readonly (string | undefined)[],
  ): Promise<unknown | undefined> {
    try {
      return await requestJson({
        forge: this.forge,
        fetchImpl: this.fetchImpl,
        url,
        method: "GET",
        headers,
        secrets,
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

  private parsePullRequest(
    raw: unknown,
    org: string,
    project: string,
    repoName: string,
    fallbackHeadBranch?: string,
    fallbackBaseBranch?: string,
  ): PullRequestInfo {
    if (!isRecord(raw)) {
      throw new ForgeError(this.forge, "Azure DevOps pull request response was malformed", {
        code: "INVALID_RESPONSE",
      });
    }
    const pullRequestId = readNumber(raw, "pullRequestId");
    const title = readString(raw, "title");
    const rawStatus = readString(raw, "status");
    if (pullRequestId === undefined || title === undefined || rawStatus === undefined) {
      throw new ForgeError(
        this.forge,
        "Azure DevOps pull request response missing required fields",
        { code: "INVALID_RESPONSE" },
      );
    }

    let state: PullRequestState;
    if (rawStatus === "active") {
      state = "open";
    } else if (rawStatus === "completed") {
      state = "merged";
    } else if (rawStatus === "abandoned") {
      state = "closed";
    } else {
      throw new ForgeError(this.forge, `Unexpected Azure DevOps PR status: ${rawStatus}`, {
        code: "INVALID_RESPONSE",
      });
    }

    const links = readRecord(raw, "_links");
    const webLink = links ? readRecord(links, "web") : undefined;
    const fallbackUrl =
      `${this.apiBaseUrl}/${encodeURIComponent(org)}/${encodeURIComponent(project)}` +
      `/_git/${encodeURIComponent(repoName)}/pullrequest/${pullRequestId}`;
    const url = (webLink ? readString(webLink, "href") : undefined) ?? readString(raw, "url") ?? fallbackUrl;

    const headBranch = stripRefsHeads(readString(raw, "sourceRefName")) || fallbackHeadBranch || "";
    const baseBranch = stripRefsHeads(readString(raw, "targetRefName")) || fallbackBaseBranch || "";

    const lastMergeSourceCommit = readRecord(raw, "lastMergeSourceCommit");
    const headSha =
      (lastMergeSourceCommit ? readString(lastMergeSourceCommit, "commitId") : undefined) ??
      readString(raw, "sourceRefCommitId") ??
      "";

    const mergeStatus = readString(raw, "mergeStatus");
    const mergeable =
      mergeStatus === "succeeded"
        ? true
        : mergeStatus === "conflicts"
          ? false
          : undefined;

    const updatedAt = readString(raw, "closedDate") ?? readString(raw, "creationDate");

    return {
      id: pullRequestId,
      number: pullRequestId,
      url,
      title,
      state,
      headBranch,
      baseBranch,
      headSha,
      checksStatus: "unknown",
      ...(mergeable === undefined ? {} : { mergeable }),
      ...(updatedAt === undefined ? {} : { updatedAt }),
    };
  }
}
