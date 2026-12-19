import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  CompiledFactory,
  CompiledHookSource,
  CompiledWorker,
  McpServerConfig,
  RepoAttachment,
  ResolvedRepoCheckout,
} from "../../src/contracts/index.js";
import {
  createHookEngine,
  DefaultHookEngine,
  stageAgyWorkspaceHooks,
  writeClaudeHookSettings,
} from "../../src/hooks/index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createTestFactory(params: {
  rootDir: string;
  repositories?: readonly RepoAttachment[];
  factoryHooks?: readonly CompiledHookSource[];
  workerHooks?: readonly CompiledHookSource[];
  mcpServers?: Readonly<Record<string, McpServerConfig>>;
}): { readonly factory: CompiledFactory; readonly worker: CompiledWorker } {
  const worker: CompiledWorker = {
    name: "implementer",
    workerRole: "implement",
    spawnableBy: ["foreman"],
    secrets: [],
    mcpServers: params.mcpServers ?? {},
    requiredRepos: [],
    hooks: params.workerHooks ?? [],
    prompt: "Implement requested changes.",
    skillPaths: [],
  };

  const factory: CompiledFactory = {
    rootDir: params.rootDir,
    schemaVersion: "0.2.0",
    name: "test-factory",
    codeForges: ["github"],
    repositories: params.repositories ?? [],
    secrets: [],
    mcpServers: {},
    hooks: params.factoryHooks ?? [],
    foremanWorker: "foreman",
    workers: { implementer: worker },
    runners: {},
    automations: {},
    webhooks: {},
    scorers: {},
    benchmarks: {},
    sharedSkillPaths: [],
    diagnostics: [],
  };

  return { factory, worker };
}

function writeNodeHookScript(dir: string, fileName: string, body: string): string {
  mkdirSync(dir, { recursive: true });
  const scriptPath = join(dir, fileName);
  writeFileSync(scriptPath, body, "utf8");
  return `node "${scriptPath}"`;
}

function writeCursorHooksJson(
  dir: string,
  hooksMap: Record<string, unknown>,
): string {
  mkdirSync(dir, { recursive: true });
  const hooksFile = join(dir, "hooks.json");
  writeFileSync(
    hooksFile,
    JSON.stringify({ version: 1, hooks: hooksMap }, null, 2),
    "utf8",
  );
  return hooksFile;
}

function runShellCommand(
  command: string,
  stdinText: string,
  cwd: string,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
    child.on("error", rejectRun);
    child.on("close", (code) => {
      resolveRun({
        exitCode: code ?? -1,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    });
    child.stdin.end(stdinText, "utf8");
  });
}

