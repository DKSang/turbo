import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { fileSafe } from "./evidence.js";
import { turboRoot } from "./guardrail.js";

const execFileAsync = promisify(execFile);

/** One hook denial, as the hook runtime appends it to the task's denial log. */
export interface HookDenial {
  at: string;
  tool: string;
  rule_id: string;
  reason: string;
  target: string;
}

/** Claude Code `settings.json` keys that install the safety hook (passed as `--settings`). */
export type SafetySettings = {
  hooks: {
    PreToolUse: {
      matcher: string;
      hooks: { type: "command"; command: string; args: string[]; timeout: number; onFailure: "block" }[];
    }[];
  };
};

/** What one agent session needs to run under Turbo's safety hooks. */
export interface SafetySession {
  settings: SafetySettings;
  policyPath: string;
  denialLog: string;
}

export interface InstallOptions {
  /** The target repo checkout on the host: where the guardrail configuration (and Customer workspace identifiers) live. */
  repoRoot: string;
  /** The task's own worktree: the only place the agent may write. */
  worktreePath: string;
  /** The run folder (outside the worktree): holds the compiled policy and the denial log. */
  runDir: string;
  taskId: string;
  /** Python executable; defaults to `$TURBO_PYTHON` or `python`. */
  python?: string;
}

/**
 * Compile the task's session policy and describe the PreToolUse hook for Claude Code. Throws when the policy
 * cannot be compiled (for example a corrupt guardrail configuration): the caller must not start the agent then.
 *
 * The hook runs in exec form (`command` + `args`, no shell), so it behaves the same under Git Bash, PowerShell
 * or cmd. `onFailure: "block"` and the hook's own exit code 2 mean a hook that cannot run blocks the call.
 */
export async function installSafetyHooks(o: InstallOptions): Promise<SafetySession> {
  const python = o.python ?? process.env.TURBO_PYTHON ?? "python";
  const script = path.join(turboRoot(), "harness", "core", "turbo_hook.py");
  // In a sub-folder, so `<run>/<task>.json` stays the only JSON file next to the task's evidence record.
  const hooksDir = path.join(o.runDir, "hooks");
  mkdirSync(hooksDir, { recursive: true });
  const policyPath = path.join(hooksDir, `${fileSafe(o.taskId)}.policy.json`);
  const denialLog = path.join(hooksDir, `${fileSafe(o.taskId)}.denials.jsonl`);
  try {
    await execFileAsync(
      python,
      ["-I", script, "compile", "--target", o.repoRoot, "--worktree", o.worktreePath, "--out", policyPath, "--protect", o.runDir],
      { encoding: "utf8", env: { ...process.env, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" } },
    );
  } catch (e) {
    const err = e as { stderr?: string; message: string };
    const detail = (err.stderr ?? err.message).trim().split(/\r?\n/).pop() ?? err.message;
    throw new Error(`safety hooks could not be installed: ${detail}`);
  }
  writeFileSync(denialLog, "");
  return {
    policyPath,
    denialLog,
    settings: {
      hooks: {
        PreToolUse: [
          {
            matcher: "*",
            hooks: [
              {
                type: "command",
                command: python,
                args: ["-I", script, "hook", "--policy", policyPath, "--denial-log", denialLog],
                timeout: 30,
                onFailure: "block",
              },
            ],
          },
        ],
      },
    },
  };
}

/** Denials the hook recorded for this session, oldest first. */
export function readDenials(session: SafetySession): HookDenial[] {
  if (!existsSync(session.denialLog)) return [];
  return readFileSync(session.denialLog, "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as HookDenial);
}
