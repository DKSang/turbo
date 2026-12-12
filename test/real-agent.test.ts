import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultAgents } from "../src/agents.js";
import { runTurbo } from "../src/turbo.js";
import { fakeAgent, fakeAgents, type FakeAgentSpec } from "./kit/fake-agent.js";
import { buildTargetRepo, type TargetRepo } from "./kit/target-repo.js";

const task = { feature: "greet", slug: "01-add-greeting", title: "Add a greeting", status: "ready-for-agent" };

async function turbo(repo: TargetRepo, spec: FakeAgentSpec, idleTimeoutSeconds: number) {
  const lines: string[] = [];
  const result = await runTurbo({
    targetRepo: repo.root,
    agents: fakeAgents(fakeAgent(spec)),
    out: (l) => lines.push(l),
    idleTimeoutSeconds,
  });
  return { ...result, output: lines.join("\n") };
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("a silent agent", () => {
  it("fails its task at the idle timeout instead of hanging the run", async () => {
    const repo = buildTargetRepo([task]);
    const pidsTo = path.join(mkdtempSync(path.join(realpathSync.native(tmpdir()), "turbo-pids-")), "pids.json");

    const started = Date.now();
    const r = await turbo(repo, { hang: { pidsTo } }, 2);

    expect(Date.now() - started).toBeLessThan(60_000);
    expect(r.exitCode).toBe(2);
    expect(r.results[0]!.outcome).toBe("ready-for-human");
    expect(r.results[0]!.reason).toMatch(/idle/i);
    expect(repo.readTask("greet", "01-add-greeting")).toContain("**Status:** ready-for-human");
    expect(repo.readTask("greet", "01-add-greeting")).toMatch(/- \d{4}-\d{2}-\d{2}: ready-for-human: agent run failed: .*idle/i);
  });

  it("leaves no agent process behind after the idle timeout", async () => {
    const repo = buildTargetRepo([task]);
    const pidsTo = path.join(mkdtempSync(path.join(realpathSync.native(tmpdir()), "turbo-pids-")), "pids.json");

    await turbo(repo, { hang: { pidsTo } }, 2);

    const pids: number[] = JSON.parse(readFileSync(pidsTo, "utf8"));
    expect(pids).toHaveLength(2);
    // the agent itself and the child it started are both gone
    const deadline = Date.now() + 10_000;
    while (pids.some(alive) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
    expect(pids.map(alive)).toEqual([false, false]);
  });
});

describe("the real Claude Code configuration", () => {
  it("runs the Implementer as Sonnet 5.5 at high effort in auto permission mode", () => {
    const { implementer } = defaultAgents();
    expect(implementer).toMatchObject({ name: "claude-code", model: "claude-sonnet-5-5" });

    const session = { settings: { hooks: { PreToolUse: [] } }, policyPath: "p", denialLog: "d" };
    const provider = typeof implementer.provider === "function" ? implementer.provider(session) : implementer.provider;
    const { command, stdin } = provider.buildPrintCommand({ prompt: "the prompt", dangerouslySkipPermissions: true });

    expect(command).toMatch(/^claude --print /);
    expect(command).toContain("--model 'claude-sonnet-5-5'");
    expect(command).toContain("--effort high");
    expect(command).toContain("--permission-mode auto");
    expect(stdin).toBe("the prompt");
  });
});

describe.runIf(process.platform === "win32")("Claude Code installed as a Windows .cmd shim", () => {
  const savedPath = process.env.PATH;
  afterEach(() => {
    process.env.PATH = savedPath;
    delete process.env.CLAUDE_STANDIN_RECORD;
  });

  it("is started with the configured arguments, the prompt on stdin and the safety hooks, and its commit is handed off", async () => {
    const bin = mkdtempSync(path.join(realpathSync.native(tmpdir()), "turbo-claude-bin-"));
    const standin = path.join(import.meta.dirname, "kit", "claude-standin.cjs");
    writeFileSync(path.join(bin, "claude.cmd"), `@ECHO off\r\nnode "${standin}" %*\r\n`);
    const record = path.join(bin, "calls.jsonl");
    process.env.PATH = `${bin};${savedPath}`;
    process.env.CLAUDE_STANDIN_RECORD = record;
    const repo = buildTargetRepo([{ ...task, body: "Say hello on two lines.\nSecond line with \"quotes\" and 100% of %PATH%." }]);

    const lines: string[] = [];
    const r = await runTurbo({ targetRepo: repo.root, agents: defaultAgents(), out: (l) => lines.push(l), idleTimeoutSeconds: 60 });

    expect(r.exitCode).toBe(0);
    expect(repo.git("show", "turbo/greet/01-add-greeting:greeting.txt")).toBe("hello\n");
    const [call, reviewCall, ...rest] = readFileSync(record, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(rest).toEqual([]);
    expect(call.argv).toEqual(expect.arrayContaining(["--print", "--permission-mode", "auto", "--model", "claude-sonnet-5-5", "--effort", "high"]));
    expect(call.argv).not.toContain("--dangerously-skip-permissions");
    expect(call.stdin).toContain('Second line with "quotes" and 100% of %PATH%.');
    const settings = JSON.parse(call.argv[call.argv.indexOf("--settings") + 1]);
    expect(settings.hooks.PreToolUse[0].hooks[0]).toMatchObject({ type: "command", onFailure: "block" });
    // the Reviewer is the second, separate claude invocation: Opus 5.5, medium effort, auto mode, hooks, a prompt of its own
    expect(reviewCall.argv).toEqual(expect.arrayContaining(["--print", "--permission-mode", "auto", "--model", "claude-opus-5-5", "--effort", "medium"]));
    expect(reviewCall.argv).not.toContain("--dangerously-skip-permissions");
    expect(reviewCall.argv).toContain("--settings");
    expect(reviewCall.stdin).toContain("You are the Reviewer");
    expect(reviewCall.stdin).toContain('Second line with "quotes" and 100% of %PATH%.');
  });
});
