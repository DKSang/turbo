import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ForgeRepoCoordinate } from "../../src/contracts/index.js";
import {
  AzureDevOpsForgeAdapter,
  DefaultForgeRegistry,
  DefaultMergeGateEvaluator,
  ForgeError,
  GitHubForgeAdapter,
  GitLabForgeAdapter,
  createForgeRegistry,
  createMergeGateEvaluator,
  matchesSensitiveGlob,
} from "../../src/forges/index.js";

interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: unknown;
}

interface MockServerHandle {
  readonly baseUrl: string;
  readonly requests: RecordedRequest[];
  close(): Promise<void>;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

async function startMockServer(
  handler: (
    req: RecordedRequest,
    res: ServerResponse,
    parsedUrl: URL,
  ) => void,
): Promise<MockServerHandle> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    void (async () => {
      const rawBody = await readBody(req);
      let body: unknown = undefined;
      if (rawBody.trim().length > 0) {
        try {
          body = JSON.parse(rawBody) as unknown;
        } catch {
          body = rawBody;
        }
      }
      const recorded: RecordedRequest = {
        method: req.method ?? "GET",
        url: req.url ?? "/",
        headers: req.headers,
        body,
      };
      requests.push(recorded);
      const parsedUrl = new URL(recorded.url, "http://127.0.0.1");
      handler(recorded, res, parsedUrl);
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address() as AddressInfo;
  return {
    baseUrl: "http://127.0.0.1:" + String(address.port),
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
          } else {
            resolve();
          }
        });
      }),
  };
}

function git(args: readonly string[], cwd: string): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function createLocalGitFixture(): {
  readonly rootDir: string;
  readonly bareDir: string;
  readonly workDir: string;
} {
  const rootDir = mkdtempSync(join(tmpdir(), "open-factory-forges-"));
  const bareDir = join(rootDir, "remote.git");
  const workDir = join(rootDir, "work");

  git(["init", "--bare", bareDir], rootDir);
  git(["clone", bareDir, workDir], rootDir);
  git(["config", "user.email", "factory@example.test"], workDir);
  git(["config", "user.name", "Open Factory Test"], workDir);
  writeFileSync(join(workDir, "README.md"), "initial\n", "utf8");
  git(["add", "README.md"], workDir);
  git(["commit", "-m", "initial commit"], workDir);
  git(["branch", "-M", "main"], workDir);
  git(["push", "-u", "origin", "main"], workDir);

  return { rootDir, bareDir, workDir };
}

