import { describe, expect, it } from "vitest";
import type {
  CompiledFactory,
  ForgeAdapter,
  ForgeRegistry,
  ForgeType,
  GateCheckpoint,
  WorkItemRecord,
} from "../../src/contracts/index.js";
import {
  AzureDevOpsIssueTrackerAdapter,
  DefaultIssueTrackerRegistry,
  DefaultNotificationDispatcher,
  GitHubIssueTrackerAdapter,
  GitLabIssueTrackerAdapter,
  IntegrationError,
  JiraIssueTrackerAdapter,
  LinearIssueTrackerAdapter,
  createIssueTrackerRegistry,
  createNotificationDispatcher,
} from "../../src/integrations/index.js";

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createSamplePayload(): {
  readonly factory: CompiledFactory;
  readonly workItem: WorkItemRecord;
  readonly gate: GateCheckpoint;
  readonly stageName: string;
  readonly dashboardUrl: string;
} {
  const factory: CompiledFactory = {
    rootDir: "/tmp/factory",
    schemaVersion: "0.2.0",
    name: "test-factory",
    codeForges: ["github", "gitlab"],
    repositories: [],
    secrets: [],
    mcpServers: {},
    hooks: [],
    foremanWorker: "foreman",
    workers: {},
    runners: {},
    automations: {},
    webhooks: {},
    scorers: {},
    benchmarks: {},
    sharedSkillPaths: [],
    diagnostics: [],
  };
  const workItem: WorkItemRecord = {
    id: "wi-123",
    factoryName: "test-factory",
    title: "Ship billing fix",
    prompt: "Fix invoice rounding",
    status: "waiting_human",
    entryType: "foreman",
    entryTarget: "foreman",
    context: {},
    openGateId: "gate-456",
    artifacts: [
      {
        id: "art-1",
        kind: "PULL_REQUEST",
        title: "PR #42",
        uri: "https://github.com/acme/turbo/pull/42",
        metadata: { forge: "github", owner: "acme", repo: "turbo", prNumber: 42 },
        createdAt: "2026-12-19T00:00:00Z",
      },
    ],
    createdAt: "2026-12-19T00:00:00Z",
    updatedAt: "2026-12-19T00:00:00Z",
  };
  const gate: GateCheckpoint = {
    id: "gate-456",
    workItemId: "wi-123",
    stageName: "work",
    gateName: "handoff",
    prompt: "Approve sensitive billing change?",
    expectedOutputs: "approved or changes_requested",
    status: "open",
    openedAt: "2026-12-19T00:05:00Z",
  };
  return {
    factory,
    workItem,
    gate,
    stageName: "work",
    dashboardUrl: "https://turbo.example.test/work-items/wi-123",
  };
}