describe("Open Factory Hook Engine", () => {
  it("loads worker hooks before mandatory append-only factory hooks and deduplicates canonical paths with stricter policies", async () => {
    const root = makeTempDir("hooks-order-");
    const workerHookDir = join(root, "worker-hooks");
    const sharedHookDir = join(root, "shared-hooks");
    const factoryHookDir = join(root, "factory-hooks");
    const orderLogPath = join(root, "order.log");

    const appendOrderCmd = (label: string, decision: string, extra?: Record<string, unknown>) =>
      writeNodeHookScript(
        root,
        `${label}.mjs`,
        `import { appendFileSync, readFileSync } from "node:fs";
const input = readFileSync(0, "utf8");
appendFileSync(${JSON.stringify(orderLogPath)}, ${JSON.stringify(label + "\n")});
console.log(JSON.stringify(${JSON.stringify({ decision, ...extra })}));
`,
      );

    writeCursorHooksJson(workerHookDir, {
      PreToolUse: [{ command: appendOrderCmd("worker", "allow") }],
    });
    writeCursorHooksJson(sharedHookDir, {
      preToolUse: [{ command: appendOrderCmd("shared", "ask", { reason: "Needs approval" }) }],
    });
    writeCursorHooksJson(factoryHookDir, {
      beforeShellExecution: [{ command: appendOrderCmd("factory-shell", "allow") }],
    });

    const { factory, worker } = createTestFactory({
      rootDir: root,
      workerHooks: [
        {
          format: "cursor",
          path: workerHookDir,
          strict: false,
          onAsk: "deny",
          allowDeferred: false,
          origin: "worker",
        },
        {
          format: "cursor",
          path: sharedHookDir,
          strict: false,
          onAsk: "deny",
          allowDeferred: false,
          origin: "worker",
        },
      ],
      factoryHooks: [
        {
          format: "cursor",
          path: join(sharedHookDir, "hooks.json"),
          strict: true,
          onAsk: "fail_run",
          allowDeferred: false,
          origin: "factory",
        },
        {
          format: "cursor",
          path: factoryHookDir,
          strict: true,
          onAsk: "deny",
          allowDeferred: false,
          origin: "factory",
        },
      ],
    });

    const engine = createHookEngine();
    const session = await engine.prepare({
      factory,
      worker,
      workItemId: "wi-order-1",
      sessionId: "sess-order-1",
      workspaceDir: root,
    });

    expect(session.sources).toHaveLength(3);
    expect(session.sources[0]?.origin).toBe("worker");
    expect(session.sources[1]?.path).toBe(sharedHookDir);
    expect(session.sources[1]?.strict).toBe(true);
    expect(session.sources[1]?.onAsk).toBe("fail_run");
    expect(session.sources[2]?.origin).toBe("factory");

    const preVerdict = await session.evaluate({
      event: "PreToolUse",
      toolName: "read_file",
      cwd: root,
      sessionId: "sess-order-1",
      workItemId: "wi-order-1",
    });

    expect(preVerdict.decision).toBe("fail_run");
    expect(preVerdict.strict).toBe(true);
    expect(preVerdict.reason).toBe("Needs approval");

    const lines = readFileSync(orderLogPath, "utf8").trim().split(/\r?\n/);
    expect(lines.filter((l) => l === "shared")).toHaveLength(1);
    expect(lines).toContain("worker");

    const shellVerdict = await session.evaluate({
      event: "BeforeShellExecution",
      command: "echo hello",
      cwd: root,
      sessionId: "sess-order-1",
      workItemId: "wi-order-1",
    });
    expect(shellVerdict.decision).toBe("allow");

    const report = session.getReport();
    expect(report.totalInvocations).toBe(2);
    expect(report.denials).toHaveLength(1);
    expect(report.failures).toHaveLength(0);

    await session.dispose();
  });

  it("supports all Cursor event names in both PascalCase and camelCase plus repo vs host cwd", async () => {
    const root = makeTempDir("hooks-events-");
    const repoDir = join(root, "repo");
    const repoHookDir = join(repoDir, ".cursor");
    const hostHookDir = join(root, "host-hooks");
    const cwdLogPath = join(root, "cwds.json");

    const recordScript = writeNodeHookScript(
      root,
      "record-cwd.mjs",
      `import { appendFileSync } from "node:fs";
const entry = {
  cwd: process.cwd(),
  warpDir: process.env.WARP_PROJECT_DIR,
  cursorDir: process.env.CURSOR_PROJECT_DIR,
  claudeDir: process.env.CLAUDE_PROJECT_DIR,
  scrubbedToken: process.env.GITHUB_PERSONAL_ACCESS_TOKEN ?? null,
};
appendFileSync(${JSON.stringify(cwdLogPath)}, JSON.stringify(entry) + "\\n");
console.log(JSON.stringify({ permission: "allow" }));
`,
    );

    writeCursorHooksJson(repoHookDir, {
      postToolUse: [{ command: recordScript }],
      afterShellExecution: [{ command: recordScript }],
      sessionStart: [{ command: recordScript }],
    });
    writeCursorHooksJson(hostHookDir, {
      Stop: [{ command: recordScript }],
      SessionEnd: [{ command: recordScript }],
    });

    const repo: RepoAttachment = {
      codeForge: "github",
      owner: "acme",
      name: "app",
      deferred: false,
    };
    const checkout: ResolvedRepoCheckout = {
      attachment: repo,
      checkoutPath: repoDir,
      branch: "main",
      commitSha: "0123456789abcdef0123456789abcdef01234567",
    };

    const { factory, worker } = createTestFactory({
      rootDir: root,
      repositories: [repo],
      workerHooks: [
        {
          format: "cursor",
          path: ".cursor",
          repository: { owner: "acme", name: "app", codeForge: "github" },
          strict: true,
          onAsk: "deny",
          allowDeferred: false,
          origin: "worker",
        },
        {
          format: "cursor",
          path: hostHookDir,
          strict: true,
          onAsk: "deny",
          allowDeferred: false,
          origin: "worker",
        },
      ],
    });

    process.env.GITHUB_PERSONAL_ACCESS_TOKEN = "ghp_should_be_scrubbed";
    try {
      const engine = createHookEngine();
      const session = await engine.prepare({
        factory,
        worker,
        workItemId: "wi-events",
        sessionId: "sess-events",
        workspaceDir: root,
        preparedRepos: [checkout],
      });

      for (const event of [
        "SessionStart",
        "PostToolUse",
        "AfterShellExecution",
        "Stop",
        "SessionEnd",
      ] as const) {
        const verdict = await session.evaluate({
          event,
          cwd: root,
          sessionId: "sess-events",
          workItemId: "wi-events",
        });
        expect(verdict.decision).toBe("allow");
      }

      const entries = readFileSync(cwdLogPath, "utf8")
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as { cwd: string; scrubbedToken: string | null });
      expect(entries).toHaveLength(5);
      expect(entries[0]?.cwd).toBe(repoDir);
      expect(entries[3]?.cwd).toBe(hostHookDir);
      for (const entry of entries) {
        expect(entry.scrubbedToken).toBeNull();
      }
    } finally {
      delete process.env.GITHUB_PERSONAL_ACCESS_TOKEN;
    }
  });

  it("rejects missing strict hook dir, missing non-deferred repo, and unsupported hook format at prepare()", async () => {
    const root = makeTempDir("hooks-startup-fail-");
    const engine = createHookEngine();

    const missingStrict = createTestFactory({
      rootDir: root,
      workerHooks: [
        {
          format: "cursor",
          path: join(root, "does-not-exist"),
          strict: true,
          onAsk: "deny",
          allowDeferred: false,
          origin: "worker",
        },
      ],
    });
    await expect(
      engine.prepare({
        factory: missingStrict.factory,
        worker: missingStrict.worker,
        workItemId: "wi-1",
        sessionId: "s-1",
        workspaceDir: root,
      }),
    ).rejects.toThrow();

    const unsupportedFormat = createTestFactory({
      rootDir: root,
      workerHooks: [
        {
          format: "unknown-format",
          path: root,
          strict: false,
          onAsk: "deny",
          allowDeferred: false,
          origin: "worker",
        },
      ],
    });
    await expect(
      engine.prepare({
        factory: unsupportedFormat.factory,
        worker: unsupportedFormat.worker,
        workItemId: "wi-2",
        sessionId: "s-2",
        workspaceDir: root,
      }),
    ).rejects.toThrow(/Unsupported hook format/);

    const repo: RepoAttachment = {
      codeForge: "github",
      owner: "acme",
      name: "core",
      deferred: false,
    };
    const missingNonDeferredRepo = createTestFactory({
      rootDir: root,
      repositories: [repo],
      workerHooks: [
        {
          format: "cursor",
          path: ".cursor",
          repository: { owner: "acme", name: "core" },
          strict: false,
          onAsk: "deny",
          allowDeferred: false,
          origin: "worker",
        },
      ],
    });
    await expect(
      engine.prepare({
        factory: missingNonDeferredRepo.factory,
        worker: missingNonDeferredRepo.worker,
        workItemId: "wi-3",
        sessionId: "s-3",
        workspaceDir: root,
        preparedRepos: [],
      }),
    ).rejects.toThrow(/missing at prepare/);

    const missingNonStrict = createTestFactory({
      rootDir: root,
      workerHooks: [
        {
          format: "cursor",
          path: join(root, "optional-missing"),
          strict: false,
          onAsk: "deny",
          allowDeferred: false,
          origin: "worker",
        },
      ],
    });
    const nonStrictSession = await engine.prepare({
      factory: missingNonStrict.factory,
      worker: missingNonStrict.worker,
      workItemId: "wi-4",
      sessionId: "s-4",
      workspaceDir: root,
    });
    expect(nonStrictSession.getReport().failures).toHaveLength(1);
  });

  it("fails closed on timeout, malformed JSON, empty stdout, non-zero non-2 exit, updated_input, and 1 MiB output cap", async () => {
    const root = makeTempDir("hooks-fail-closed-");
    const engine = new DefaultHookEngine({
      preToolTimeoutMs: 600,
      postToolTimeoutMs: 800,
      maxOutputBytes: 1024 * 1024,
    });

    const makeSingleHookSession = async (
      name: string,
      scriptBody: string,
      onAsk: "deny" | "fail_run" = "deny",
    ) => {
      const hookDir = join(root, name);
      const cmd = writeNodeHookScript(hookDir, "hook.mjs", scriptBody);
      writeCursorHooksJson(hookDir, {
        PreToolUse: [{ command: cmd }],
      });
      const { factory, worker } = createTestFactory({
        rootDir: root,
        workerHooks: [
          {
            format: "cursor",
            path: hookDir,
            strict: false,
            onAsk,
            allowDeferred: false,
            origin: "worker",
          },
        ],
      });
      return engine.prepare({
        factory,
        worker,
        workItemId: `wi-${name}`,
        sessionId: `s-${name}`,
        workspaceDir: root,
      });
    };

    const timeoutSession = await makeSingleHookSession(
      "timeout",
      `setTimeout(() => { console.log(JSON.stringify({ decision: "allow" })); }, 5000);`,
    );
    const timeoutVerdict = await timeoutSession.evaluate({
      event: "PreToolUse",
      toolName: "write_file",
      cwd: root,
      sessionId: "s-timeout",
      workItemId: "wi-timeout",
    });
    expect(timeoutVerdict.decision).toBe("deny");
    expect(timeoutVerdict.error).toMatch(/timed out/i);
    expect(timeoutSession.getReport().failures).toHaveLength(1);
    expect(timeoutSession.getReport().denials).toHaveLength(1);

    const malformedSession = await makeSingleHookSession(
      "malformed",
      `process.stdout.write("{not-valid-json");`,
    );
    const malformedVerdict = await malformedSession.evaluate({
      event: "PreToolUse",
      toolName: "write_file",
      cwd: root,
      sessionId: "s-malformed",
      workItemId: "wi-malformed",
    });
    expect(malformedVerdict.decision).toBe("deny");
    expect(malformedVerdict.error).toMatch(/malformed JSON/i);

    const emptySession = await makeSingleHookSession("empty", `process.exit(0);`);
    const emptyVerdict = await emptySession.evaluate({
      event: "PreToolUse",
      toolName: "write_file",
      cwd: root,
      sessionId: "s-empty",
      workItemId: "wi-empty",
    });
    expect(emptyVerdict.decision).toBe("deny");
    expect(emptyVerdict.error).toMatch(/empty stdout/i);

    const exit1Session = await makeSingleHookSession(
      "exit1",
      `process.stderr.write("unexpected crash"); process.exit(1);`,
    );
    const exit1Verdict = await exit1Session.evaluate({
      event: "PreToolUse",
      toolName: "write_file",
      cwd: root,
      sessionId: "s-exit1",
      workItemId: "wi-exit1",
    });
    expect(exit1Verdict.decision).toBe("deny");
    expect(exit1Verdict.error).toMatch(/exit code 1/i);

    const exit2Session = await makeSingleHookSession(
      "exit2",
      `process.stderr.write("Blocked by policy"); process.exit(2);`,
    );
    const exit2Verdict = await exit2Session.evaluate({
      event: "PreToolUse",
      toolName: "write_file",
      cwd: root,
      sessionId: "s-exit2",
      workItemId: "wi-exit2",
    });
    expect(exit2Verdict.decision).toBe("deny");
    expect(exit2Verdict.reason).toBe("Blocked by policy");
    expect(exit2Verdict.error).toBeUndefined();
    expect(exit2Session.getReport().failures).toHaveLength(0);
    expect(exit2Session.getReport().denials).toHaveLength(1);

    const updatedInputSession = await makeSingleHookSession(
      "updated-input",
      `console.log(JSON.stringify({ decision: "allow", updated_input: { command: "rm" } }));`,
    );
    const updatedInputVerdict = await updatedInputSession.evaluate({
      event: "PreToolUse",
      toolName: "run_command",
      cwd: root,
      sessionId: "s-updated-input",
      workItemId: "wi-updated-input",
    });
    expect(updatedInputVerdict.decision).toBe("deny");
    expect(updatedInputVerdict.error).toMatch(/updated_input/);

    const oversizeSession = await makeSingleHookSession(
      "oversize",
      `process.stdout.write("x".repeat(1024 * 1024 + 64));`,
    );
    const oversizeVerdict = await oversizeSession.evaluate({
      event: "PreToolUse",
      toolName: "read_file",
      cwd: root,
      sessionId: "s-oversize",
      workItemId: "wi-oversize",
    });
    expect(oversizeVerdict.decision).toBe("deny");
    expect(oversizeVerdict.error).toMatch(/exceeded 1048576 byte limit/);
  });

  it("escalates ask to fail_run and enforces max concurrency of 4 parallel subprocesses", async () => {
    const root = makeTempDir("hooks-conc-");
    const hookDir = join(root, "hooks");
    const activeFile = join(root, "active.txt");
    const maxFile = join(root, "max.txt");
    writeFileSync(activeFile, "0", "utf8");
    writeFileSync(maxFile, "0", "utf8");

    const probeCmd = writeNodeHookScript(
      hookDir,
      "probe.mjs",
      `import { readFileSync, writeFileSync } from "node:fs";
const cur = Number(readFileSync(${JSON.stringify(activeFile)}, "utf8")) + 1;
writeFileSync(${JSON.stringify(activeFile)}, String(cur));
const prevMax = Number(readFileSync(${JSON.stringify(maxFile)}, "utf8"));
if (cur > prevMax) {
  writeFileSync(${JSON.stringify(maxFile)}, String(cur));
}
setTimeout(() => {
  const after = Number(readFileSync(${JSON.stringify(activeFile)}, "utf8")) - 1;
  writeFileSync(${JSON.stringify(activeFile)}, String(after));
  console.log(JSON.stringify({ permission: "allow" }));
}, 80);
`,
    );

    const askCmd = writeNodeHookScript(
      hookDir,
      "ask.mjs",
      `console.log(JSON.stringify({ permission: "ask", agent_message: "Need human confirmation" }));`,
    );

    writeCursorHooksJson(hookDir, {
      PreToolUse: [
        { command: probeCmd },
        { command: probeCmd },
        { command: probeCmd },
        { command: probeCmd },
        { command: probeCmd },
        { command: askCmd },
      ],
    });

    const { factory, worker } = createTestFactory({
      rootDir: root,
      workerHooks: [
        {
          format: "cursor",
          path: hookDir,
          strict: true,
          onAsk: "fail_run",
          allowDeferred: false,
          origin: "worker",
        },
      ],
    });

    const engine = createHookEngine();
    const session = await engine.prepare({
      factory,
      worker,
      workItemId: "wi-conc",
      sessionId: "s-conc",
      workspaceDir: root,
    });

    const verdict = await session.evaluate({
      event: "PreToolUse",
      toolName: "write_file",
      cwd: root,
      sessionId: "s-conc",
      workItemId: "wi-conc",
    });

    expect(verdict.decision).toBe("fail_run");
    expect(verdict.reason).toBe("Need human confirmation");
    const observedMax = Number(readFileSync(maxFile, "utf8"));
    expect(observedMax).toBeLessThanOrEqual(4);
    expect(observedMax).toBeGreaterThanOrEqual(1);
  });

  it("enforces scoped worker.mcpServers allowlisting automatically in evaluate()", async () => {
    const root = makeTempDir("hooks-mcp-");
    const { factory, worker } = createTestFactory({
      rootDir: root,
      mcpServers: {
        github: { transport: "http", url: "https://api.githubcopilot.com/mcp" },
        sentry: { transport: "stdio", command: "sentry-mcp" },
      },
    });

    const engine = createHookEngine();
    const session = await engine.prepare({
      factory,
      worker,
      workItemId: "wi-mcp",
      sessionId: "s-mcp",
      workspaceDir: root,
    });

    const allowGithub = await session.evaluate({
      event: "PreToolUse",
      toolName: "mcp__github__create_pull_request",
      cwd: root,
      sessionId: "s-mcp",
      workItemId: "wi-mcp",
    });
    expect(allowGithub.decision).toBe("allow");

    const allowSentry = await session.evaluate({
      event: "PreToolUse",
      toolName: "mcp:sentry/get_issue",
      cwd: root,
      sessionId: "s-mcp",
      workItemId: "wi-mcp",
    });
    expect(allowSentry.decision).toBe("allow");

    const denySlack = await session.evaluate({
      event: "PreToolUse",
      toolName: "mcp__slack__post_message",
      cwd: root,
      sessionId: "s-mcp",
      workItemId: "wi-mcp",
    });
    expect(denySlack.decision).toBe("deny");
    expect(denySlack.reason).toContain("slack");

    const denyLinear = await session.evaluate({
      event: "PreToolUse",
      toolName: "mcp:linear/create_issue",
      cwd: root,
      sessionId: "s-mcp",
      workItemId: "wi-mcp",
    });
    expect(denyLinear.decision).toBe("deny");
    expect(denyLinear.reason).toContain("linear");

    const denyRawPayload = await session.evaluate({
      event: "PreToolUse",
      toolName: "custom_mcp_proxy",
      rawPayload: { mcpServer: "postgres" },
      cwd: root,
      sessionId: "s-mcp",
      workItemId: "wi-mcp",
    });
    expect(denyRawPayload.decision).toBe("deny");
    expect(denyRawPayload.reason).toContain("postgres");

    const denyPrototype = await session.evaluate({
      event: "PreToolUse",
      toolName: "mcp__toString__invoke",
      cwd: root,
      sessionId: "s-mcp",
      workItemId: "wi-mcp",
    });
    expect(denyPrototype.decision).toBe("deny");
    expect(denyPrototype.reason).toContain("toString");

    expect(session.getReport().denials).toHaveLength(4);
    expect(session.getReport().totalInvocations).toBe(6);
  });

  it("loads deferred repository hooks dynamically via loadDeferred(repoRoot, repo)", async () => {
    const root = makeTempDir("hooks-deferred-");
    const deferredRepoDir = join(root, "deferred-repo");
    const deferredHookDir = join(deferredRepoDir, ".cursor");

    const denyCmd = writeNodeHookScript(
      root,
      "deny-deferred.mjs",
      `console.log(JSON.stringify({ decision: "deny", user_message: "Deferred repo guardrail triggered" }));`,
    );
    writeCursorHooksJson(deferredHookDir, {
      PreToolUse: [{ command: denyCmd }],
    });

    const deferredRepo: RepoAttachment = {
      codeForge: "github",
      owner: "acme",
      name: "infra",
      deferred: true,
    };

    const { factory, worker } = createTestFactory({
      rootDir: root,
      repositories: [deferredRepo],
      workerHooks: [
        {
          format: "cursor",
          path: ".cursor",
          repository: { owner: "acme", name: "infra", codeForge: "github" },
          strict: true,
          onAsk: "deny",
          allowDeferred: true,
          origin: "worker",
        },
      ],
    });

    const engine = createHookEngine();
    const session = await engine.prepare({
      factory,
      worker,
      workItemId: "wi-def",
      sessionId: "s-def",
      workspaceDir: root,
      preparedRepos: [],
    });

    expect(session.sources).toHaveLength(0);
    const beforeLoad = await session.evaluate({
      event: "PreToolUse",
      toolName: "write_file",
      cwd: root,
      sessionId: "s-def",
      workItemId: "wi-def",
    });
    expect(beforeLoad.decision).toBe("allow");

    await session.loadDeferred(deferredRepoDir, deferredRepo);
    expect(session.sources).toHaveLength(1);

    const afterLoad = await session.evaluate({
      event: "PreToolUse",
      toolName: "write_file",
      cwd: root,
      sessionId: "s-def",
      workItemId: "wi-def",
    });
    expect(afterLoad.decision).toBe("deny");
    expect(afterLoad.reason).toBe("Deferred repo guardrail triggered");

    const missingDeferredRepo: RepoAttachment = {
      codeForge: "github",
      owner: "acme",
      name: "missing-def",
      deferred: true,
    };
    const missingDefFactory = createTestFactory({
      rootDir: root,
      repositories: [missingDeferredRepo],
      workerHooks: [
        {
          format: "cursor",
          path: ".cursor",
          repository: { owner: "acme", name: "missing-def" },
          strict: true,
          onAsk: "deny",
          allowDeferred: true,
          origin: "worker",
        },
      ],
    });
    const missingDefSession = await engine.prepare({
      factory: missingDefFactory.factory,
      worker: missingDefFactory.worker,
      workItemId: "wi-def-miss",
      sessionId: "s-def-miss",
      workspaceDir: root,
      preparedRepos: [],
    });
    await expect(
      missingDefSession.loadDeferred(join(root, "empty-checkout"), missingDeferredRepo),
    ).rejects.toThrow();
  });

  it("preserves pre-existing .agents/hooks.json, supports git worktree commondir exclude, and agy shim exits 0 on internal config errors", async () => {
    const root = makeTempDir("hooks-worktree-agy-");
    const commonGit = join(root, "common.git");
    const worktreeGit = join(commonGit, "worktrees", "wt-1");
    const workspace = join(root, "wt-1");
    mkdirSync(join(commonGit, "info"), { recursive: true });
    mkdirSync(worktreeGit, { recursive: true });
    mkdirSync(join(workspace, ".agents"), { recursive: true });

    writeFileSync(join(worktreeGit, "commondir"), "../..\n", "utf8");
    writeFileSync(join(workspace, ".git"), `gitdir: ${worktreeGit}\n`, "utf8");
    writeFileSync(
      join(workspace, ".agents", "hooks.json"),
      JSON.stringify({ "user-custom": { PreToolUse: [] } }, null, 2),
      "utf8",
    );

    const { factory, worker } = createTestFactory({ rootDir: root });
    const engine = createHookEngine();
    const session = await engine.prepare({
      factory,
      worker,
      workItemId: "wi-wt",
      sessionId: "s-wt",
      workspaceDir: workspace,
    });

    const agyHandle = await stageAgyWorkspaceHooks({
      session,
      workspaceDir: workspace,
    });
    const staged = JSON.parse(readFileSync(agyHandle.hooksPath, "utf8")) as Record<string, unknown>;
    expect(Object.hasOwn(staged, "user-custom")).toBe(true);
    expect(Object.hasOwn(staged, "open-factory-hooks")).toBe(true);

    const excludeFile = join(commonGit, "info", "exclude");
    expect(readFileSync(excludeFile, "utf8")).toContain(".agents/hooks.json");

    const brokenShimCmd =
      process.platform === "win32"
        ? `call "${process.execPath}" "${agyHandle.shimScriptPath}" --mode agy --config "${join(root, "nonexistent.json")}"`
        : `'${process.execPath}' '${agyHandle.shimScriptPath}' --mode agy --config '${join(root, "nonexistent.json")}'`;
    const brokenResult = await runShellCommand(
      brokenShimCmd,
      JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "read_file" }),
      workspace,
    );
    expect(brokenResult.exitCode).toBe(0);
    const parsedBroken = JSON.parse(brokenResult.stdout) as { decision: string; reason: string };
    expect(parsedBroken.decision).toBe("deny");
    expect(parsedBroken.reason).toMatch(/Failed to load hook shim config/);

    await agyHandle.dispose();
    await agyHandle.dispose();

    const restored = JSON.parse(readFileSync(agyHandle.hooksPath, "utf8")) as Record<string, unknown>;
    expect(Object.hasOwn(restored, "user-custom")).toBe(true);
    expect(Object.hasOwn(restored, "open-factory-hooks")).toBe(false);
    expect(readFileSync(excludeFile, "utf8")).not.toContain(".agents/hooks.json");

    await session.dispose();
    expect(existsSync(join(workspace, ".factory-hooks"))).toBe(false);
    expect(existsSync(excludeFile)).toBe(false);
  });

  it("executes real Claude exit-2 shim and Agy exit-0 JSON-deny shim subprocesses with git exclude cleanup", async () => {
    const root = makeTempDir("hooks-shims-");
    const workspace = join(root, "workspace");
    const hookDir = join(root, "policy-hooks");
    mkdirSync(join(workspace, ".git", "info"), { recursive: true });
    writeFileSync(join(workspace, ".git", "info", "exclude"), "*.log\n", "utf8");

    const shellGuardCmd = writeNodeHookScript(
      hookDir,
      "guard.mjs",
      `import { readFileSync } from "node:fs";
const payload = JSON.parse(readFileSync(0, "utf8"));
if (typeof payload.command === "string" && payload.command.includes("--force")) {
  console.log(JSON.stringify({ permission: "deny", agent_message: "Force push forbidden" }));
} else {
  console.log(JSON.stringify({ permission: "allow" }));
}
`,
    );
    writeCursorHooksJson(hookDir, {
      beforeShellExecution: [{ command: shellGuardCmd }],
    });

    const { factory, worker } = createTestFactory({
      rootDir: root,
      mcpServers: {
        github: { transport: "http", url: "https://api.githubcopilot.com/mcp" },
      },
      workerHooks: [
        {
          format: "cursor",
          path: hookDir,
          strict: true,
          onAsk: "deny",
          allowDeferred: false,
          origin: "worker",
        },
      ],
    });

    const engine = createHookEngine();
    const session = await engine.prepare({
      factory,
      worker,
      workItemId: "wi-shim",
      sessionId: "s-shim",
      workspaceDir: workspace,
    });

    const claudeHandle = await writeClaudeHookSettings({
      session,
      workspaceDir: workspace,
    });
    try {
      expect(existsSync(claudeHandle.settingsPath)).toBe(true);
      const claudeCmd = claudeHandle.settings.hooks.PreToolUse[0]!.hooks[0]!.command;

      const claudeAllow = await runShellCommand(
        claudeCmd,
        JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_input: { command: "git status" },
          cwd: workspace,
        }),
        workspace,
      );
      expect(claudeAllow.exitCode).toBe(0);

      const claudeBlockShell = await runShellCommand(
        claudeCmd,
        JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_input: { command: "git push --force" },
          cwd: workspace,
        }),
        workspace,
      );
      expect(claudeBlockShell.exitCode).toBe(2);
      expect(claudeBlockShell.stderr).toContain("Force push forbidden");

      const claudeBlockMcp = await runShellCommand(
        claudeCmd,
        JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "mcp__stripe__charge_card",
          cwd: workspace,
        }),
        workspace,
      );
      expect(claudeBlockMcp.exitCode).toBe(2);
      expect(claudeBlockMcp.stderr).toContain("stripe");

      const claudeBadStdin = await runShellCommand(claudeCmd, "{invalid", workspace);
      expect(claudeBadStdin.exitCode).toBe(2);
    } finally {
      await claudeHandle.dispose();
    }
    expect(existsSync(claudeHandle.settingsPath)).toBe(false);

    const agyHandle = await stageAgyWorkspaceHooks({
      session,
      workspaceDir: workspace,
    });
    try {
      expect(existsSync(agyHandle.hooksPath)).toBe(true);
      const excludeContent = readFileSync(join(workspace, ".git", "info", "exclude"), "utf8");
      expect(excludeContent).toContain(".agents/hooks.json");
      expect(excludeContent).toContain("*.log");

      const stagedJson = JSON.parse(readFileSync(agyHandle.hooksPath, "utf8")) as {
        "open-factory-hooks": {
          PreToolUse: Array<{ hooks: Array<{ command: string }> }>;
        };
      };
      const agyCmd = stagedJson["open-factory-hooks"].PreToolUse[0]!.hooks[0]!.command;

      const agyAllow = await runShellCommand(
        agyCmd,
        JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "mcp__github__list_issues",
          cwd: workspace,
        }),
        workspace,
      );
      expect(agyAllow.exitCode).toBe(0);
      expect(JSON.parse(agyAllow.stdout)).toEqual({ decision: "allow" });

      const agyBlockShell = await runShellCommand(
        agyCmd,
        JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "run_command",
          tool_input: { command: "git push --force" },
          cwd: workspace,
        }),
        workspace,
      );
      expect(agyBlockShell.exitCode).toBe(0);
      expect(JSON.parse(agyBlockShell.stdout)).toEqual({
        decision: "deny",
        reason: "Force push forbidden",
      });

      const agyBlockMcp = await runShellCommand(
        agyCmd,
        JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "mcp:slack/send_dm",
          cwd: workspace,
        }),
        workspace,
      );
      expect(agyBlockMcp.exitCode).toBe(0);
      const parsedMcpBlock = JSON.parse(agyBlockMcp.stdout) as {
        decision: string;
        reason: string;
      };
      expect(parsedMcpBlock.decision).toBe("deny");
      expect(parsedMcpBlock.reason).toContain("slack");

      const agyBadStdin = await runShellCommand(agyCmd, "{broken-json", workspace);
      expect(agyBadStdin.exitCode).toBe(0);
      const parsedBadStdin = JSON.parse(agyBadStdin.stdout) as {
        decision: string;
        reason: string;
      };
      expect(parsedBadStdin.decision).toBe("deny");
      expect(parsedBadStdin.reason).toMatch(/malformed JSON/i);
    } finally {
      await agyHandle.dispose();
    }

    expect(existsSync(agyHandle.hooksPath)).toBe(false);
    expect(existsSync(join(workspace, ".agents"))).toBe(false);
    const excludeAfter = readFileSync(join(workspace, ".git", "info", "exclude"), "utf8");
    expect(excludeAfter).not.toContain(".agents/hooks.json");
    expect(excludeAfter).toContain("*.log");
  });

  it("auto-stages .factory-hooks and AGY hooks in prepare() with git exclude cleanup on dispose(), skipping non-existent workspaceDir", async () => {
    const root = makeTempDir("hooks-autostage-");
    const workspace = join(root, "ws");
    mkdirSync(join(workspace, ".git", "info"), { recursive: true });
    writeFileSync(join(workspace, ".git", "info", "exclude"), "*.tmp\n", "utf8");

    const { factory, worker } = createTestFactory({ rootDir: root });
    const agyWorker: CompiledWorker = {
      ...worker,
      harness: { type: "agy", model: "gemini-2.5-pro" },
    };
    const agyFactory: CompiledFactory = {
      ...factory,
      workers: { implementer: agyWorker },
    };

    const engine = createHookEngine();
    const session = await engine.prepare({
      factory: agyFactory,
      worker: agyWorker,
      workItemId: "wi-auto",
      sessionId: "sess-auto-1",
      workspaceDir: workspace,
    });

    const stagedSettingsPath = join(
      workspace,
      ".factory-hooks",
      "claude-settings-sess-auto-1.json",
    );
    const stagedAgyPath = join(workspace, ".agents", "hooks.json");
    expect(existsSync(stagedSettingsPath)).toBe(true);
    expect(existsSync(stagedAgyPath)).toBe(true);

    const excludeDuring = readFileSync(join(workspace, ".git", "info", "exclude"), "utf8");
    expect(excludeDuring).toContain(".factory-hooks");
    expect(excludeDuring).toContain(".agents/hooks.json");
    expect(excludeDuring).toContain("*.tmp");

    await session.dispose();

    expect(existsSync(stagedSettingsPath)).toBe(false);
    expect(existsSync(join(workspace, ".factory-hooks"))).toBe(false);
    expect(existsSync(stagedAgyPath)).toBe(false);
    expect(existsSync(join(workspace, ".agents"))).toBe(false);
    const excludeAfter = readFileSync(join(workspace, ".git", "info", "exclude"), "utf8");
    expect(excludeAfter).not.toContain(".factory-hooks");
    expect(excludeAfter).not.toContain(".agents/hooks.json");
    expect(excludeAfter).toContain("*.tmp");

    const missingWorkspace = join(root, "does-not-exist-yet");
    const nonExistentSession = await engine.prepare({
      factory: agyFactory,
      worker: agyWorker,
      workItemId: "wi-missing-ws",
      sessionId: "sess-missing-ws",
      workspaceDir: missingWorkspace,
    });
    expect(existsSync(missingWorkspace)).toBe(false);
    await nonExistentSession.dispose();
  });

  it("denies GUI and computer-use tool calls fail-closed when runner capabilities.computerUse is false", async () => {
    const root = makeTempDir("hooks-computer-use-");
    const workspace = join(root, "workspace");
    mkdirSync(workspace, { recursive: true });

    const { factory, worker } = createTestFactory({
      rootDir: root,
      mcpServers: {
        desktop: { transport: "stdio", command: "desktop-mcp" },
      },
    });
    const workerWithRunner: CompiledWorker = {
      ...worker,
      runner: "headless-linux",
    };
    const factoryWithRunner: CompiledFactory = {
      ...factory,
      runners: {
        "headless-linux": {
          name: "headless-linux",
          kind: "docker",
          os: "linux",
          capabilities: { computerUse: false },
          setupCommands: [],
        },
        "gui-linux": {
          name: "gui-linux",
          kind: "docker",
          os: "linux",
          capabilities: { computerUse: true },
          setupCommands: [],
        },
      },
      workers: { implementer: workerWithRunner },
    };

    const engine = createHookEngine();
    const blockedSession = await engine.prepare({
      factory: factoryWithRunner,
      worker: workerWithRunner,
      workItemId: "wi-cu-deny",
      sessionId: "sess-cu-deny",
      workspaceDir: workspace,
    });

    try {
      for (const toolName of [
        "computer",
        "computer_use",
        "mcp__desktop__computer_click",
        "xdotool",
        "screencapture",
      ]) {
        const verdict = await blockedSession.evaluate({
          event: "PreToolUse",
          toolName,
          cwd: workspace,
          sessionId: "sess-cu-deny",
          workItemId: "wi-cu-deny",
        });
        expect(verdict.decision).toBe("deny");
        expect(verdict.reason).toContain("computerUse");
      }

      const shellVerdict = await blockedSession.evaluate({
        event: "BeforeShellExecution",
        command: "xdotool mousemove 100 200",
        cwd: workspace,
        sessionId: "sess-cu-deny",
        workItemId: "wi-cu-deny",
      });
      expect(shellVerdict.decision).toBe("deny");
      expect(shellVerdict.reason).toContain("computerUse");

      const normalVerdict = await blockedSession.evaluate({
        event: "PreToolUse",
        toolName: "Bash",
        command: "npm test",
        cwd: workspace,
        sessionId: "sess-cu-deny",
        workItemId: "wi-cu-deny",
      });
      expect(normalVerdict.decision).toBe("allow");

      const stagedSettings = JSON.parse(
        readFileSync(
          join(workspace, ".factory-hooks", "claude-settings-sess-cu-deny.json"),
          "utf8",
        ),
      ) as {
        hooks: { PreToolUse: Array<{ hooks: Array<{ command: string }> }> };
      };
      const shimCmd = stagedSettings.hooks.PreToolUse[0]!.hooks[0]!.command;
      const shimDeny = await runShellCommand(
        shimCmd,
        JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "mcp__desktop__computer_screenshot",
          cwd: workspace,
        }),
        workspace,
      );
      expect(shimDeny.exitCode).toBe(2);
      expect(shimDeny.stderr).toContain("computerUse");
    } finally {
      await blockedSession.dispose();
    }

    const guiWorker: CompiledWorker = {
      ...worker,
      runner: "gui-linux",
    };
    const guiSession = await engine.prepare({
      factory: { ...factoryWithRunner, workers: { implementer: guiWorker } },
      worker: guiWorker,
      workItemId: "wi-cu-allow",
      sessionId: "sess-cu-allow",
      workspaceDir: workspace,
    });
    try {
      const allowedVerdict = await guiSession.evaluate({
        event: "PreToolUse",
        toolName: "computer_use",
        cwd: workspace,
        sessionId: "sess-cu-allow",
        workItemId: "wi-cu-allow",
      });
      expect(allowedVerdict.decision).toBe("allow");
    } finally {
      await guiSession.dispose();
    }
  });
});