describe("Forge adapters and registry", () => {
  const servers: MockServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop();
      if (server) {
        await server.close();
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("pushes branches to a real bare git remote and refuses force push unless enabled", async () => {
    const fixture = createLocalGitFixture();
    tempDirs.push(fixture.rootDir);

    git(["checkout", "-b", "feat/handoff"], fixture.workDir);
    writeFileSync(join(fixture.workDir, "feature.txt"), "v1\n", "utf8");
    git(["add", "feature.txt"], fixture.workDir);
    git(["commit", "-m", "feature v1"], fixture.workDir);
    const expectedSha = git(["rev-parse", "HEAD"], fixture.workDir);

    const repo: ForgeRepoCoordinate = {
      forge: "github",
      owner: "acme",
      repo: "turbo",
      localPath: fixture.workDir,
    };

    const safeAdapter = new GitHubForgeAdapter({ tokenProvider: () => "ghp_test_token" });
    const pushed = await safeAdapter.pushBranch({
      repo,
      checkoutDir: fixture.workDir,
      branch: "feat/handoff",
    });
    expect(pushed).toEqual({ pushed: true, commitSha: expectedSha });

    const remoteSha = git(["rev-parse", "refs/heads/feat/handoff"], fixture.bareDir);
    expect(remoteSha).toBe(expectedSha);

    writeFileSync(join(fixture.workDir, "feature.txt"), "v1-amended\n", "utf8");
    git(["add", "feature.txt"], fixture.workDir);
    git(["commit", "--amend", "-m", "feature v1 amended"], fixture.workDir);
    const amendedSha = git(["rev-parse", "HEAD"], fixture.workDir);
    expect(amendedSha).not.toBe(expectedSha);

    await expect(
      safeAdapter.pushBranch({
        repo,
        checkoutDir: fixture.workDir,
        branch: "feat/handoff",
        force: true,
      }),
    ).rejects.toThrow(/allowForcePush is disabled/i);

    const forceAdapter = new GitHubForgeAdapter({
      tokenProvider: () => "ghp_test_token",
      allowForcePush: true,
    });
    const forcePushed = await forceAdapter.pushBranch({
      repo,
      checkoutDir: fixture.workDir,
      branch: "feat/handoff",
      force: true,
    });
    expect(forcePushed).toEqual({ pushed: true, commitSha: amendedSha });
    expect(git(["rev-parse", "refs/heads/feat/handoff"], fixture.bareDir)).toBe(amendedSha);

    const adoRepo: ForgeRepoCoordinate = {
      forge: "azure-devops",
      owner: "org/project",
      repo: "platform",
      localPath: fixture.workDir,
    };
    const adoAdapter = new AzureDevOpsForgeAdapter({ tokenProvider: () => "ado_pat_secret" });
    git(["checkout", "-b", "feat/ado"], fixture.workDir);
    writeFileSync(join(fixture.workDir, "ado.txt"), "ado\n", "utf8");
    git(["add", "ado.txt"], fixture.workDir);
    git(["commit", "-m", "ado commit"], fixture.workDir);
    const adoSha = git(["rev-parse", "HEAD"], fixture.workDir);

    const adoPush = await adoAdapter.pushBranch({
      repo: adoRepo,
      checkoutDir: fixture.workDir,
      branch: "feat/ado",
    });
    expect(adoPush).toEqual({ pushed: true, commitSha: adoSha });
    expect(git(["rev-parse", "refs/heads/feat/ado"], fixture.bareDir)).toBe(adoSha);
  });

  it("supports GitHub PR create, idempotent update, labels, comments, checks, and merged state mapping", async () => {
    interface MockGhPr {
      id: number;
      number: number;
      html_url: string;
      title: string;
      body: string;
      state: "open" | "closed";
      draft: boolean;
      merged: boolean;
      merged_at: string | null;
      mergeable: boolean;
      updated_at: string;
      head: { ref: string; sha: string };
      base: { ref: string };
      labels: string[];
    }

    const prs = new Map<number, MockGhPr>();
    let nextPrNumber = 42;
    let checkState: "pending" | "success" | "failure" = "pending";
    const ghSecret = "ghp_super_secret_value_12345";

    const server = await startMockServer((req, res, parsedUrl) => {
      if (parsedUrl.pathname === "/repos/acme/turbo/pulls" && req.method === "GET") {
        const headFilter = parsedUrl.searchParams.get("head");
        const baseFilter = parsedUrl.searchParams.get("base");
        const matches = [...prs.values()].filter((pr) => {
          return (
            pr.state === "open" &&
            (!headFilter || "acme:" + pr.head.ref === headFilter) &&
            (!baseFilter || pr.base.ref === baseFilter)
          );
        });
        sendJson(res, 200, matches);
        return;
      }

      if (parsedUrl.pathname === "/repos/acme/turbo/pulls" && req.method === "POST") {
        const payload = req.body as {
          title: string;
          body: string;
          head: string;
          base: string;
          draft?: boolean;
        };
        const num = nextPrNumber++;
        const pr: MockGhPr = {
          id: 9000 + num,
          number: num,
          html_url: "https://github.com/acme/turbo/pull/" + String(num),
          title: payload.title,
          body: payload.body,
          state: "open",
          draft: payload.draft ?? false,
          merged: false,
          merged_at: null,
          mergeable: true,
          updated_at: "2026-12-19T05:00:00Z",
          head: { ref: payload.head, sha: "abc123def456" },
          base: { ref: payload.base },
          labels: [],
        };
        prs.set(num, pr);
        sendJson(res, 201, pr);
        return;
      }

      const prMatch = /^\/repos\/acme\/turbo\/pulls\/(\d+)$/.exec(parsedUrl.pathname);
      if (prMatch) {
        const num = Number(prMatch[1]);
        const pr = prs.get(num);
        if (!pr) {
          sendJson(res, 404, { message: "Not Found" });
          return;
        }
        if (req.method === "PATCH") {
          const payload = req.body as { title?: string; body?: string; base?: string };
          if (payload.title !== undefined) {
            pr.title = payload.title;
          }
          if (payload.body !== undefined) {
            pr.body = payload.body;
          }
          if (payload.base !== undefined) {
            pr.base.ref = payload.base;
          }
          pr.updated_at = "2026-12-19T05:10:00Z";
        }
        sendJson(res, 200, pr);
        return;
      }

      const mergeMatch = /^\/repos\/acme\/turbo\/pulls\/(\d+)\/merge$/.exec(parsedUrl.pathname);
      if (mergeMatch && req.method === "PUT") {
        const num = Number(mergeMatch[1]);
        const pr = prs.get(num);
        if (!pr) {
          sendJson(res, 404, { message: "Not Found" });
          return;
        }
        pr.state = "closed";
        pr.merged = true;
        pr.merged_at = "2026-12-19T05:30:00Z";
        sendJson(res, 200, {
          sha: "mergedsha987654",
          merged: true,
          message: "Pull Request successfully merged",
        });
        return;
      }

      const labelsMatch = /^\/repos\/acme\/turbo\/issues\/(\d+)\/labels$/.exec(parsedUrl.pathname);
      if (labelsMatch && req.method === "POST") {
        const num = Number(labelsMatch[1]);
        const pr = prs.get(num);
        const payload = req.body as { labels: string[] };
        if (!pr) {
          sendJson(res, 404, { message: "Not Found" });
          return;
        }
        pr.labels = [...new Set([...pr.labels, ...payload.labels])];
        sendJson(res, 200, pr.labels.map((name) => ({ name })));
        return;
      }

      const commentsMatch = /^\/repos\/acme\/turbo\/issues\/(\d+)\/comments$/.exec(
        parsedUrl.pathname,
      );
      if (commentsMatch && req.method === "POST") {
        const num = Number(commentsMatch[1]);
        sendJson(res, 201, {
          id: 777,
          html_url: "https://github.com/acme/turbo/pull/" + String(num) + "#issuecomment-777",
        });
        return;
      }

      if (parsedUrl.pathname === "/repos/acme/turbo/commits/abc123def456/status") {
        sendJson(res, 200, { state: checkState, total_count: 1 });
        return;
      }

      if (parsedUrl.pathname === "/repos/acme/turbo/commits/abc123def456/check-runs") {
        sendJson(res, 200, {
          total_count: 1,
          check_runs: [
            {
              status: checkState === "pending" ? "in_progress" : "completed",
              conclusion: checkState === "pending" ? null : checkState,
            },
          ],
        });
        return;
      }

      sendJson(res, 404, { message: `Unhandled ${req.method} ${parsedUrl.pathname}` });
    });
    servers.push(server);

    const adapter = new GitHubForgeAdapter({
      apiBaseUrl: server.baseUrl,
      tokenProvider: () => ghSecret,
    });
    const repo: ForgeRepoCoordinate = { forge: "github", owner: "acme", repo: "turbo" };

    const created = await adapter.openOrUpdatePullRequest({
      repo,
      headBranch: "feat/s6",
      baseBranch: "main",
      title: "feat(forges): initial PR",
      body: "Initial body",
      draft: true,
      labels: ["factory", "wave-1"],
    });

    expect(created.number).toBe(42);
    expect(created.id).toBe(9042);
    expect(created.state).toBe("open");
    expect(created.mergeable).toBe(true);
    expect(created.checksStatus).toBe("pending");
    expect(created.headBranch).toBe("feat/s6");
    expect(created.baseBranch).toBe("main");
    expect(created.headSha).toBe("abc123def456");

    const createReq = server.requests.find(
      (r) => r.method === "POST" && r.url === "/repos/acme/turbo/pulls",
    );
    expect(createReq?.headers["authorization"]).toBe(`Bearer ${ghSecret}`);
    expect((createReq?.body as { draft?: boolean }).draft).toBe(true);

    const labelReq = server.requests.find(
      (r) => r.method === "POST" && r.url === "/repos/acme/turbo/issues/42/labels",
    );
    expect(labelReq?.body).toEqual({ labels: ["factory", "wave-1"] });

    checkState = "success";
    const updated = await adapter.openOrUpdatePullRequest({
      repo,
      headBranch: "feat/s6",
      baseBranch: "main",
      title: "feat(forges): updated PR",
      body: "Updated body",
    });

    expect(updated.number).toBe(42);
    expect(updated.title).toBe("feat(forges): updated PR");
    expect(updated.checksStatus).toBe("passing");
    expect(prs.size).toBe(1);

    const comment = await adapter.postComment({
      repo,
      prNumber: 42,
      body: "Handoff gate approved",
    });
    expect(comment).toEqual({
      commentId: "777",
      url: "https://github.com/acme/turbo/pull/42#issuecomment-777",
    });

    const prRecord = prs.get(42)!;
    prRecord.state = "closed";
    prRecord.merged = true;
    prRecord.merged_at = "2026-12-19T05:20:00Z";
    checkState = "failure";

    const merged = await adapter.getPullRequest(repo, 42);
    expect(merged.state).toBe("merged");
    expect(merged.checksStatus).toBe("failing");
  });

  it("supports Azure DevOps PR lifecycle, org/project parsing, PAT Basic header, thread comments, and state mapping", async () => {
    interface MockAdoPr {
      pullRequestId: number;
      title: string;
      description: string;
      status: "active" | "completed" | "abandoned";
      mergeStatus: "succeeded" | "conflicts" | "queued";
      sourceRefName: string;
      targetRefName: string;
      isDraft: boolean;
      labels?: Array<{ name: string }>;
      lastMergeSourceCommit: { commitId: string };
      creationDate: string;
      _links: { web: { href: string } };
    }

    const prs = new Map<number, MockAdoPr>();
    let nextPrId = 101;
    const adoPat = "ado_pat_very_secret_98765";
    const expectedBasic = `Basic ${Buffer.from(`:${adoPat}`, "utf8").toString("base64")}`;

    const server = await startMockServer((req, res, parsedUrl) => {
      expect(req.headers["authorization"]).toBe(expectedBasic);
      expect(parsedUrl.searchParams.get("api-version")).toBe("7.1");

      const basePath = "/org/project/_apis/git/repositories/platform/pullrequests";
      if (parsedUrl.pathname === basePath && req.method === "GET") {
        const source = parsedUrl.searchParams.get("searchCriteria.sourceRefName");
        const target = parsedUrl.searchParams.get("searchCriteria.targetRefName");
        const status = parsedUrl.searchParams.get("searchCriteria.status");
        const value = [...prs.values()].filter((pr) => {
          return (
            (!source || pr.sourceRefName === source) &&
            (!target || pr.targetRefName === target) &&
            (!status || pr.status === status)
          );
        });
        sendJson(res, 200, { value });
        return;
      }

      if (parsedUrl.pathname === basePath && req.method === "POST") {
        const payload = req.body as {
          sourceRefName: string;
          targetRefName: string;
          title: string;
          description: string;
          isDraft: boolean;
          labels?: Array<{ name: string }>;
        };
        const id = nextPrId++;
        const pr: MockAdoPr = {
          pullRequestId: id,
          title: payload.title,
          description: payload.description,
          status: "active",
          mergeStatus: "succeeded",
          sourceRefName: payload.sourceRefName,
          targetRefName: payload.targetRefName,
          isDraft: payload.isDraft,
          ...(payload.labels ? { labels: payload.labels } : {}),
          lastMergeSourceCommit: { commitId: "deadbeef1234" },
          creationDate: "2026-12-19T05:00:00Z",
          _links: {
            web: {
              href: "https://dev.azure.com/org/project/_git/platform/pullrequest/" + String(id),
            },
          },
        };
        prs.set(id, pr);
        sendJson(res, 201, pr);
        return;
      }

      const prMatch = new RegExp(`^${basePath}/(\\d+)$`).exec(parsedUrl.pathname);
      if (prMatch) {
        const id = Number(prMatch[1]);
        const pr = prs.get(id);
        if (!pr) {
          sendJson(res, 404, { message: "Not Found" });
          return;
        }
        if (req.method === "PATCH") {
          const payload = req.body as {
            title?: string;
            description?: string;
            isDraft?: boolean;
          };
          if (payload.title !== undefined) {
            pr.title = payload.title;
          }
          if (payload.description !== undefined) {
            pr.description = payload.description;
          }
          if (payload.isDraft !== undefined) {
            pr.isDraft = payload.isDraft;
          }
        }
        sendJson(res, 200, pr);
        return;
      }

      const threadMatch = new RegExp(`^${basePath}/(\\d+)/threads$`).exec(parsedUrl.pathname);
      if (threadMatch && req.method === "POST") {
        const id = Number(threadMatch[1]);
        sendJson(res, 201, {
          id: 55,
          _links: {
            self: {
              href: `${server.baseUrl}${basePath}/${id}/threads/55`,
            },
          },
        });
        return;
      }

      sendJson(res, 404, { message: `Unhandled ${req.method} ${parsedUrl.pathname}` });
    });
    servers.push(server);

    const adapter = new AzureDevOpsForgeAdapter({
      apiBaseUrl: server.baseUrl,
      tokenProvider: () => adoPat,
    });
    const repoWithSlash: ForgeRepoCoordinate = {
      forge: "azure-devops",
      owner: "org/project",
      repo: "platform",
    };

    const created = await adapter.openOrUpdatePullRequest({
      repo: repoWithSlash,
      headBranch: "feat/ado-pr",
      baseBranch: "main",
      title: "feat(ado): initial PR",
      body: "ADO PR body",
      draft: false,
      labels: ["automation"],
    });

    expect(created.id).toBe(101);
    expect(created.number).toBe(101);
    expect(created.state).toBe("open");
    expect(created.mergeable).toBe(true);
    expect(created.headBranch).toBe("feat/ado-pr");
    expect(created.baseBranch).toBe("main");
    expect(created.headSha).toBe("deadbeef1234");
    expect(created.url).toBe("https://dev.azure.com/org/project/_git/platform/pullrequest/101");

    const createReq = server.requests.find((r) => r.method === "POST" && r.url.includes("/pullrequests?"));
    expect(createReq?.body).toEqual({
      sourceRefName: "refs/heads/feat/ado-pr",
      targetRefName: "refs/heads/main",
      title: "feat(ado): initial PR",
      description: "ADO PR body",
      isDraft: false,
      labels: [{ name: "automation" }],
    });

    const repoWithExplicitProject: ForgeRepoCoordinate = {
      forge: "azure-devops",
      owner: "org",
      project: "project",
      repo: "platform",
    };

    const updated = await adapter.openOrUpdatePullRequest({
      repo: repoWithExplicitProject,
      headBranch: "feat/ado-pr",
      baseBranch: "main",
      title: "feat(ado): updated PR",
      body: "Updated ADO body",
      draft: true,
    });
    expect(updated.number).toBe(101);
    expect(updated.title).toBe("feat(ado): updated PR");
    expect(prs.size).toBe(1);

    const thread = await adapter.postComment({
      repo: repoWithSlash,
      prNumber: 101,
      body: "Gate comment",
    });
    expect(thread.commentId).toBe("55");
    expect(thread.url).toContain("/pullrequests/101/threads/55");

    const threadReq = server.requests.find((r) => r.url.includes("/threads?"));
    expect(threadReq?.body).toEqual({
      comments: [{ parentCommentId: 0, content: "Gate comment", commentType: 1 }],
      status: 1,
    });

    const stored = prs.get(101)!;
    stored.status = "completed";
    stored.mergeStatus = "conflicts";

    const completed = await adapter.getPullRequest(repoWithSlash, 101);
    expect(completed.state).toBe("merged");
    expect(completed.mergeable).toBe(false);

    stored.status = "abandoned";
    const abandoned = await adapter.getPullRequest(repoWithSlash, 101);
    expect(abandoned.state).toBe("closed");

    await expect(
      adapter.getPullRequest({ forge: "azure-devops", owner: "org-only", repo: "platform" }, 101),
    ).rejects.toThrow(ForgeError);
  });

  it("supports Azure DevOps bearer auth mode and redacts tokens on HTTP 401/500 errors", async () => {
    const ghSecret = "ghp_leak_guard_token_abc";
    const adoSecret = "ado_leak_guard_token_xyz";
    const adoBasicEncoded = Buffer.from(`:${adoSecret}`, "utf8").toString("base64");

    const ghServer = await startMockServer((_req, res) => {
      sendJson(res, 401, { message: `Bad credentials for ${ghSecret}` });
    });
    servers.push(ghServer);

    const adoServer = await startMockServer((req, res) => {
      if (req.url.includes("/pullrequests/1?")) {
        sendJson(res, 401, { message: `Unauthorized token ${adoSecret} / ${adoBasicEncoded}` });
        return;
      }
      sendJson(res, 500, { message: `Server crash leaking ${adoSecret}` });
    });
    servers.push(adoServer);

    const ghAdapter = new GitHubForgeAdapter({
      apiBaseUrl: ghServer.baseUrl,
      tokenProvider: () => ghSecret,
    });

    let ghError: unknown;
    try {
      await ghAdapter.getPullRequest({ forge: "github", owner: "acme", repo: "turbo" }, 1);
    } catch (error) {
      ghError = error;
    }
    expect(ghError).toBeInstanceOf(ForgeError);
    expect((ghError as ForgeError).statusCode).toBe(401);
    expect((ghError as Error).message).not.toContain(ghSecret);
    expect((ghError as Error).message).toContain("[REDACTED]");

    const adoPatAdapter = new AzureDevOpsForgeAdapter({
      apiBaseUrl: adoServer.baseUrl,
      authMode: "pat",
      tokenProvider: () => adoSecret,
    });

    let ado401: unknown;
    try {
      await adoPatAdapter.getPullRequest(
        { forge: "azure-devops", owner: "org/project", repo: "platform" },
        1,
      );
    } catch (error) {
      ado401 = error;
    }
    expect(ado401).toBeInstanceOf(ForgeError);
    expect((ado401 as ForgeError).statusCode).toBe(401);
    expect((ado401 as Error).message).not.toContain(adoSecret);
    expect((ado401 as Error).message).not.toContain(adoBasicEncoded);
    expect((ado401 as Error).message).toContain("[REDACTED]");

    const adoBearerAdapter = new AzureDevOpsForgeAdapter({
      apiBaseUrl: adoServer.baseUrl,
      authMode: "bearer",
      tokenProvider: () => adoSecret,
    });

    let ado500: unknown;
    try {
      await adoBearerAdapter.getPullRequest(
        { forge: "azure-devops", owner: "org/project", repo: "platform" },
        2,
      );
    } catch (error) {
      ado500 = error;
    }
    expect(ado500).toBeInstanceOf(ForgeError);
    expect((ado500 as ForgeError).statusCode).toBe(500);
    expect((ado500 as Error).message).not.toContain(adoSecret);
    expect(adoServer.requests[1]?.headers["authorization"]).toBe(`Bearer ${adoSecret}`);
  });

  it("fails closed on missing tokens and unregistered forges in ForgeRegistry", async () => {
    const ghAdapter = new GitHubForgeAdapter({ tokenProvider: () => undefined });
    await expect(
      ghAdapter.getPullRequest({ forge: "github", owner: "acme", repo: "turbo" }, 1),
    ).rejects.toThrow(/Missing authentication token/i);

    const adoAdapter = new AzureDevOpsForgeAdapter({ tokenProvider: () => "   " });
    await expect(
      adoAdapter.getPullRequest(
        { forge: "azure-devops", owner: "org/project", repo: "platform" },
        1,
      ),
    ).rejects.toThrow(/Missing authentication token/i);

    const defaultRegistry = createForgeRegistry();
    expect(defaultRegistry.has("github")).toBe(true);
    expect(defaultRegistry.has("azure-devops")).toBe(true);
    expect(defaultRegistry.has("gitlab")).toBe(true);
    expect(defaultRegistry.get("github").forge).toBe("github");
    expect(defaultRegistry.get("azure-devops").forge).toBe("azure-devops");
    expect(defaultRegistry.get("gitlab").forge).toBe("gitlab");

    const partialRegistry = new DefaultForgeRegistry([ghAdapter]);
    expect(partialRegistry.has("github")).toBe(true);
    expect(partialRegistry.has("azure-devops")).toBe(false);
    expect(() => partialRegistry.get("azure-devops")).toThrow(/No forge adapter registered/i);
  });

  it("merges GitHub and Azure DevOps pull requests via mergePullRequest", async () => {
    const ghRequests: RecordedRequest[] = [];
    const ghServer = await startMockServer((req, res, parsedUrl) => {
      ghRequests.push(req);
      if (req.method === "PUT" && parsedUrl.pathname === "/repos/acme/turbo/pulls/42/merge") {
        sendJson(res, 200, {
          sha: "ghmergedsha111",
          merged: true,
          message: "Pull Request successfully merged",
        });
        return;
      }
      sendJson(res, 404, { message: "Not Found" });
    });
    servers.push(ghServer);

    const ghAdapter = new GitHubForgeAdapter({
      apiBaseUrl: ghServer.baseUrl,
      tokenProvider: () => "ghp_merge_token",
    });
    const ghMerged = await ghAdapter.mergePullRequest({
      repo: { forge: "github", owner: "acme", repo: "turbo" },
      prNumber: 42,
      mergeMethod: "squash",
      commitTitle: "feat: squash merge PR #42",
    });
    expect(ghMerged).toEqual({
      merged: true,
      sha: "ghmergedsha111",
    });
    expect(ghRequests[0]?.body).toEqual({
      merge_method: "squash",
      commit_title: "feat: squash merge PR #42",
    });

    const adoRequests: RecordedRequest[] = [];
    const adoServer = await startMockServer((req, res, parsedUrl) => {
      adoRequests.push(req);
      const prPath = "/org/project/_apis/git/repositories/platform/pullrequests/101";
      if (req.method === "GET" && parsedUrl.pathname === prPath) {
        sendJson(res, 200, {
          pullRequestId: 101,
          title: "ADO PR",
          status: "active",
          lastMergeSourceCommit: { commitId: "adosourcecommit222" },
        });
        return;
      }
      if (req.method === "PATCH" && parsedUrl.pathname === prPath) {
        sendJson(res, 200, {
          pullRequestId: 101,
          title: "ADO PR",
          status: "completed",
          lastMergeSourceCommit: { commitId: "adosourcecommit222" },
          lastMergeCommit: { commitId: "adomergedcommit333" },
        });
        return;
      }
      sendJson(res, 404, { message: "Not Found" });
    });
    servers.push(adoServer);

    const adoAdapter = new AzureDevOpsForgeAdapter({
      apiBaseUrl: adoServer.baseUrl,
      tokenProvider: () => "ado_merge_pat",
    });
    const adoMerged = await adoAdapter.mergePullRequest({
      repo: { forge: "azure-devops", owner: "org/project", repo: "platform" },
      prNumber: 101,
      mergeMethod: "rebase",
      commitTitle: "feat: rebase ADO PR #101",
    });
    expect(adoMerged).toEqual({
      merged: true,
      sha: "adomergedcommit333",
    });
    expect(adoRequests).toHaveLength(2);
    expect(adoRequests[1]?.body).toEqual({
      status: "completed",
      lastMergeSourceCommit: { commitId: "adosourcecommit222" },
      completionOptions: {
        mergeStrategy: "rebase",
        mergeCommitMessage: "feat: rebase ADO PR #101",
      },
    });
  });

  it("supports GitLab MR lifecycle, pipeline status, branch health, notes, squash merge, and token redaction", async () => {
    const token = "glpat_super_secret_12345";
    const encodedProject = encodeURIComponent("acme/platform");
    interface MockMr {
      id: number;
      iid: number;
      title: string;
      description: string;
      state: "opened" | "closed" | "merged";
      source_branch: string;
      target_branch: string;
      sha: string;
      web_url: string;
      detailed_merge_status: string;
      labels: string[];
      head_pipeline?: { status: string };
      merge_commit_sha?: string;
    }
    const mrs = new Map<number, MockMr>();
    let nextIid = 7;

    const server = await startMockServer((req, res, parsedUrl) => {
      if (parsedUrl.pathname.endsWith("/merge_requests/999")) {
        sendJson(res, 401, { message: `Invalid token ${token}` });
        return;
      }
      expect(
        req.headers["private-token"] === token ||
          req.headers["authorization"] === `Bearer ${token}`,
      ).toBe(true);

      const base = `/api/v4/projects/${encodedProject}`;
      if (req.url.startsWith(`${base}/merge_requests?`) && req.method === "GET") {
        const src = parsedUrl.searchParams.get("source_branch");
        const tgt = parsedUrl.searchParams.get("target_branch");
        const matches = [...mrs.values()].filter(
          (mr) => mr.state === "opened" && mr.source_branch === src && mr.target_branch === tgt,
        );
        sendJson(res, 200, matches);
        return;
      }
      if (parsedUrl.pathname === `${base}/merge_requests` && req.method === "POST") {
        const body = req.body as {
          source_branch: string;
          target_branch: string;
          title: string;
          description: string;
          labels?: string;
        };
        const iid = nextIid++;
        const mr: MockMr = {
          id: 900 + iid,
          iid,
          title: body.title,
          description: body.description,
          state: "opened",
          source_branch: body.source_branch,
          target_branch: body.target_branch,
          sha: "glsha001",
          web_url: "https://gitlab.com/acme/platform/-/merge_requests/" + String(iid),
          detailed_merge_status: "mergeable",
          labels: body.labels ? body.labels.split(",") : [],
          head_pipeline: { status: "success" },
        };
        mrs.set(iid, mr);
        sendJson(res, 201, mr);
        return;
      }
      const mrMatch = new RegExp(`^${base}/merge_requests/(\\d+)$`).exec(parsedUrl.pathname);
      if (mrMatch) {
        const iid = Number(mrMatch[1]);
        const mr = mrs.get(iid);
        if (!mr) {
          sendJson(res, 404, { message: "Not Found" });
          return;
        }
        if (req.method === "PUT") {
          const body = req.body as { title?: string; description?: string; labels?: string };
          if (body.title !== undefined) {
            mr.title = body.title;
          }
          if (body.description !== undefined) {
            mr.description = body.description;
          }
          if (body.labels !== undefined) {
            mr.labels = body.labels.split(",");
          }
        }
        sendJson(res, 200, mr);
        return;
      }
      const noteMatch = new RegExp(`^${base}/merge_requests/(\\d+)/notes$`).exec(parsedUrl.pathname);
      if (noteMatch && req.method === "POST") {
        sendJson(res, 201, { id: 321, body: (req.body as { body: string }).body });
        return;
      }
      const mergeMatch = new RegExp(`^${base}/merge_requests/(\\d+)/merge$`).exec(parsedUrl.pathname);
      if (mergeMatch && req.method === "PUT") {
        const iid = Number(mergeMatch[1]);
        const mr = mrs.get(iid);
        if (!mr) {
          sendJson(res, 404, { message: "Not Found" });
          return;
        }
        mr.state = "merged";
        mr.merge_commit_sha = "glmergedsha999";
        sendJson(res, 200, mr);
        return;
      }
      if (parsedUrl.pathname === `${base}/repository/commits/main` && req.method === "GET") {
        sendJson(res, 200, { id: "glmainsha555" });
        return;
      }
      if (parsedUrl.pathname === `${base}/pipelines` && req.method === "GET") {
        const ref = parsedUrl.searchParams.get("ref");
        if (ref === "main") {
          sendJson(res, 200, [{ id: 88, sha: "glmainsha555", status: "failed", name: "ci-main" }]);
          return;
        }
        sendJson(res, 200, []);
        return;
      }
      sendJson(res, 404, { message: `Unhandled ${req.method} ${req.url}` });
    });
    servers.push(server);

    const adapter = new GitLabForgeAdapter({
      apiBaseUrl: server.baseUrl,
      tokenProvider: () => token,
    });
    const repo: ForgeRepoCoordinate = {
      forge: "gitlab",
      owner: "acme",
      repo: "platform",
    };

    const created = await adapter.openOrUpdatePullRequest({
      repo,
      headBranch: "feat/gitlab-mr",
      baseBranch: "main",
      title: "Add GitLab adapter",
      body: "Initial MR body",
      draft: true,
      labels: ["turbo", "ready"],
    });
    expect(created.number).toBe(7);
    expect(created.title).toBe("Draft: Add GitLab adapter");
    expect(created.state).toBe("open");
    expect(created.mergeable).toBe(true);
    expect(created.checksStatus).toBe("passing");

    const updated = await adapter.openOrUpdatePullRequest({
      repo,
      headBranch: "feat/gitlab-mr",
      baseBranch: "main",
      title: "Add GitLab adapter (updated)",
      body: "Updated MR body",
      labels: ["turbo"],
    });
    expect(updated.number).toBe(7);
    expect(updated.title).toBe("Add GitLab adapter (updated)");
    expect(mrs.size).toBe(1);

    const fetched = await adapter.getPullRequest(repo, 7);
    expect(fetched.checksStatus).toBe("passing");

    const health = await adapter.getBranchHealth(repo, "main");
    expect(health).toEqual({
      branch: "main",
      headSha: "glmainsha555",
      status: "failing",
      failingChecks: ["ci-main"],
    });

    const note = await adapter.postComment({
      repo,
      prNumber: 7,
      body: "Waiting on gate approval",
    });
    expect(note.commentId).toBe("321");

    const merged = await adapter.mergePullRequest({
      repo,
      prNumber: 7,
      mergeMethod: "squash",
      commitTitle: "feat: squash GL MR !7",
    });
    expect(merged).toEqual({
      merged: true,
      sha: "glmergedsha999",
    });
    const mergeReq = server.requests.find((r) => r.url.endsWith("/merge_requests/7/merge"));
    expect(mergeReq?.body).toEqual({
      squash: true,
      merge_commit_message: "feat: squash GL MR !7",
      squash_commit_message: "feat: squash GL MR !7",
    });

    let authErr: unknown;
    try {
      await adapter.getPullRequest(repo, 999);
    } catch (error) {
      authErr = error;
    }
    expect(authErr).toBeInstanceOf(ForgeError);
    expect((authErr as Error).message).not.toContain(token);
    expect((authErr as Error).message).toContain("[REDACTED]");

    const bearerAdapter = new GitLabForgeAdapter({
      apiBaseUrl: server.baseUrl,
      authMode: "bearer",
      tokenProvider: () => token,
    });
    const bearerFetched = await bearerAdapter.getPullRequest(repo, 7);
    expect(bearerFetched.state).toBe("merged");

    const gitCalls: string[][] = [];
    const pushAdapter = new GitLabForgeAdapter({
      apiBaseUrl: server.baseUrl,
      tokenProvider: () => token,
      gitRunner: async (args) => {
        gitCalls.push([...args]);
        if (args[0] === "rev-parse") {
          return { stdout: "glpushsha123\n", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    });
    const pushRes = await pushAdapter.pushBranch({
      repo,
      checkoutDir: "/tmp/gl-repo",
      branch: "feat/gitlab-mr",
    });
    expect(pushRes).toEqual({ pushed: true, commitSha: "glpushsha123" });
    expect(gitCalls[0]).toEqual(["push", "origin", "HEAD:refs/heads/feat/gitlab-mr"]);
  });

  it("resolves getBranchHealth on GitHub and Azure DevOps plus real ADO checksStatus", async () => {
    const ghServer = await startMockServer((req, res, parsedUrl) => {
      if (parsedUrl.pathname === "/repos/acme/turbo/commits/main") {
        sendJson(res, 200, { sha: "ghmain001" });
        return;
      }
      if (parsedUrl.pathname === "/repos/acme/turbo/commits/ghmain001/status") {
        sendJson(res, 200, {
          state: "failure",
          total_count: 1,
          statuses: [{ state: "failure", context: "build/linux" }],
        });
        return;
      }
      if (parsedUrl.pathname === "/repos/acme/turbo/commits/ghmain001/check-runs") {
        sendJson(res, 200, {
          check_runs: [{ name: "unit-tests", status: "completed", conclusion: "failure" }],
        });
        return;
      }
      sendJson(res, 404, { message: "Not Found" });
    });
    servers.push(ghServer);

    const ghAdapter = new GitHubForgeAdapter({
      apiBaseUrl: ghServer.baseUrl,
      tokenProvider: () => "gh_health_token",
    });
    const ghHealth = await ghAdapter.getBranchHealth(
      { forge: "github", owner: "acme", repo: "turbo" },
      "main",
    );
    expect(ghHealth).toEqual({
      branch: "main",
      headSha: "ghmain001",
      status: "failing",
      failingChecks: ["build/linux", "unit-tests"],
    });

    const adoServer = await startMockServer((_req, res, parsedUrl) => {
      const repoBase = "/org/project/_apis/git/repositories/platform";
      if (parsedUrl.pathname === `${repoBase}/refs`) {
        sendJson(res, 200, {
          value: [{ name: "refs/heads/main", objectId: "adomainsha123" }],
        });
        return;
      }
      if (parsedUrl.pathname === `${repoBase}/commits/adomainsha123/statuses`) {
        sendJson(res, 200, {
          value: [{ state: "succeeded", context: { name: "ci-build" } }],
        });
        return;
      }
      if (parsedUrl.pathname === "/org/project/_apis/policy/evaluations") {
        sendJson(res, 200, {
          value: [{ status: "approved", configuration: { type: { displayName: "Build Policy" } } }],
        });
        return;
      }
      if (parsedUrl.pathname === `${repoBase}/pullrequests/42`) {
        sendJson(res, 200, {
          pullRequestId: 42,
          title: "ADO PR with checks",
          status: "active",
          sourceRefName: "refs/heads/feat/x",
          targetRefName: "refs/heads/main",
          lastMergeSourceCommit: { commitId: "adoprsha456" },
        });
        return;
      }
      if (parsedUrl.pathname === `${repoBase}/pullrequests/42/statuses`) {
        sendJson(res, 200, {
          value: [{ state: "failed", context: { name: "lint-check" } }],
        });
        return;
      }
      sendJson(res, 404, { message: "Not Found" });
    });
    servers.push(adoServer);

    const adoAdapter = new AzureDevOpsForgeAdapter({
      apiBaseUrl: adoServer.baseUrl,
      tokenProvider: () => "ado_health_pat",
    });
    const adoRepo: ForgeRepoCoordinate = {
      forge: "azure-devops",
      owner: "org/project",
      repo: "platform",
    };

    const adoHealth = await adoAdapter.getBranchHealth(adoRepo, "main");
    expect(adoHealth).toEqual({
      branch: "main",
      headSha: "adomainsha123",
      status: "passing",
    });

    const adoPr = await adoAdapter.getPullRequest(adoRepo, 42);
    expect(adoPr.checksStatus).toBe("failing");
  });

  it("evaluates merge gates for auto-merge, sensitive paths, red main, and auto-rebase", async () => {
    expect(matchesSensitiveGlob("src/contracts/forges.ts", "src/contracts/**")).toBe(true);
    expect(matchesSensitiveGlob("docs/guide.md", "src/contracts/**")).toBe(false);

    const repo: ForgeRepoCoordinate = {
      forge: "github",
      owner: "acme",
      repo: "turbo",
    };
    const policy = {
      enabled: true,
      sensitiveGlobs: ["src/contracts/**", "auth/**"],
      maxChangedLines: 100,
      requirePassingChecks: true,
      requireBaseBranchHealthy: true,
      autoRebase: true,
      verifyCommand: "npm test",
      mergeMethod: "squash" as const,
    };

    let mergeCalls = 0;
    let pushCalls: Array<{ force?: boolean }> = [];
    let currentPr = {
      id: 1,
      number: 10,
      url: "https://github.com/acme/turbo/pull/10",
      title: "Low-risk change",
      state: "open" as const,
      headBranch: "feat/low-risk",
      baseBranch: "main",
      headSha: "abc123",
      mergeable: true,
      checksStatus: "passing" as const,
    };
    let currentHealth: {
      branch: string;
      headSha: string;
      status: "passing" | "failing" | "pending" | "unknown";
      failingChecks?: readonly string[];
    } = {
      branch: "main",
      headSha: "mainsha",
      status: "passing",
    };

    const fakeForge = {
      forge: "github" as const,
      async pushBranch(params: { force?: boolean }) {
        pushCalls.push({ force: params.force });
        return { pushed: true, commitSha: "rebasedsha" };
      },
      async openOrUpdatePullRequest() {
        return currentPr;
      },
      async getPullRequest() {
        return currentPr;
      },
      async getBranchHealth() {
        return currentHealth;
      },
      async postComment() {
        return { commentId: "1" };
      },
      async mergePullRequest() {
        mergeCalls += 1;
        return { merged: true, sha: "mergedsha777" };
      },
    };

    const registry = new DefaultForgeRegistry([fakeForge]);
    let diffOutput = "12\t3\tsrc/ui/button.ts\n";
    const gitCalls: string[][] = [];
    let verifyExitCode = 0;

    const evaluator = createMergeGateEvaluator({
      forgeRegistry: registry,
      gitRunner: async (args) => {
        gitCalls.push([...args]);
        if (args[0] === "diff" && args[1] === "--numstat") {
          return { stdout: diffOutput, stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      },
      commandRunner: async () => ({
        stdout: "ok",
        stderr: "",
        exitCode: verifyExitCode,
      }),
    });
    expect(evaluator).toBeInstanceOf(DefaultMergeGateEvaluator);

    const approved = await evaluator.evaluateAndMaybeMerge({
      policy,
      repo,
      prNumber: 10,
      checkoutDir: "/tmp/repo",
    });
    expect(approved.decision).toBe("auto_merge");
    expect(approved.approvedForAutoMerge).toBe(true);
    expect(approved.changedLines).toBe(15);
    expect(approved.merged).toBe(true);
    expect(approved.mergeSha).toBe("mergedsha777");
    expect(mergeCalls).toBe(1);

    diffOutput = "5\t2\tsrc/contracts/runtime.ts\n";
    const sensitive = await evaluator.evaluateAndMaybeMerge({
      policy,
      repo,
      prNumber: 10,
      checkoutDir: "/tmp/repo",
    });
    expect(sensitive.decision).toBe("require_human_review");
    expect(sensitive.approvedForAutoMerge).toBe(false);
    expect(sensitive.sensitiveMatches).toEqual(["src/contracts/runtime.ts"]);
    expect(sensitive.merged).toBe(false);
    expect(mergeCalls).toBe(1);

    diffOutput = "4\t1\tsrc/ui/card.ts\n";
    currentHealth = {
      branch: "main",
      headSha: "mainsha",
      status: "failing",
      failingChecks: ["e2e-main"],
    };
    const redMain = await evaluator.evaluateAndMaybeMerge({
      policy,
      repo,
      prNumber: 10,
      checkoutDir: "/tmp/repo",
    });
    expect(redMain.decision).toBe("block_base_unhealthy");
    expect(redMain.approvedForAutoMerge).toBe(false);
    expect(redMain.baseBranchStatus).toBe("failing");
    expect(redMain.merged).toBe(false);

    currentHealth = { branch: "main", headSha: "mainsha", status: "passing" };
    currentPr = { ...currentPr, mergeable: false };
    gitCalls.length = 0;
    pushCalls = [];
    verifyExitCode = 0;

    const rebased = await evaluator.evaluateAndMaybeMerge({
      policy,
      repo,
      prNumber: 10,
      checkoutDir: "/tmp/repo",
    });
    expect(rebased.rebased).toBe(true);
    expect(rebased.verified).toBe(true);
    expect(rebased.decision).toBe("auto_merge");
    expect(rebased.merged).toBe(true);
    expect(gitCalls.some((args) => args[0] === "fetch" && args[2] === "main")).toBe(true);
    expect(gitCalls.some((args) => args[0] === "rebase" && args[1] === "origin/main")).toBe(true);
    expect(pushCalls).toEqual([{ force: false }]);
  });
});