describe("IssueTrackerRegistry adapters", () => {
  it("supports Linear GraphQL search, get, create, and comment", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const adapter = new LinearIssueTrackerAdapter({
      apiBaseUrl: "https://linear.test/graphql",
      tokenProvider: () => "lin_api_secret",
      fetchImpl: async (url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        calls.push({ url, body });
        const query = String(body["query"] ?? "");
        if (query.includes("SearchIssues")) {
          return jsonResponse({
            data: {
              issues: {
                nodes: [
                  {
                    id: "lin-1",
                    identifier: "ENG-42",
                    title: "Fix retry backoff",
                    description: "Use jitter",
                    url: "https://linear.app/acme/issue/ENG-42",
                    state: { name: "In Progress" },
                    assignee: { name: "Alice" },
                    labels: { nodes: [{ name: "bug" }] },
                  },
                ],
              },
            },
          });
        }
        if (query.includes("GetIssue")) {
          return jsonResponse({ data: { issue: null } });
        }
        if (query.includes("CreateIssue")) {
          return jsonResponse({
            data: {
              issueCreate: {
                success: true,
                issue: {
                  id: "lin-2",
                  identifier: "ENG-43",
                  title: "New sub-task",
                  state: { name: "Todo" },
                  labels: { nodes: [] },
                },
              },
            },
          });
        }
        return jsonResponse({
          data: {
            commentCreate: {
              success: true,
              comment: { id: "cmt-1", url: "https://linear.app/cmt-1" },
            },
          },
        });
      },
    });

    const found = await adapter.searchIssues({
      provider: "linear",
      projectOrRepo: "ENG",
      query: "retry",
      labels: ["bug"],
    });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      provider: "linear",
      id: "lin-1",
      key: "ENG-42",
      state: "In Progress",
      labels: ["bug"],
    });

    expect(await adapter.getIssue("missing")).toBeUndefined();

    const created = await adapter.createIssue({
      provider: "linear",
      projectOrRepo: "team-id-1",
      title: "New sub-task",
      description: "Details",
      parentIssueId: "lin-1",
    });
    expect(created.key).toBe("ENG-43");

    const comment = await adapter.commentIssue({
      provider: "linear",
      issueIdOrKey: "lin-2",
      body: "Started work",
    });
    expect(comment).toEqual({
      commentId: "cmt-1",
      url: "https://linear.app/cmt-1",
    });
    expect(calls).toHaveLength(4);
  });

  it("supports Jira REST API v3 search, get, create, and comment with Basic auth", async () => {
    const headersSeen: string[] = [];
    const adapter = new JiraIssueTrackerAdapter({
      apiBaseUrl: "https://jira.test",
      email: "bot@acme.test",
      tokenProvider: () => "jira_secret_tok",
      fetchImpl: async (url, init) => {
        const headers = init?.headers as Record<string, string>;
        headersSeen.push(headers["Authorization"] ?? "");
        if (url.includes("/rest/api/3/search?")) {
          return jsonResponse({
            issues: [
              {
                id: "1001",
                key: "OPS-7",
                fields: {
                  summary: "Alert noise reduction",
                  description: {
                    type: "doc",
                    content: [{ type: "paragraph", content: [{ type: "text", text: "Trim duplicates" }] }],
                  },
                  status: { name: "Open" },
                  labels: ["ops"],
                  assignee: { displayName: "Bob" },
                },
              },
            ],
          });
        }
        if (url.endsWith("/rest/api/3/issue/OPS-404")) {
          return jsonResponse({ errorMessages: ["Not found"] }, 404);
        }
        if (url.endsWith("/rest/api/3/issue") && init?.method === "POST") {
          return jsonResponse({ id: "1002", key: "OPS-8" }, 201);
        }
        if (url.endsWith("/rest/api/3/issue/OPS-8/comment")) {
          return jsonResponse({ id: "501", self: "https://jira.test/comment/501" }, 201);
        }
        return jsonResponse({}, 404);
      },
    });

    const found = await adapter.searchIssues({
      provider: "jira",
      projectOrRepo: "OPS",
      state: "Open",
      query: "Alert",
    });
    expect(found[0]).toMatchObject({
      provider: "jira",
      key: "OPS-7",
      title: "Alert noise reduction",
      description: "Trim duplicates",
      assignee: "Bob",
    });
    expect(headersSeen[0]).toBe(
      `Basic ${Buffer.from("bot@acme.test:jira_secret_tok", "utf8").toString("base64")}`,
    );

    expect(await adapter.getIssue("OPS-404")).toBeUndefined();

    const created = await adapter.createIssue({
      provider: "jira",
      projectOrRepo: "OPS",
      title: "Follow-up task",
      description: "Body",
    });
    expect(created.key).toBe("OPS-8");

    const comment = await adapter.commentIssue({
      provider: "jira",
      issueIdOrKey: "OPS-8",
      body: "Comment text",
    });
    expect(comment.commentId).toBe("501");
  });

  it("supports GitHub, GitLab, and Azure DevOps issue tracker adapters and redacts tokens", async () => {
    const ghAdapter = new GitHubIssueTrackerAdapter({
      apiBaseUrl: "https://gh.test",
      tokenProvider: () => "gh_tok_secret",
      fetchImpl: async (url, init) => {
        if (url.includes("/issues?") && init?.method === "GET") {
          return jsonResponse([
            {
              id: 1,
              number: 11,
              title: "Real issue",
              body: "Fix bug",
              state: "open",
              html_url: "https://github.com/acme/turbo/issues/11",
              labels: [{ name: "triage" }],
            },
            {
              id: 2,
              number: 12,
              title: "A PR not an issue",
              state: "open",
              pull_request: {},
            },
          ]);
        }
        if (url.endsWith("/issues/999")) {
          return jsonResponse({ message: "Bad token gh_tok_secret" }, 401);
        }
        if (url.endsWith("/issues") && init?.method === "POST") {
          return jsonResponse({ id: 3, number: 13, title: "Created GH", state: "open" }, 201);
        }
        if (url.endsWith("/issues/13/comments")) {
          return jsonResponse({ id: 77, html_url: "https://github.com/c/77" }, 201);
        }
        return jsonResponse({}, 404);
      },
    });

    const ghIssues = await ghAdapter.searchIssues({
      provider: "github",
      projectOrRepo: "acme/turbo",
      query: "Real",
    });
    expect(ghIssues).toHaveLength(1);
    expect(ghIssues[0]?.key).toBe("#11");

    let ghErr: unknown;
    try {
      await ghAdapter.getIssue("999", "acme/turbo");
    } catch (error) {
      ghErr = error;
    }
    expect(ghErr).toBeInstanceOf(IntegrationError);
    expect((ghErr as Error).message).not.toContain("gh_tok_secret");
    expect((ghErr as Error).message).toContain("[REDACTED]");

    const ghCreated = await ghAdapter.createIssue({
      provider: "github",
      projectOrRepo: "acme/turbo",
      title: "Created GH",
    });
    expect(ghCreated.key).toBe("#13");
    const ghComment = await ghAdapter.commentIssue({
      provider: "github",
      projectOrRepo: "acme/turbo",
      issueIdOrKey: "13",
      body: "Note",
    });
    expect(ghComment.commentId).toBe("77");

    const glAdapter = new GitLabIssueTrackerAdapter({
      apiBaseUrl: "https://gl.test",
      tokenProvider: () => "gl_tok_secret",
      fetchImpl: async (url, init) => {
        if (url.includes("/issues?") && init?.method === "GET") {
          return jsonResponse([
            { id: 10, iid: 4, title: "GL bug", state: "opened", labels: ["backend"] },
          ]);
        }
        if (url.endsWith("/issues") && init?.method === "POST") {
          return jsonResponse({ id: 11, iid: 5, title: "GL created", state: "opened" }, 201);
        }
        if (url.endsWith("/issues/5/notes")) {
          return jsonResponse({ id: 88 }, 201);
        }
        return jsonResponse({}, 404);
      },
    });
    const glIssues = await glAdapter.searchIssues({
      provider: "gitlab",
      projectOrRepo: "acme/platform",
    });
    expect(glIssues[0]?.key).toBe("#4");
    const glCreated = await glAdapter.createIssue({
      provider: "gitlab",
      projectOrRepo: "acme/platform",
      title: "GL created",
    });
    expect(glCreated.key).toBe("#5");
    expect(
      (
        await glAdapter.commentIssue({
          provider: "gitlab",
          projectOrRepo: "acme/platform",
          issueIdOrKey: "5",
          body: "GL note",
        })
      ).commentId,
    ).toBe("88");

    const adoAdapter = new AzureDevOpsIssueTrackerAdapter({
      apiBaseUrl: "https://ado.test",
      tokenProvider: () => "ado_pat_secret",
      fetchImpl: async (url, init) => {
        if (url.includes("/_apis/wit/wiql?")) {
          return jsonResponse({ workItems: [{ id: 101 }] });
        }
        if (url.includes("/_apis/wit/workitems?ids=101")) {
          return jsonResponse({
            value: [
              {
                id: 101,
                fields: {
                  "System.Title": "ADO task",
                  "System.State": "Active",
                  "System.Tags": "alpha; beta",
                },
              },
            ],
          });
        }
        if (url.includes("/_apis/wit/workitems/$Task?")) {
          return jsonResponse({
            id: 102,
            fields: {
              "System.Title": "New ADO task",
              "System.State": "New",
            },
          });
        }
        if (url.includes("/_apis/wit/workitems/102/comments?")) {
          return jsonResponse({ id: 901 });
        }
        return jsonResponse({}, 404);
      },
    });
    const adoIssues = await adoAdapter.searchIssues({
      provider: "azure-devops",
      projectOrRepo: "org/project",
      state: "Active",
    });
    expect(adoIssues[0]).toMatchObject({
      provider: "azure-devops",
      id: "101",
      labels: ["alpha", "beta"],
    });
    const adoCreated = await adoAdapter.createIssue({
      provider: "azure-devops",
      projectOrRepo: "org/project",
      title: "New ADO task",
    });
    expect(adoCreated.id).toBe("102");
    expect(
      (
        await adoAdapter.commentIssue({
          provider: "azure-devops",
          projectOrRepo: "org/project",
          issueIdOrKey: "102",
          body: "ADO comment",
        })
      ).commentId,
    ).toBe("901");

    const registry = createIssueTrackerRegistry();
    expect(registry.listProviders().sort()).toEqual([
      "azure-devops",
      "github",
      "gitlab",
      "jira",
      "linear",
    ]);
    const emptyRegistry = new DefaultIssueTrackerRegistry();
    expect(emptyRegistry.has("linear")).toBe(false);
    expect(() => emptyRegistry.get("linear")).toThrow(IntegrationError);
  });
});

