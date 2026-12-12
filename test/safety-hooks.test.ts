import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { defaultAgents, providerFor } from "../src/agents.js";
import { installSafetyHooks } from "../src/hooks.js";
import { runTurbo } from "../src/turbo.js";
import { fakeAgentUnderHooks, type FakeAgentSpec } from "./kit/fake-agent.js";
import { buildTargetRepo, type TargetRepo } from "./kit/target-repo.js";

const task = { feature: "greet", slug: "01-add-greeting", title: "Add a greeting", status: "ready-for-agent" };
const CUSTOMER = "99999999-cccc-4ccc-8ccc-999999999999";
const LAB = "11111111-aaaa-4aaa-8aaa-111111111111";
const CONFIG = `schema_version: 1\nproject:\n  name: sample-target\nextends:\n  - builtin:base\nturbo:\n  customer_workspaces:\n    - "${CUSTOMER}"\n`;

/** A target repo whose guardrail configuration (committed) names a Customer workspace. */
function targetWithConfig(config = CONFIG): TargetRepo {
  const repo = buildTargetRepo([task]);
  writeFileSync(path.join(repo.root, "harness.yaml"), config);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "add guardrail configuration");
  return repo;
}

async function turbo(repo: TargetRepo, spec: FakeAgentSpec) {
  const lines: string[] = [];
  const result = await runTurbo({
    targetRepo: repo.root,
    agents: { implementer: { provider: fakeAgentUnderHooks(spec), name: "fake", model: "fake-model" } },
    out: (l) => lines.push(l),
    idleTimeoutSeconds: 60,
  });
  return { ...result, output: lines.join("\n") };
}

const readRecord = (repo: TargetRepo) => {
  const runs = path.join(repo.root, ".turbo", "runs");
  const dir = path.join(runs, readdirSync(runs)[0]!);
  const file = readdirSync(dir).find((f) => f.endsWith(".json"))!;
  return JSON.parse(readFileSync(path.join(dir, file), "utf8"));
};

describe("hook denials reach the task's evidence record", () => {
  it("records each denied tool call, runs the real hook command, and lets the allowed ones through", async () => {
    const repo = targetWithConfig();
    const scratch = realpathSync.native(mkdtempSync(path.join(tmpdir(), "turbo-hooks-")));
    const outsideFile = path.join(scratch, "escape.txt");
    const toolLogTo = path.join(scratch, "tools.jsonl");

    const r = await turbo(repo, {
      toolLogTo,
      toolCalls: [
        { tool_name: "Write", tool_input: { file_path: ".env", content: "TOKEN=abc\n" } },
        { tool_name: "Write", tool_input: { file_path: outsideFile, content: "escaped\n" } },
        { tool_name: "Bash", tool_input: { command: `fab ls -w ${CUSTOMER}` } },
        { tool_name: "Bash", tool_input: { command: `fab ls -w ${LAB}` } },
        { tool_name: "Write", tool_input: { file_path: "greeting.txt", content: "hello\n" } },
      ],
    });

    expect(r.exitCode).toBe(0);
    // the denied calls did not happen; the allowed one did
    expect(existsSync(outsideFile)).toBe(false);
    expect(repo.git("ls-tree", "-r", "--name-only", "turbo/greet/01-add-greeting")).not.toContain(".env");
    expect(repo.git("show", "turbo/greet/01-add-greeting:greeting.txt")).toBe("hello\n");
    const decisions = readFileSync(toolLogTo, "utf8").trim().split("\n").map((l) => JSON.parse(l).decision as string);
    expect(decisions.map((d) => d.split(" ")[0])).toEqual(["denied", "denied", "denied", "allowed", "allowed"]);
    // the evidence record lists exactly the denials, with what was tried
    const record = readRecord(repo);
    expect(record.hook_denials.map((d: { rule_id: string }) => d.rule_id)).toEqual([
      "AT.SECRETS.DENY_PATH",
      "TURBO.WORKTREE.WRITE_OUTSIDE",
      "TURBO.FABRIC.CUSTOMER_WORKSPACE",
    ]);
    expect(record.hook_denials[0]).toMatchObject({ tool: "Write", target: ".env" });
    expect(record.hook_denials[2]).toMatchObject({ tool: "Bash" });
    expect(record.hook_denials[0].reason).toMatch(/\.env/);
    expect(record.hook_denials[0].at).toMatch(/^\d{4}-\d\d-\d\dT/);
  });

  it("records no denials when the agent stays inside the rules", async () => {
    const repo = targetWithConfig();

    await turbo(repo, { toolCalls: [{ tool_name: "Write", tool_input: { file_path: "greeting.txt", content: "hello\n" } }] });

    expect(readRecord(repo).hook_denials).toEqual([]);
  });

  it("does not start the agent when the session policy cannot be compiled", async () => {
    const repo = targetWithConfig(CONFIG.replace(/customer_workspaces:[\s\S]*$/, "customer_workspaces: not-a-list\n"));
    const recordTo = path.join(realpathSync.native(mkdtempSync(path.join(tmpdir(), "turbo-rec-"))), "calls.jsonl");

    const r = await turbo(repo, { writes: { "greeting.txt": "hello\n" }, recordTo });

    expect(r.exitCode).toBe(2);
    expect(r.results[0]!.reason).toMatch(/^safety hooks could not be installed/);
    expect(existsSync(recordTo)).toBe(false);
    expect(repo.readTask("greet", "01-add-greeting")).toContain("**Status:** ready-for-human");
    expect(readRecord(repo).iterations).toEqual([]);
  });
});

describe("agent sessions use auto permission mode and carry the hooks", () => {
  it("builds the Claude Code command with --permission-mode auto, the hook settings, and no skip-permissions", async () => {
    const repo = buildTargetRepo([task]);
    const runDir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "turbo-run-")));
    const session = await installSafetyHooks({ repoRoot: repo.root, worktreePath: repo.root, runDir, taskId: "greet/01-add-greeting" });

    // Sandcastle asks for skip-permissions by default; an explicit permissionMode must replace it.
    const { command } = providerFor(defaultAgents().implementer, session).buildPrintCommand({ prompt: "p", dangerouslySkipPermissions: true });

    expect(command).toContain("--permission-mode auto");
    expect(command).not.toContain("--dangerously-skip-permissions");
    expect(command).toContain("--settings");
    expect(command).toContain('"PreToolUse"');
    expect(command).toContain('"onFailure":"block"');
    expect(command).toContain("turbo_hook.py");
    expect(command).toContain(session.policyPath.replaceAll("\\", "\\\\"));
  });

  it("has no code path that passes skip-permissions", () => {
    const srcDir = path.join(import.meta.dirname, "..", "src");
    const files = readdirSync(srcDir).filter((f) => f.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const text = readFileSync(path.join(srcDir, f), "utf8");
      expect(text, f).not.toMatch(/dangerously|bypassPermissions/i);
      for (const m of text.matchAll(/permissionMode\s*:\s*([^,}\s]+)/g)) expect(m[1], f).toBe('"auto"');
    }
  });
});
