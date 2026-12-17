import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { agentsFor, defaultAgents, providerFor } from "../src/agents.js";
import { runCli } from "../src/cli.js";
import { pythonExe, turboRoot } from "../src/guardrail.js";
import { openSafetySession } from "../src/hooks.js";
import { loadTurboModelConfig } from "../src/model-config.js";
import { runTurbo } from "../src/turbo.js";
import { fakeAgent } from "./kit/fake-agent.js";
import { fastGuardrailGate } from "./kit/fast-gate.js";
import { fastWorktreeManager } from "./kit/fast-worktree.js";
import { buildTargetRepo, type TaskFixture } from "./kit/target-repo.js";

const ready: TaskFixture = { feature: "greet", slug: "01-add-greeting", title: "Add a greeting", status: "ready-for-agent" };

describe("per-role model and effort configuration (ticket 11)", () => {
  it("loads default turbo.config.json with neon-medium orchestrator/reviewer and hydrogen-high implementer/fix for agy", () => {
    const cfg = loadTurboModelConfig();
    expect(cfg.backends.agy).toEqual({
      orchestrator: { model: "gemini-4-neon-medium" },
      implementer: { model: "gemini-4-hydrogen-high" },
      fix: { model: "gemini-4-hydrogen-high" },
      reviewer: { model: "gemini-4-neon-medium" },
    });
    expect(cfg.backends.claude).toEqual({
      orchestrator: { model: "claude-opus-5-5", effort: "medium" },
      implementer: { model: "claude-sonnet-5-5", effort: "high" },
      fix: { model: "claude-sonnet-5-5", effort: "high" },
      reviewer: { model: "claude-opus-5-5", effort: "medium" },
    });

    const agy = agentsFor("agy");
    expect(agy.orchestrator).toMatchObject({ name: "antigravity", model: "gemini-4-neon-medium" });
    expect(agy.reviewer).toMatchObject({ name: "antigravity", model: "gemini-4-neon-medium" });
    expect(agy.implementer).toMatchObject({ name: "antigravity", model: "gemini-4-hydrogen-high" });
    expect(agy.fix).toMatchObject({ name: "antigravity", model: "gemini-4-hydrogen-high" });

    const claude = defaultAgents();
    expect(claude.implementer).toMatchObject({ name: "claude-code", model: "claude-sonnet-5-5", effort: "high" });
    expect(claude.fix).toMatchObject({ name: "claude-code", model: "claude-sonnet-5-5", effort: "high" });
    expect(claude.reviewer).toMatchObject({ name: "claude-code", model: "claude-opus-5-5", effort: "medium" });
    expect(claude.orchestrator).toMatchObject({ name: "claude-code", model: "claude-opus-5-5", effort: "medium" });
  });

  it("loads a custom --config file with distinct role models/efforts and rejects invalid config files", async () => {
    const repo = buildTargetRepo([ready]);
    const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "turbo-model-cfg-")));
    try {
      const customPath = path.join(dir, "experiment.json");
      writeFileSync(
        customPath,
        JSON.stringify({
          schema_version: 1,
          backends: {
            claude: {
              orchestrator: { model: "claude-sonnet-5-5", effort: "low" },
              implementer: { model: "claude-sonnet-5-5", effort: "medium" },
              fix: { model: "claude-sonnet-5-5", effort: "low" },
              reviewer: { model: "claude-opus-5-5", effort: "low" },
            },
            agy: {
              orchestrator: { model: "gemini-4-carbon-low", effort: "low" },
              implementer: { model: "gemini-4-hydrogen-medium", effort: "medium" },
              fix: { model: "gemini-4-carbon-medium", effort: "low" },
              reviewer: { model: "gemini-4-neon-medium", effort: "medium" },
            },
          },
        }),
      );
      const runDir = path.join(dir, "run");
      const session = await openSafetySession({
        repoRoot: repo.root,
        worktreePath: repo.root,
        runDir,
        taskId: "greet/01-add-greeting",
        antigravity: true,
      });
      try {
        const agy = agentsFor("agy", { configPath: customPath, bin: "agy" });
        expect(agy.implementer).toMatchObject({ model: "gemini-4-hydrogen-medium", effort: "medium" });
        expect(agy.fix).toMatchObject({ model: "gemini-4-carbon-medium", effort: "low" });
        expect(agy.reviewer).toMatchObject({ model: "gemini-4-neon-medium", effort: "medium" });
        const fixCmd = providerFor(agy.fix!, session).buildPrintCommand({ prompt: "fix", dangerouslySkipPermissions: true }).command;
        expect(fixCmd).toContain("'--model' 'gemini-4-carbon-medium'");
        expect(fixCmd).toContain("'--effort' 'low'");

        const claude = agentsFor("claude", { configPath: customPath });
        expect(claude.fix).toMatchObject({ model: "claude-sonnet-5-5", effort: "low" });
        const claudeFixCmd = providerFor(claude.fix!, session).buildPrintCommand({ prompt: "fix", dangerouslySkipPermissions: true }).command;
        expect(claudeFixCmd).toContain("--model 'claude-sonnet-5-5'");
        expect(claudeFixCmd).toContain("--effort low");
      } finally {
        session.close();
      }

      const badPath = path.join(dir, "bad.json");
      writeFileSync(badPath, JSON.stringify({ schema_version: 2, backends: {} }));
      const lines: string[] = [];
      const exitCode = await runCli(["--agent", "agy", "--config", badPath, repo.root], { out: (l) => lines.push(l) });
      expect(exitCode).toBe(1);
      expect(lines.join("\n")).toContain("schema_version 1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("dispatches guardrail fix rounds to agents.fix, records effort per iteration, and passes task-run-record schema validation", async () => {
    const repo = buildTargetRepo([ready]);
    const result = await runTurbo({
      targetRepo: repo.root,
      agents: {
        implementer: {
          provider: fakeAgent({ writes: { "bad.py": "x = 1  # noqa\n" }, commitMessage: "initial commit" }),
          name: "fake-impl",
          model: "gemini-4-hydrogen-high",
          effort: "high",
        },
        fix: {
          provider: fakeAgent({ writes: { "bad.py": "x = 1\n" }, commitMessage: "fix commit" }),
          name: "fake-fix",
          model: "gemini-4-carbon-medium",
          effort: "low",
        },
        reviewer: {
          provider: fakeAgent({ text: '<review-findings>\n{"findings": []}\n</review-findings>' }),
          name: "fake-rev",
          model: "gemini-4-neon-medium",
          effort: "medium",
        },
      },
      out: () => {},
      idleTimeoutSeconds: 60,
      guardrailGate: fastGuardrailGate(repo.root),
      worktreeManager: fastWorktreeManager,
    });

    expect(result.exitCode).toBe(0);
    const runsDir = path.join(repo.root, ".turbo", "runs");
    const runDir = path.join(runsDir, readdirSync(runsDir)[0]!);
    const recordFile = path.join(runDir, readdirSync(runDir).find((f) => f.endsWith(".json"))!);
    const record = JSON.parse(readFileSync(recordFile, "utf8"));
    expect(record.outcome).toBe("handed-off");
    expect(record.fix_rounds).toBe(1);
    expect(record.iterations.map((i: { role: string; fix_round?: number; model: string; effort?: string }) => ({
      role: i.role,
      fix_round: i.fix_round,
      model: i.model,
      effort: i.effort,
    }))).toEqual([
      { role: "implementer", fix_round: undefined, model: "gemini-4-hydrogen-high", effort: "high" },
      { role: "implementer", fix_round: 1, model: "gemini-4-carbon-medium", effort: "low" },
      { role: "reviewer", fix_round: undefined, model: "gemini-4-neon-medium", effort: "medium" },
    ]);

    const validator = path.join(turboRoot(), "harness", "validate_run_record.py");
    const validationOut = execFileSync(pythonExe(), [validator, recordFile], { encoding: "utf8" });
    expect(validationOut).toContain(": OK");
  });

  it("falls back to agents.implementer for fix rounds when agents.fix is omitted and passes schema validation", async () => {
    const repo = buildTargetRepo([ready]);
    const result = await runTurbo({
      targetRepo: repo.root,
      agents: {
        implementer: {
          provider: fakeAgent(({ index }) =>
            index === 0
              ? { writes: { "bad.py": "x = 1  # noqa\n" }, commitMessage: "initial commit" }
              : { writes: { "bad.py": "x = 1\n" }, commitMessage: "fallback fix commit" },
          ),
          name: "fake-impl",
          model: "gemini-4-hydrogen-high",
          effort: "high",
        },
        reviewer: {
          provider: fakeAgent({ text: '<review-findings>\n{"findings": []}\n</review-findings>' }),
          name: "fake-rev",
          model: "gemini-4-neon-medium",
          effort: "medium",
        },
      },
      out: () => {},
      idleTimeoutSeconds: 60,
      guardrailGate: fastGuardrailGate(repo.root),
      worktreeManager: fastWorktreeManager,
    });

    expect(result.exitCode).toBe(0);
    const runsDir = path.join(repo.root, ".turbo", "runs");
    const runDir = path.join(runsDir, readdirSync(runsDir)[0]!);
    const recordFile = path.join(runDir, readdirSync(runDir).find((f) => f.endsWith(".json"))!);
    const record = JSON.parse(readFileSync(recordFile, "utf8"));
    expect(record.outcome).toBe("handed-off");
    expect(record.fix_rounds).toBe(1);
    expect(record.iterations.map((i: { role: string; fix_round?: number; agent: string; model: string }) => ({
      role: i.role,
      fix_round: i.fix_round,
      agent: i.agent,
      model: i.model,
    }))).toEqual([
      { role: "implementer", fix_round: undefined, agent: "fake-impl", model: "gemini-4-hydrogen-high" },
      { role: "implementer", fix_round: 1, agent: "fake-impl", model: "gemini-4-hydrogen-high" },
      { role: "reviewer", fix_round: undefined, agent: "fake-rev", model: "gemini-4-neon-medium" },
    ]);

    const validator = path.join(turboRoot(), "harness", "validate_run_record.py");
    const validationOut = execFileSync(pythonExe(), [validator, recordFile], { encoding: "utf8" });
    expect(validationOut).toContain(": OK");
  });
});