describe("DefaultNotificationDispatcher", () => {
  it("delivers gate-open notifications to Slack webhook, MS Teams, and Forge PR comments with error isolation", async () => {
    const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
    const comments: string[] = [];

    const fakeForge: ForgeAdapter = {
      forge: "github",
      async pushBranch() {
        return { pushed: true, commitSha: "sha" };
      },
      async openOrUpdatePullRequest() {
        throw new Error("unused");
      },
      async getPullRequest() {
        throw new Error("unused");
      },
      async postComment(params) {
        comments.push(`${params.repo.owner}/${params.repo.repo}#${params.prNumber}:${params.body}`);
        return { commentId: "c-42" };
      },
      async mergePullRequest() {
        return { merged: true };
      },
    };
    const forgeRegistry: ForgeRegistry = {
      get(forge: ForgeType) {
        if (forge !== "github") {
          throw new Error(`missing ${forge}`);
        }
        return fakeForge;
      },
      has(forge: ForgeType) {
        return forge === "github";
      },
    };

    const dispatcher = createNotificationDispatcher({
      slackWebhookUrl: "https://hooks.slack.test/services/SECRET",
      teamsWebhookUrl: "https://teams.test/webhook/SECRET",
      forgeRegistry,
      fetchImpl: async (url, init) => {
        sent.push({
          url,
          body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        });
        if (url.includes("teams.test")) {
          return new Response("boom https://teams.test/webhook/SECRET", { status: 500 });
        }
        return new Response("ok", { status: 200 });
      },
    });
    expect(dispatcher).toBeInstanceOf(DefaultNotificationDispatcher);

    const results = await dispatcher.notifyGateOpened(createSamplePayload());
    expect(results).toHaveLength(3);
    expect(results[0]).toEqual({ channel: "slack", delivered: true });
    expect(results[1]?.channel).toBe("microsoft-teams");
    expect(results[1]?.delivered).toBe(false);
    expect(results[1]?.error).not.toContain("https://teams.test/webhook/SECRET");
    expect(results[1]?.error).toContain("[REDACTED]");
    expect(results[2]).toEqual({
      channel: "forge-comment",
      delivered: true,
      messageId: "c-42",
    });

    expect(sent[0]?.body["text"]).toContain("wi-123");
    expect(sent[0]?.body["text"]).toContain("Ship billing fix");
    expect(sent[0]?.body["text"]).toContain("https://turbo.example.test/work-items/wi-123");
    expect(comments[0]).toContain("acme/turbo#42:");
    expect(comments[0]).toContain("handoff");
  });

  it("supports Slack chat.postMessage bot token delivery", async () => {
    let authHeader = "";
    const dispatcher = createNotificationDispatcher({
      slackBotToken: "xoxb-secret-token",
      slackChannel: "C12345",
      fetchImpl: async (url, init) => {
        expect(url).toBe("https://slack.com/api/chat.postMessage");
        const headers = init?.headers as Record<string, string>;
        authHeader = headers["Authorization"] ?? "";
        return jsonResponse({ ok: true, ts: "1700000000.000100" });
      },
    });

    const results = await dispatcher.notifyGateOpened(createSamplePayload());
    expect(authHeader).toBe("Bearer xoxb-secret-token");
    expect(results).toEqual([
      {
        channel: "slack",
        delivered: true,
        messageId: "1700000000.000100",
      },
    ]);
  });
});
