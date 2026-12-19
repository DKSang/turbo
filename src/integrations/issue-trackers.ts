import type {
  CreateIssueParams,
  IssueCommentParams,
  IssueRecord,
  IssueSearchParams,
  IssueTrackerAdapter,
  IssueTrackerProvider,
  IssueTrackerRegistry,
} from "../contracts/index.js";

export type IntegrationFetchLike = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export class IntegrationError extends Error {
  readonly provider: string;
  readonly statusCode?: number;
  readonly code?: string;

  constructor(
    provider: string,
    message: string,
    options?: { readonly statusCode?: number; readonly code?: string },
  ) {
    super(message);
    this.name = "IntegrationError";
    this.provider = provider;
    if (options?.statusCode !== undefined) {
      this.statusCode = options.statusCode;
    }
    if (options?.code !== undefined) {
      this.code = options.code;
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

function readNumber(
  record: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readRecord(
  record: Record<string, unknown>,
  key: string,
): Record<string, unknown> | undefined {
  const value = record[key];
  return isRecord(value) ? value : undefined;
}

function readArray(
  record: Record<string, unknown>,
  key: string,
): unknown[] | undefined {
  const value = record[key];
  return Array.isArray(value) ? value : undefined;
}

function normalizeBaseUrl(provider: string, raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new IntegrationError(provider, `Invalid ${provider} API base URL`, {
      code: "INVALID_BASE_URL",
    });
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new IntegrationError(
      provider,
      `Unsupported ${provider} API protocol: ${parsed.protocol}`,
      { code: "INVALID_BASE_URL" },
    );
  }
  return trimmed;
}

function redactSecrets(
  text: string,
  secrets: readonly (string | undefined)[],
): string {
  let sanitized = text;
  for (const secret of secrets) {
    if (secret !== undefined && secret.length > 0) {
      sanitized = sanitized.split(secret).join("[REDACTED]");
    }
  }
  return sanitized;
}

function resolveRequiredToken(
  provider: string,
  tokenProvider: (() => string | undefined) | undefined,
  envNames: readonly string[],
): string {
  let raw = tokenProvider ? tokenProvider() : undefined;
  if (raw === undefined && !tokenProvider) {
    for (const envName of envNames) {
      const candidate = process.env[envName];
      if (typeof candidate === "string" && candidate.trim().length > 0) {
        raw = candidate;
        break;
      }
    }
  }
  const token = raw?.trim();
  if (!token) {
    throw new IntegrationError(
      provider,
      `Missing authentication token for ${provider} (expected ${envNames.join(" or ")})`,
      { code: "MISSING_TOKEN" },
    );
  }
  return token;
}

async function requestTrackerJson(options: {
  readonly provider: string;
  readonly fetchImpl: IntegrationFetchLike;
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: unknown;
  readonly secrets: readonly (string | undefined)[];
  readonly contentType?: string;
}): Promise<unknown> {
  const headers: Record<string, string> = { ...options.headers };
  if (options.body !== undefined) {
    headers["Content-Type"] = options.contentType ?? "application/json";
  }
  const init: RequestInit = {
    method: options.method,
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  };

  let response: Response;
  try {
    response = await options.fetchImpl(options.url, init);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new IntegrationError(
      options.provider,
      `${options.provider} HTTP ${options.method} failed: ${redactSecrets(message, options.secrets)}`,
      { code: "NETWORK_ERROR" },
    );
  }

  let responseText = "";
  try {
    responseText = await response.text();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new IntegrationError(
      options.provider,
      `${options.provider} HTTP ${response.status} body read failed: ${redactSecrets(message, options.secrets)}`,
      { statusCode: response.status, code: "RESPONSE_READ_ERROR" },
    );
  }

  if (!response.ok) {
    const detail = redactSecrets(responseText.trim().slice(0, 500), options.secrets);
    const suffix = detail ? `: ${detail}` : "";
    throw new IntegrationError(
      options.provider,
      `${options.provider} API ${options.method} returned HTTP ${response.status}${suffix}`,
      { statusCode: response.status, code: "HTTP_ERROR" },
    );
  }

  if (!responseText.trim()) {
    throw new IntegrationError(
      options.provider,
      `${options.provider} API ${options.method} returned an empty response body`,
      { statusCode: response.status, code: "INVALID_RESPONSE" },
    );
  }

  try {
    return JSON.parse(responseText) as unknown;
  } catch {
    throw new IntegrationError(
      options.provider,
      `${options.provider} API ${options.method} returned malformed JSON`,
      { statusCode: response.status, code: "INVALID_JSON" },
    );
  }
}

function buildJiraAdf(text: string): Record<string, unknown> {
  return {
    type: "doc",
    version: 1,
    content: [
      {
        type: "paragraph",
        content: [{ type: "text", text }],
      },
    ],
  };
}

function extractJiraText(node: unknown): string | undefined {
  if (typeof node === "string") {
    return node;
  }
  if (!isRecord(node)) {
    return undefined;
  }
  const directText = readString(node, "text");
  if (directText !== undefined) {
    return directText;
  }
  const content = readArray(node, "content");
  if (!content) {
    return undefined;
  }
  const parts: string[] = [];
  for (const child of content) {
    const childText = extractJiraText(child);
    if (childText !== undefined && childText.length > 0) {
      parts.push(childText);
    }
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function splitOwnerRepo(
  provider: string,
  projectOrRepo: string | undefined,
): { readonly owner: string; readonly repo: string } {
  const trimmed = projectOrRepo?.trim() ?? "";
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx <= 0 || slashIdx === trimmed.length - 1) {
    throw new IntegrationError(
      provider,
      `Expected projectOrRepo in "owner/repo" format for ${provider}`,
      { code: "INVALID_REPO" },
    );
  }
  const owner = trimmed.slice(0, slashIdx).trim();
  const repo = trimmed.slice(slashIdx + 1).trim();
  if (!owner || !repo) {
    throw new IntegrationError(
      provider,
      `Expected projectOrRepo in "owner/repo" format for ${provider}`,
      { code: "INVALID_REPO" },
    );
  }
  return { owner, repo };
}

export interface LinearIssueTrackerAdapterOptions {
  readonly apiBaseUrl?: string;
  readonly tokenProvider?: () => string | undefined;
  readonly fetchImpl?: IntegrationFetchLike;
}

/**
 * Pure fetch-based Linear GraphQL API issue tracker adapter.
 */
export class LinearIssueTrackerAdapter implements IssueTrackerAdapter {
  readonly provider = "linear" as const;

  private readonly apiBaseUrl: string;
  private readonly tokenProvider?: () => string | undefined;
  private readonly fetchImpl: IntegrationFetchLike;

  constructor(options: LinearIssueTrackerAdapterOptions = {}) {
    this.apiBaseUrl = normalizeBaseUrl(
      this.provider,
      options.apiBaseUrl ?? "https://api.linear.app/graphql",
    );
    if (options.tokenProvider !== undefined) {
      this.tokenProvider = options.tokenProvider;
    }
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async searchIssues(params: IssueSearchParams): Promise<readonly IssueRecord[]> {
    const token = resolveRequiredToken(this.provider, this.tokenProvider, [
      "LINEAR_API_KEY",
      "LINEAR_TOKEN",
    ]);
    const filter: Record<string, unknown> = {};
    if (params.state !== undefined && params.state.trim().length > 0) {
      filter["state"] = { name: { eqIgnoreCase: params.state.trim() } };
    }
    if (params.projectOrRepo !== undefined && params.projectOrRepo.trim().length > 0) {
      filter["team"] = { key: { eq: params.projectOrRepo.trim() } };
    }
    if (params.query !== undefined && params.query.trim().length > 0) {
      filter["title"] = { containsIgnoreCase: params.query.trim() };
    }
    if (params.labels !== undefined && params.labels.length > 0) {
      filter["labels"] = { some: { name: { in: [...params.labels] } } };
    }

    const query = `query SearchIssues($first: Int, $filter: IssueFilter) {
      issues(first: $first, filter: $filter) {
        nodes {
          id
          identifier
          title
          description
          url
          createdAt
          updatedAt
          state { name }
          assignee { name }
          labels { nodes { name } }
        }
      }
    }`;

    const data = await this.graphql(query, {
      first: params.limit ?? 25,
      ...(Object.keys(filter).length > 0 ? { filter } : {}),
    }, token);
    const issuesObj = readRecord(data, "issues");
    const nodes = issuesObj ? (readArray(issuesObj, "nodes") ?? []) : [];
    return nodes.filter(isRecord).map((node) => this.parseIssue(node));
  }

  async getIssue(issueIdOrKey: string): Promise<IssueRecord | undefined> {
    const token = resolveRequiredToken(this.provider, this.tokenProvider, [
      "LINEAR_API_KEY",
      "LINEAR_TOKEN",
    ]);
    const query = `query GetIssue($id: String!) {
      issue(id: $id) {
        id
        identifier
        title
        description
        url
        createdAt
        updatedAt
        state { name }
        assignee { name }
        labels { nodes { name } }
      }
    }`;
    try {
      const data = await this.graphql(query, { id: issueIdOrKey }, token);
      const issue = data["issue"];
      if (issue === null || issue === undefined) {
        return undefined;
      }
      if (!isRecord(issue)) {
        throw new IntegrationError(this.provider, "Linear issue payload was malformed", {
          code: "INVALID_RESPONSE",
        });
      }
      return this.parseIssue(issue);
    } catch (error) {
      if (error instanceof IntegrationError && error.statusCode === 404) {
        return undefined;
      }
      throw error;
    }
  }

  async createIssue(params: CreateIssueParams): Promise<IssueRecord> {
    const token = resolveRequiredToken(this.provider, this.tokenProvider, [
      "LINEAR_API_KEY",
      "LINEAR_TOKEN",
    ]);
    const input: Record<string, unknown> = {
      teamId: params.projectOrRepo,
      title: params.title,
    };
    if (params.description !== undefined) {
      input["description"] = params.description;
    }
    if (params.parentIssueId !== undefined) {
      input["parentId"] = params.parentIssueId;
    }
    if (params.assignee !== undefined) {
      input["assigneeId"] = params.assignee;
    }

    const mutation = `mutation CreateIssue($input: IssueCreateInput!) {
      issueCreate(input: $input) {
        success
        issue {
          id
          identifier
          title
          description
          url
          createdAt
          updatedAt
          state { name }
          assignee { name }
          labels { nodes { name } }
        }
      }
    }`;

    const data = await this.graphql(mutation, { input }, token);
    const created = readRecord(data, "issueCreate");
    const issue = created ? readRecord(created, "issue") : undefined;
    if (!created || created["success"] !== true || !issue) {
      throw new IntegrationError(this.provider, "Linear issueCreate failed", {
        code: "INVALID_RESPONSE",
      });
    }
    return this.parseIssue(issue);
  }

  async commentIssue(
    params: IssueCommentParams,
  ): Promise<{ readonly commentId: string; readonly url?: string }> {
    const token = resolveRequiredToken(this.provider, this.tokenProvider, [
      "LINEAR_API_KEY",
      "LINEAR_TOKEN",
    ]);
    const mutation = `mutation CommentCreate($input: CommentCreateInput!) {
      commentCreate(input: $input) {
        success
        comment {
          id
          url
        }
      }
    }`;
    const data = await this.graphql(
      mutation,
      { input: { issueId: params.issueIdOrKey, body: params.body } },
      token,
    );
    const created = readRecord(data, "commentCreate");
    const comment = created ? readRecord(created, "comment") : undefined;
    const id = comment ? readString(comment, "id") : undefined;
    if (!created || created["success"] !== true || id === undefined) {
      throw new IntegrationError(this.provider, "Linear commentCreate failed", {
        code: "INVALID_RESPONSE",
      });
    }
    const url = comment ? readString(comment, "url") : undefined;
    return url === undefined ? { commentId: id } : { commentId: id, url };
  }

  private async graphql(
    query: string,
    variables: Readonly<Record<string, unknown>>,
    token: string,
  ): Promise<Record<string, unknown>> {
    const raw = await requestTrackerJson({
      provider: this.provider,
      fetchImpl: this.fetchImpl,
      url: this.apiBaseUrl,
      method: "POST",
      headers: {
        Accept: "application/json",
        Authorization: token,
      },
      body: { query, variables },
      secrets: [token],
    });
    if (!isRecord(raw)) {
      throw new IntegrationError(this.provider, "Linear GraphQL response was malformed", {
        code: "INVALID_RESPONSE",
      });
    }
    const errors = readArray(raw, "errors");
    if (errors !== undefined && errors.length > 0) {
      const firstMsg =
        isRecord(errors[0]) ? readString(errors[0], "message") : undefined;
      throw new IntegrationError(
        this.provider,
        redactSecrets(firstMsg ?? "Linear GraphQL returned errors", [token]),
        { code: "GRAPHQL_ERROR" },
      );
    }
    const data = readRecord(raw, "data");
    if (!data) {
      throw new IntegrationError(this.provider, "Linear GraphQL response missing data", {
        code: "INVALID_RESPONSE",
      });
    }
    return data;
  }

  private parseIssue(node: Record<string, unknown>): IssueRecord {
    const id = readString(node, "id") ?? "";
    const key = readString(node, "identifier") ?? id;
    const title = readString(node, "title") ?? "";
    const description = readString(node, "description");
    const stateObj = readRecord(node, "state");
    const state = (stateObj ? readString(stateObj, "name") : undefined) ?? "unknown";
    const url = readString(node, "url");
    const assigneeObj = readRecord(node, "assignee");
    const assignee = assigneeObj ? readString(assigneeObj, "name") : undefined;
    const labelsObj = readRecord(node, "labels");
    const labelNodes = labelsObj ? (readArray(labelsObj, "nodes") ?? []) : [];
    const labels = labelNodes
      .filter(isRecord)
      .map((l) => readString(l, "name"))
      .filter((name): name is string => name !== undefined && name.length > 0);
    const createdAt = readString(node, "createdAt");
    const updatedAt = readString(node, "updatedAt");

    return {
      provider: this.provider,
      id,
      key,
      title,
      state,
      ...(description !== undefined ? { description } : {}),
      ...(url !== undefined ? { url } : {}),
      ...(labels.length > 0 ? { labels } : {}),
      ...(assignee !== undefined ? { assignee } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
    };
  }
}

export interface JiraIssueTrackerAdapterOptions {
  readonly apiBaseUrl?: string;
  readonly email?: string;
  readonly tokenProvider?: () => string | undefined;
  readonly fetchImpl?: IntegrationFetchLike;
}

/**
 * Pure fetch-based Jira REST API v3 issue tracker adapter.
 */
export class JiraIssueTrackerAdapter implements IssueTrackerAdapter {
  readonly provider = "jira" as const;

  private readonly apiBaseUrl?: string;
  private readonly email?: string;
  private readonly tokenProvider?: () => string | undefined;
  private readonly fetchImpl: IntegrationFetchLike;

  constructor(options: JiraIssueTrackerAdapterOptions = {}) {
    const rawBase = options.apiBaseUrl ?? process.env["JIRA_BASE_URL"];
    if (rawBase !== undefined && rawBase.trim().length > 0) {
      this.apiBaseUrl = normalizeBaseUrl(this.provider, rawBase);
    }
    const email = options.email ?? process.env["JIRA_EMAIL"];
    if (email !== undefined && email.trim().length > 0) {
      this.email = email.trim();
    }
    if (options.tokenProvider !== undefined) {
      this.tokenProvider = options.tokenProvider;
    }
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async searchIssues(params: IssueSearchParams): Promise<readonly IssueRecord[]> {
    const baseUrl = this.requireBaseUrl();
    const token = resolveRequiredToken(this.provider, this.tokenProvider, [
      "JIRA_API_TOKEN",
      "JIRA_TOKEN",
    ]);
    const { headers, secrets } = this.buildAuth(token);

    const clauses: string[] = [];
    if (params.projectOrRepo !== undefined && params.projectOrRepo.trim().length > 0) {
      clauses.push(`project = "${params.projectOrRepo.trim().replaceAll('"', '\\"')}"`);
    }
    if (params.state !== undefined && params.state.trim().length > 0) {
      clauses.push(`status = "${params.state.trim().replaceAll('"', '\\"')}"`);
    }
    if (params.labels !== undefined && params.labels.length > 0) {
      const quoted = params.labels
        .map((label) => `"${label.replaceAll('"', '\\"')}"`)
        .join(", ");
      clauses.push(`labels in (${quoted})`);
    }
    if (params.query !== undefined && params.query.trim().length > 0) {
      clauses.push(`text ~ "${params.query.trim().replaceAll('"', '\\"')}"`);
    }
    const jql = clauses.join(" AND ");
    const limit = params.limit ?? 25;
    const url =
      `${baseUrl}/rest/api/3/search` +
      `?jql=${encodeURIComponent(jql)}` +
      `&maxResults=${encodeURIComponent(String(limit))}`;

    const raw = await requestTrackerJson({
      provider: this.provider,
      fetchImpl: this.fetchImpl,
      url,
      method: "GET",
      headers,
      secrets,
    });
    if (!isRecord(raw)) {
      throw new IntegrationError(this.provider, "Jira search response was malformed", {
        code: "INVALID_RESPONSE",
      });
    }
    const issues = readArray(raw, "issues") ?? [];
    return issues
      .filter(isRecord)
      .map((entry) => this.parseIssue(entry, baseUrl));
  }

  async getIssue(issueIdOrKey: string): Promise<IssueRecord | undefined> {
    const baseUrl = this.requireBaseUrl();
    const token = resolveRequiredToken(this.provider, this.tokenProvider, [
      "JIRA_API_TOKEN",
      "JIRA_TOKEN",
    ]);
    const { headers, secrets } = this.buildAuth(token);
    try {
      const raw = await requestTrackerJson({
        provider: this.provider,
        fetchImpl: this.fetchImpl,
        url: `${baseUrl}/rest/api/3/issue/${encodeURIComponent(issueIdOrKey)}`,
        method: "GET",
        headers,
        secrets,
      });
      if (!isRecord(raw)) {
        throw new IntegrationError(this.provider, "Jira get issue response was malformed", {
          code: "INVALID_RESPONSE",
        });
      }
      return this.parseIssue(raw, baseUrl);
    } catch (error) {
      if (error instanceof IntegrationError && error.statusCode === 404) {
        return undefined;
      }
      throw error;
    }
  }

  async createIssue(params: CreateIssueParams): Promise<IssueRecord> {
    const baseUrl = this.requireBaseUrl();
    const token = resolveRequiredToken(this.provider, this.tokenProvider, [
      "JIRA_API_TOKEN",
      "JIRA_TOKEN",
    ]);
    const { headers, secrets } = this.buildAuth(token);

    const fields: Record<string, unknown> = {
      project: { key: params.projectOrRepo },
      summary: params.title,
      issuetype: { name: "Task" },
    };
    if (params.description !== undefined) {
      fields["description"] = buildJiraAdf(params.description);
    }
    if (params.labels !== undefined && params.labels.length > 0) {
      fields["labels"] = [...params.labels];
    }
    if (params.parentIssueId !== undefined) {
      fields["parent"] = { key: params.parentIssueId };
    }
    if (params.assignee !== undefined) {
      fields["assignee"] = { accountId: params.assignee };
    }

    const raw = await requestTrackerJson({
      provider: this.provider,
      fetchImpl: this.fetchImpl,
      url: `${baseUrl}/rest/api/3/issue`,
      method: "POST",
      headers,
      body: { fields },
      secrets,
    });
    if (!isRecord(raw)) {
      throw new IntegrationError(this.provider, "Jira create issue response was malformed", {
        code: "INVALID_RESPONSE",
      });
    }
    const id = readString(raw, "id") ?? "";
    const key = readString(raw, "key") ?? id;
    return {
      provider: this.provider,
      id,
      key,
      title: params.title,
      ...(params.description !== undefined ? { description: params.description } : {}),
      state: "To Do",
      url: `${baseUrl}/browse/${encodeURIComponent(key)}`,
      ...(params.labels !== undefined && params.labels.length > 0
        ? { labels: [...params.labels] }
        : {}),
    };
  }

  async commentIssue(
    params: IssueCommentParams,
  ): Promise<{ readonly commentId: string; readonly url?: string }> {
    const baseUrl = this.requireBaseUrl();
    const token = resolveRequiredToken(this.provider, this.tokenProvider, [
      "JIRA_API_TOKEN",
      "JIRA_TOKEN",
    ]);
    const { headers, secrets } = this.buildAuth(token);

    const raw = await requestTrackerJson({
      provider: this.provider,
      fetchImpl: this.fetchImpl,
      url: `${baseUrl}/rest/api/3/issue/${encodeURIComponent(params.issueIdOrKey)}/comment`,
      method: "POST",
      headers,
      body: { body: buildJiraAdf(params.body) },
      secrets,
    });
    if (!isRecord(raw)) {
      throw new IntegrationError(this.provider, "Jira create comment response was malformed", {
        code: "INVALID_RESPONSE",
      });
    }
    const commentId = readString(raw, "id");
    if (commentId === undefined) {
      throw new IntegrationError(this.provider, "Jira comment response missing id", {
        code: "INVALID_RESPONSE",
      });
    }
    const selfUrl = readString(raw, "self");
    return selfUrl === undefined ? { commentId } : { commentId, url: selfUrl };
  }

  private requireBaseUrl(): string {
    if (this.apiBaseUrl === undefined) {
      throw new IntegrationError(
        this.provider,
        "Missing Jira apiBaseUrl (expected options.apiBaseUrl or JIRA_BASE_URL)",
        { code: "MISSING_BASE_URL" },
      );
    }
    return this.apiBaseUrl;
  }

  private buildAuth(token: string): {
    readonly headers: Record<string, string>;
    readonly secrets: readonly (string | undefined)[];
  } {
    if (this.email !== undefined) {
      const encoded = Buffer.from(`${this.email}:${token}`, "utf8").toString("base64");
      return {
        headers: {
          Accept: "application/json",
          Authorization: `Basic ${encoded}`,
        },
        secrets: [token, encoded],
      };
    }
    return {
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
      },
      secrets: [token],
    };
  }

  private parseIssue(raw: Record<string, unknown>, baseUrl: string): IssueRecord {
    const id = readString(raw, "id") ?? "";
    const key = readString(raw, "key") ?? id;
    const fields = readRecord(raw, "fields") ?? {};
    const title = readString(fields, "summary") ?? "";
    const description = extractJiraText(fields["description"]);
    const statusObj = readRecord(fields, "status");
    const state = (statusObj ? readString(statusObj, "name") : undefined) ?? "unknown";
    const labelsRaw = readArray(fields, "labels") ?? [];
    const labels = labelsRaw.filter((l): l is string => typeof l === "string");
    const assigneeObj = readRecord(fields, "assignee");
    const assignee = assigneeObj
      ? (readString(assigneeObj, "displayName") ?? readString(assigneeObj, "emailAddress"))
      : undefined;
    const createdAt = readString(fields, "created");
    const updatedAt = readString(fields, "updated");

    return {
      provider: this.provider,
      id,
      key,
      title,
      state,
      url: `${baseUrl}/browse/${encodeURIComponent(key)}`,
      ...(description !== undefined ? { description } : {}),
      ...(labels.length > 0 ? { labels } : {}),
      ...(assignee !== undefined ? { assignee } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
    };
  }
}

export interface GitHubIssueTrackerAdapterOptions {
  readonly apiBaseUrl?: string;
  readonly tokenProvider?: () => string | undefined;
  readonly fetchImpl?: IntegrationFetchLike;
}

/**
 * Pure fetch-based GitHub Issues REST API adapter.
 */
export class GitHubIssueTrackerAdapter implements IssueTrackerAdapter {
  readonly provider = "github" as const;

  private readonly apiBaseUrl: string;
  private readonly tokenProvider?: () => string | undefined;
  private readonly fetchImpl: IntegrationFetchLike;

  constructor(options: GitHubIssueTrackerAdapterOptions = {}) {
    this.apiBaseUrl = normalizeBaseUrl(
      this.provider,
      options.apiBaseUrl ?? "https://api.github.com",
    );
    if (options.tokenProvider !== undefined) {
      this.tokenProvider = options.tokenProvider;
    }
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async searchIssues(params: IssueSearchParams): Promise<readonly IssueRecord[]> {
    const token = resolveRequiredToken(this.provider, this.tokenProvider, ["GITHUB_TOKEN"]);
    const { owner, repo } = splitOwnerRepo(this.provider, params.projectOrRepo);
    const qs = new URLSearchParams();
    if (params.state !== undefined && params.state.trim().length > 0) {
      qs.set("state", params.state.trim());
    }
    if (params.labels !== undefined && params.labels.length > 0) {
      qs.set("labels", params.labels.join(","));
    }
    qs.set("per_page", String(params.limit ?? 30));

    const raw = await requestTrackerJson({
      provider: this.provider,
      fetchImpl: this.fetchImpl,
      url: `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues?${qs.toString()}`,
      method: "GET",
      headers: this.buildHeaders(token),
      secrets: [token],
    });
    if (!Array.isArray(raw)) {
      throw new IntegrationError(this.provider, "GitHub list issues response was not an array", {
        code: "INVALID_RESPONSE",
      });
    }
    const queryLower = params.query?.trim().toLowerCase();
    return raw
      .filter(isRecord)
      .filter((entry) => !Object.hasOwn(entry, "pull_request"))
      .map((entry) => this.parseIssue(entry))
      .filter((issue) => {
        if (!queryLower) {
          return true;
        }
        return (
          issue.title.toLowerCase().includes(queryLower) ||
          (issue.description?.toLowerCase().includes(queryLower) ?? false)
        );
      });
  }

  async getIssue(
    issueIdOrKey: string,
    projectOrRepo?: string,
  ): Promise<IssueRecord | undefined> {
    const token = resolveRequiredToken(this.provider, this.tokenProvider, ["GITHUB_TOKEN"]);
    const { owner, repo } = splitOwnerRepo(this.provider, projectOrRepo);
    try {
      const raw = await requestTrackerJson({
        provider: this.provider,
        fetchImpl: this.fetchImpl,
        url: `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${encodeURIComponent(issueIdOrKey)}`,
        method: "GET",
        headers: this.buildHeaders(token),
        secrets: [token],
      });
      if (!isRecord(raw)) {
        throw new IntegrationError(this.provider, "GitHub issue response was malformed", {
          code: "INVALID_RESPONSE",
        });
      }
      return this.parseIssue(raw);
    } catch (error) {
      if (error instanceof IntegrationError && error.statusCode === 404) {
        return undefined;
      }
      throw error;
    }
  }

  async createIssue(params: CreateIssueParams): Promise<IssueRecord> {
    const token = resolveRequiredToken(this.provider, this.tokenProvider, ["GITHUB_TOKEN"]);
    const { owner, repo } = splitOwnerRepo(this.provider, params.projectOrRepo);
    const body: Record<string, unknown> = { title: params.title };
    if (params.description !== undefined) {
      body["body"] = params.description;
    }
    if (params.labels !== undefined && params.labels.length > 0) {
      body["labels"] = [...params.labels];
    }
    if (params.assignee !== undefined) {
      body["assignees"] = [params.assignee];
    }

    const raw = await requestTrackerJson({
      provider: this.provider,
      fetchImpl: this.fetchImpl,
      url: `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues`,
      method: "POST",
      headers: this.buildHeaders(token),
      body,
      secrets: [token],
    });
    if (!isRecord(raw)) {
      throw new IntegrationError(this.provider, "GitHub create issue response was malformed", {
        code: "INVALID_RESPONSE",
      });
    }
    return this.parseIssue(raw);
  }

  async commentIssue(
    params: IssueCommentParams,
  ): Promise<{ readonly commentId: string; readonly url?: string }> {
    const token = resolveRequiredToken(this.provider, this.tokenProvider, ["GITHUB_TOKEN"]);
    const { owner, repo } = splitOwnerRepo(this.provider, params.projectOrRepo);
    const raw = await requestTrackerJson({
      provider: this.provider,
      fetchImpl: this.fetchImpl,
      url: `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${encodeURIComponent(params.issueIdOrKey)}/comments`,
      method: "POST",
      headers: this.buildHeaders(token),
      body: { body: params.body },
      secrets: [token],
    });
    if (!isRecord(raw)) {
      throw new IntegrationError(this.provider, "GitHub create comment response was malformed", {
        code: "INVALID_RESPONSE",
      });
    }
    const idVal = raw["id"];
    if (typeof idVal !== "number" && typeof idVal !== "string") {
      throw new IntegrationError(this.provider, "GitHub create comment response missing id", {
        code: "INVALID_RESPONSE",
      });
    }
    const url = readString(raw, "html_url") ?? readString(raw, "url");
    return url === undefined
      ? { commentId: String(idVal) }
      : { commentId: String(idVal), url };
  }

  private buildHeaders(token: string): Record<string, string> {
    return {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
    };
  }

  private parseIssue(raw: Record<string, unknown>): IssueRecord {
    const num = readNumber(raw, "number");
    const rawId = raw["id"];
    const id = rawId !== undefined ? String(rawId) : String(num ?? "");
    const key = num !== undefined ? `#${num}` : id;
    const title = readString(raw, "title") ?? "";
    const description = readString(raw, "body");
    const state = readString(raw, "state") ?? "unknown";
    const url = readString(raw, "html_url") ?? readString(raw, "url");
    const labelsRaw = readArray(raw, "labels") ?? [];
    const labels = labelsRaw
      .map((entry) => (typeof entry === "string" ? entry : isRecord(entry) ? readString(entry, "name") : undefined))
      .filter((name): name is string => name !== undefined && name.length > 0);
    const assigneeObj = readRecord(raw, "assignee");
    const assignee = assigneeObj ? readString(assigneeObj, "login") : undefined;
    const createdAt = readString(raw, "created_at");
    const updatedAt = readString(raw, "updated_at");

    return {
      provider: this.provider,
      id,
      key,
      title,
      state,
      ...(description !== undefined ? { description } : {}),
      ...(url !== undefined ? { url } : {}),
      ...(labels.length > 0 ? { labels } : {}),
      ...(assignee !== undefined ? { assignee } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
    };
  }
}

export interface GitLabIssueTrackerAdapterOptions {
  readonly apiBaseUrl?: string;
  readonly tokenProvider?: () => string | undefined;
  readonly fetchImpl?: IntegrationFetchLike;
}

/**
 * Pure fetch-based GitLab Issues REST API v4 adapter.
 */
export class GitLabIssueTrackerAdapter implements IssueTrackerAdapter {
  readonly provider = "gitlab" as const;

  private readonly apiBaseUrl: string;
  private readonly tokenProvider?: () => string | undefined;
  private readonly fetchImpl: IntegrationFetchLike;

  constructor(options: GitLabIssueTrackerAdapterOptions = {}) {
    this.apiBaseUrl = normalizeBaseUrl(
      this.provider,
      options.apiBaseUrl ?? "https://gitlab.com",
    );
    if (options.tokenProvider !== undefined) {
      this.tokenProvider = options.tokenProvider;
    }
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async searchIssues(params: IssueSearchParams): Promise<readonly IssueRecord[]> {
    const token = resolveRequiredToken(this.provider, this.tokenProvider, [
      "GITLAB_TOKEN",
      "GL_TOKEN",
    ]);
    const project = this.requireProject(params.projectOrRepo);
    const qs = new URLSearchParams();
    if (params.state !== undefined && params.state.trim().length > 0) {
      qs.set("state", params.state.trim());
    }
    if (params.query !== undefined && params.query.trim().length > 0) {
      qs.set("search", params.query.trim());
    }
    if (params.labels !== undefined && params.labels.length > 0) {
      qs.set("labels", params.labels.join(","));
    }
    qs.set("per_page", String(params.limit ?? 25));

    const raw = await requestTrackerJson({
      provider: this.provider,
      fetchImpl: this.fetchImpl,
      url: `${this.apiBaseUrl}/api/v4/projects/${encodeURIComponent(project)}/issues?${qs.toString()}`,
      method: "GET",
      headers: this.buildHeaders(token),
      secrets: [token],
    });
    if (!Array.isArray(raw)) {
      throw new IntegrationError(this.provider, "GitLab list issues response was not an array", {
        code: "INVALID_RESPONSE",
      });
    }
    return raw.filter(isRecord).map((entry) => this.parseIssue(entry));
  }

  async getIssue(
    issueIdOrKey: string,
    projectOrRepo?: string,
  ): Promise<IssueRecord | undefined> {
    const token = resolveRequiredToken(this.provider, this.tokenProvider, [
      "GITLAB_TOKEN",
      "GL_TOKEN",
    ]);
    const project = this.requireProject(projectOrRepo);
    try {
      const raw = await requestTrackerJson({
        provider: this.provider,
        fetchImpl: this.fetchImpl,
        url: `${this.apiBaseUrl}/api/v4/projects/${encodeURIComponent(project)}/issues/${encodeURIComponent(issueIdOrKey)}`,
        method: "GET",
        headers: this.buildHeaders(token),
        secrets: [token],
      });
      if (!isRecord(raw)) {
        throw new IntegrationError(this.provider, "GitLab issue response was malformed", {
          code: "INVALID_RESPONSE",
        });
      }
      return this.parseIssue(raw);
    } catch (error) {
      if (error instanceof IntegrationError && error.statusCode === 404) {
        return undefined;
      }
      throw error;
    }
  }

  async createIssue(params: CreateIssueParams): Promise<IssueRecord> {
    const token = resolveRequiredToken(this.provider, this.tokenProvider, [
      "GITLAB_TOKEN",
      "GL_TOKEN",
    ]);
    const project = this.requireProject(params.projectOrRepo);
    const body: Record<string, unknown> = { title: params.title };
    if (params.description !== undefined) {
      body["description"] = params.description;
    }
    if (params.labels !== undefined && params.labels.length > 0) {
      body["labels"] = params.labels.join(",");
    }

    const raw = await requestTrackerJson({
      provider: this.provider,
      fetchImpl: this.fetchImpl,
      url: `${this.apiBaseUrl}/api/v4/projects/${encodeURIComponent(project)}/issues`,
      method: "POST",
      headers: this.buildHeaders(token),
      body,
      secrets: [token],
    });
    if (!isRecord(raw)) {
      throw new IntegrationError(this.provider, "GitLab create issue response was malformed", {
        code: "INVALID_RESPONSE",
      });
    }
    return this.parseIssue(raw);
  }

  async commentIssue(
    params: IssueCommentParams,
  ): Promise<{ readonly commentId: string; readonly url?: string }> {
    const token = resolveRequiredToken(this.provider, this.tokenProvider, [
      "GITLAB_TOKEN",
      "GL_TOKEN",
    ]);
    const project = this.requireProject(params.projectOrRepo);
    const raw = await requestTrackerJson({
      provider: this.provider,
      fetchImpl: this.fetchImpl,
      url: `${this.apiBaseUrl}/api/v4/projects/${encodeURIComponent(project)}/issues/${encodeURIComponent(params.issueIdOrKey)}/notes`,
      method: "POST",
      headers: this.buildHeaders(token),
      body: { body: params.body },
      secrets: [token],
    });
    if (!isRecord(raw)) {
      throw new IntegrationError(this.provider, "GitLab create note response was malformed", {
        code: "INVALID_RESPONSE",
      });
    }
    const idVal = raw["id"];
    if (typeof idVal !== "number" && typeof idVal !== "string") {
      throw new IntegrationError(this.provider, "GitLab create note response missing id", {
        code: "INVALID_RESPONSE",
      });
    }
    const url = readString(raw, "web_url") ?? readString(raw, "url");
    return url === undefined
      ? { commentId: String(idVal) }
      : { commentId: String(idVal), url };
  }

  private requireProject(projectOrRepo: string | undefined): string {
    const trimmed = projectOrRepo?.trim();
    if (!trimmed) {
      throw new IntegrationError(
        this.provider,
        "projectOrRepo is required for GitLab issue tracker operations",
        { code: "INVALID_REPO" },
      );
    }
    return trimmed;
  }

  private buildHeaders(token: string): Record<string, string> {
    return {
      Accept: "application/json",
      "PRIVATE-TOKEN": token,
    };
  }

  private parseIssue(raw: Record<string, unknown>): IssueRecord {
    const iid = readNumber(raw, "iid");
    const rawId = raw["id"];
    const id = rawId !== undefined ? String(rawId) : String(iid ?? "");
    const key = iid !== undefined ? `#${iid}` : id;
    const title = readString(raw, "title") ?? "";
    const description = readString(raw, "description");
    const state = readString(raw, "state") ?? "unknown";
    const url = readString(raw, "web_url") ?? readString(raw, "url");
    const labelsRaw = readArray(raw, "labels") ?? [];
    const labels = labelsRaw.filter((l): l is string => typeof l === "string");
    const assigneeObj = readRecord(raw, "assignee");
    const assignee = assigneeObj ? readString(assigneeObj, "username") : undefined;
    const createdAt = readString(raw, "created_at");
    const updatedAt = readString(raw, "updated_at");

    return {
      provider: this.provider,
      id,
      key,
      title,
      state,
      ...(description !== undefined ? { description } : {}),
      ...(url !== undefined ? { url } : {}),
      ...(labels.length > 0 ? { labels } : {}),
      ...(assignee !== undefined ? { assignee } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
    };
  }
}

export interface AzureDevOpsIssueTrackerAdapterOptions {
  readonly apiBaseUrl?: string;
  readonly authMode?: "pat" | "bearer";
  readonly tokenProvider?: () => string | undefined;
  readonly fetchImpl?: IntegrationFetchLike;
}

/**
 * Pure fetch-based Azure DevOps Work Item Tracking (7.1) issue tracker adapter.
 */
export class AzureDevOpsIssueTrackerAdapter implements IssueTrackerAdapter {
  readonly provider = "azure-devops" as const;

  private readonly apiBaseUrl: string;
  private readonly authMode: "pat" | "bearer";
  private readonly tokenProvider?: () => string | undefined;
  private readonly fetchImpl: IntegrationFetchLike;

  constructor(options: AzureDevOpsIssueTrackerAdapterOptions = {}) {
    this.apiBaseUrl = normalizeBaseUrl(
      this.provider,
      options.apiBaseUrl ?? "https://dev.azure.com",
    );
    this.authMode = options.authMode ?? "pat";
    if (options.tokenProvider !== undefined) {
      this.tokenProvider = options.tokenProvider;
    }
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async searchIssues(params: IssueSearchParams): Promise<readonly IssueRecord[]> {
    const token = resolveRequiredToken(this.provider, this.tokenProvider, [
      "AZURE_DEVOPS_EXT_PAT",
      "SYSTEM_ACCESSTOKEN",
    ]);
    const { owner: org, repo: project } = splitOwnerRepo(
      this.provider,
      params.projectOrRepo,
    );
    const { headers, secrets } = this.buildAuth(token);
    const clauses = [`[System.TeamProject] = '${project.replaceAll("'", "''")}'`];
    if (params.state !== undefined && params.state.trim().length > 0) {
      clauses.push(`[System.State] = '${params.state.trim().replaceAll("'", "''")}'`);
    }
    if (params.query !== undefined && params.query.trim().length > 0) {
      clauses.push(
        `[System.Title] CONTAINS '${params.query.trim().replaceAll("'", "''")}'`,
      );
    }
    const wiqlQuery = `SELECT [System.Id] FROM WorkItems WHERE ${clauses.join(" AND ")}`;

    const wiqlRaw = await requestTrackerJson({
      provider: this.provider,
      fetchImpl: this.fetchImpl,
      url: `${this.apiBaseUrl}/${encodeURIComponent(org)}/${encodeURIComponent(project)}/_apis/wit/wiql?api-version=7.1`,
      method: "POST",
      headers,
      body: { query: wiqlQuery },
      secrets,
    });
    if (!isRecord(wiqlRaw)) {
      throw new IntegrationError(this.provider, "ADO WIQL response was malformed", {
        code: "INVALID_RESPONSE",
      });
    }
    const workItemsRef = readArray(wiqlRaw, "workItems") ?? [];
    const ids = workItemsRef
      .filter(isRecord)
      .map((entry) => readNumber(entry, "id"))
      .filter((id): id is number => id !== undefined)
      .slice(0, params.limit ?? 25);
    if (ids.length === 0) {
      return [];
    }

    const detailsRaw = await requestTrackerJson({
      provider: this.provider,
      fetchImpl: this.fetchImpl,
      url: `${this.apiBaseUrl}/${encodeURIComponent(org)}/${encodeURIComponent(project)}/_apis/wit/workitems?ids=${ids.join(",")}&api-version=7.1`,
      method: "GET",
      headers,
      secrets,
    });
    if (!isRecord(detailsRaw)) {
      throw new IntegrationError(this.provider, "ADO work items response was malformed", {
        code: "INVALID_RESPONSE",
      });
    }
    const value = readArray(detailsRaw, "value") ?? [];
    return value.filter(isRecord).map((entry) => this.parseWorkItem(entry));
  }

  async getIssue(
    issueIdOrKey: string,
    projectOrRepo?: string,
  ): Promise<IssueRecord | undefined> {
    const token = resolveRequiredToken(this.provider, this.tokenProvider, [
      "AZURE_DEVOPS_EXT_PAT",
      "SYSTEM_ACCESSTOKEN",
    ]);
    const { owner: org, repo: project } = splitOwnerRepo(this.provider, projectOrRepo);
    const { headers, secrets } = this.buildAuth(token);
    try {
      const raw = await requestTrackerJson({
        provider: this.provider,
        fetchImpl: this.fetchImpl,
        url: `${this.apiBaseUrl}/${encodeURIComponent(org)}/${encodeURIComponent(project)}/_apis/wit/workitems/${encodeURIComponent(issueIdOrKey)}?api-version=7.1`,
        method: "GET",
        headers,
        secrets,
      });
      if (!isRecord(raw)) {
        throw new IntegrationError(this.provider, "ADO work item response was malformed", {
          code: "INVALID_RESPONSE",
        });
      }
      return this.parseWorkItem(raw);
    } catch (error) {
      if (error instanceof IntegrationError && error.statusCode === 404) {
        return undefined;
      }
      throw error;
    }
  }

  async createIssue(params: CreateIssueParams): Promise<IssueRecord> {
    const token = resolveRequiredToken(this.provider, this.tokenProvider, [
      "AZURE_DEVOPS_EXT_PAT",
      "SYSTEM_ACCESSTOKEN",
    ]);
    const { owner: org, repo: project } = splitOwnerRepo(
      this.provider,
      params.projectOrRepo,
    );
    const { headers, secrets } = this.buildAuth(token);
    const ops: Array<Record<string, unknown>> = [
      { op: "add", path: "/fields/System.Title", value: params.title },
    ];
    if (params.description !== undefined) {
      ops.push({
        op: "add",
        path: "/fields/System.Description",
        value: params.description,
      });
    }
    if (params.labels !== undefined && params.labels.length > 0) {
      ops.push({
        op: "add",
        path: "/fields/System.Tags",
        value: params.labels.join("; "),
      });
    }
    if (params.assignee !== undefined) {
      ops.push({
        op: "add",
        path: "/fields/System.AssignedTo",
        value: params.assignee,
      });
    }

    const raw = await requestTrackerJson({
      provider: this.provider,
      fetchImpl: this.fetchImpl,
      url: `${this.apiBaseUrl}/${encodeURIComponent(org)}/${encodeURIComponent(project)}/_apis/wit/workitems/$Task?api-version=7.1`,
      method: "POST",
      headers,
      body: ops,
      contentType: "application/json-patch+json",
      secrets,
    });
    if (!isRecord(raw)) {
      throw new IntegrationError(this.provider, "ADO create work item response was malformed", {
        code: "INVALID_RESPONSE",
      });
    }
    return this.parseWorkItem(raw);
  }

  async commentIssue(
    params: IssueCommentParams,
  ): Promise<{ readonly commentId: string; readonly url?: string }> {
    const token = resolveRequiredToken(this.provider, this.tokenProvider, [
      "AZURE_DEVOPS_EXT_PAT",
      "SYSTEM_ACCESSTOKEN",
    ]);
    const { owner: org, repo: project } = splitOwnerRepo(
      this.provider,
      params.projectOrRepo,
    );
    const { headers, secrets } = this.buildAuth(token);
    const raw = await requestTrackerJson({
      provider: this.provider,
      fetchImpl: this.fetchImpl,
      url: `${this.apiBaseUrl}/${encodeURIComponent(org)}/${encodeURIComponent(project)}/_apis/wit/workitems/${encodeURIComponent(params.issueIdOrKey)}/comments?api-version=7.1-preview.4`,
      method: "POST",
      headers,
      body: { text: params.body },
      secrets,
    });
    if (!isRecord(raw)) {
      throw new IntegrationError(this.provider, "ADO comment response was malformed", {
        code: "INVALID_RESPONSE",
      });
    }
    const idVal = raw["id"];
    if (typeof idVal !== "number" && typeof idVal !== "string") {
      throw new IntegrationError(this.provider, "ADO comment response missing id", {
        code: "INVALID_RESPONSE",
      });
    }
    const url = readString(raw, "url");
    return url === undefined
      ? { commentId: String(idVal) }
      : { commentId: String(idVal), url };
  }

  private buildAuth(token: string): {
    readonly headers: Record<string, string>;
    readonly secrets: readonly (string | undefined)[];
  } {
    if (this.authMode === "bearer") {
      return {
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${token}`,
        },
        secrets: [token],
      };
    }
    const encoded = Buffer.from(`:${token}`, "utf8").toString("base64");
    return {
      headers: {
        Accept: "application/json",
        Authorization: `Basic ${encoded}`,
      },
      secrets: [token, encoded],
    };
  }

  private parseWorkItem(raw: Record<string, unknown>): IssueRecord {
    const rawId = raw["id"];
    const id = rawId !== undefined ? String(rawId) : "";
    const fields = readRecord(raw, "fields") ?? {};
    const title = readString(fields, "System.Title") ?? "";
    const description = readString(fields, "System.Description");
    const state = readString(fields, "System.State") ?? "unknown";
    const tagsRaw = readString(fields, "System.Tags");
    const labels =
      tagsRaw !== undefined && tagsRaw.trim().length > 0
        ? tagsRaw
            .split(";")
            .map((t) => t.trim())
            .filter((t) => t.length > 0)
        : [];
    const assignedToObj = readRecord(fields, "System.AssignedTo");
    const assignee = assignedToObj
      ? (readString(assignedToObj, "displayName") ?? readString(assignedToObj, "uniqueName"))
      : readString(fields, "System.AssignedTo");
    const links = readRecord(raw, "_links");
    const htmlLink = links ? readRecord(links, "html") : undefined;
    const url =
      (htmlLink ? readString(htmlLink, "href") : undefined) ?? readString(raw, "url");
    const createdAt = readString(fields, "System.CreatedDate");
    const updatedAt = readString(fields, "System.ChangedDate");

    return {
      provider: this.provider,
      id,
      key: id,
      title,
      state,
      ...(description !== undefined ? { description } : {}),
      ...(url !== undefined ? { url } : {}),
      ...(labels.length > 0 ? { labels } : {}),
      ...(assignee !== undefined ? { assignee } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
    };
  }
}

export interface CreateIssueTrackerRegistryOptions {
  readonly adapters?: readonly IssueTrackerAdapter[];
  readonly linear?: LinearIssueTrackerAdapterOptions;
  readonly jira?: JiraIssueTrackerAdapterOptions;
  readonly github?: GitHubIssueTrackerAdapterOptions;
  readonly gitlab?: GitLabIssueTrackerAdapterOptions;
  readonly azureDevOps?: AzureDevOpsIssueTrackerAdapterOptions;
}

/**
 * Default in-memory IssueTrackerRegistry that fails closed when a provider is unregistered.
 */
export class DefaultIssueTrackerRegistry implements IssueTrackerRegistry {
  private readonly adapters = new Map<IssueTrackerProvider, IssueTrackerAdapter>();

  constructor(adapters: readonly IssueTrackerAdapter[] = []) {
    for (const adapter of adapters) {
      this.adapters.set(adapter.provider, adapter);
    }
  }

  get(provider: IssueTrackerProvider): IssueTrackerAdapter {
    const adapter = this.adapters.get(provider);
    if (!adapter) {
      throw new IntegrationError(
        provider,
        `No issue tracker adapter registered for "${provider}"`,
        { code: "TRACKER_NOT_REGISTERED" },
      );
    }
    return adapter;
  }

  has(provider: IssueTrackerProvider): boolean {
    return this.adapters.has(provider);
  }

  listProviders(): readonly IssueTrackerProvider[] {
    return [...this.adapters.keys()];
  }
}

/**
 * Builds an IssueTrackerRegistry populated with default Linear, Jira, GitHub, GitLab, and Azure DevOps adapters.
 */
export function createIssueTrackerRegistry(
  options: CreateIssueTrackerRegistryOptions = {},
): IssueTrackerRegistry {
  if (options.adapters !== undefined) {
    return new DefaultIssueTrackerRegistry(options.adapters);
  }
  return new DefaultIssueTrackerRegistry([
    new LinearIssueTrackerAdapter(options.linear),
    new JiraIssueTrackerAdapter(options.jira),
    new GitHubIssueTrackerAdapter(options.github),
    new GitLabIssueTrackerAdapter(options.gitlab),
    new AzureDevOpsIssueTrackerAdapter(options.azureDevOps),
  ]);
}