describe("pythonExe precedence and target .venv auto-discovery", () => {
  it("resolves explicit > TURBO_PYTHON > non-empty <repoRoot>/.venv > python, skipping 0-byte stubs", () => {
    const priorEnv = process.env.TURBO_PYTHON;
    const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "turbo-py-exe-")));
    try {
      delete process.env.TURBO_PYTHON;
      expect(pythonExe(undefined, dir)).toBe("python");

      const scriptsDir = path.join(dir, ".venv", "Scripts");
      const binDir = path.join(dir, ".venv", "bin");
      mkdirSync(scriptsDir, { recursive: true });
      mkdirSync(binDir, { recursive: true });
      const winPython = path.join(scriptsDir, "python.exe");
      const posixPython = path.join(binDir, "python");

      writeFileSync(winPython, "");
      writeFileSync(posixPython, "");
      expect(pythonExe(undefined, dir)).toBe("python");
      expect(pythonExe("", dir)).toBe("python");
      expect(pythonExe("   ", dir)).toBe("python");

      writeFileSync(posixPython, "#!/bin/sh\n");
      expect(pythonExe(undefined, dir)).toBe(posixPython);

      writeFileSync(winPython, "MZ");
      const preferred = process.platform === "win32" ? winPython : posixPython;
      expect(pythonExe(undefined, dir)).toBe(preferred);
      expect(pythonExe("  ", dir)).toBe(preferred);

      process.env.TURBO_PYTHON = "   ";
      expect(pythonExe(undefined, dir)).toBe(preferred);

      process.env.TURBO_PYTHON = "/env/python3";
      expect(pythonExe(undefined, dir)).toBe("/env/python3");
      expect(pythonExe("", dir)).toBe("/env/python3");

      expect(pythonExe("/explicit/python3", dir)).toBe("/explicit/python3");

      const dirAsFile = realpathSync.native(mkdtempSync(path.join(tmpdir(), "turbo-py-dir-")));
      try {
        delete process.env.TURBO_PYTHON;
        mkdirSync(path.join(dirAsFile, ".venv", "Scripts", "python.exe"), { recursive: true });
        expect(pythonExe(undefined, dirAsFile)).toBe("python");
      } finally {
        rmSync(dirAsFile, { recursive: true, force: true });
      }
    } finally {
      if (priorEnv === undefined) delete process.env.TURBO_PYTHON;
      else process.env.TURBO_PYTHON = priorEnv;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
