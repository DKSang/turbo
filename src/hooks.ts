import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { fileSafe } from "./evidence.js";
import { pythonExe, repoGuardrailConfig, turboRoot } from "./guardrail.js";

const execFileAsync = promisify(execFile);

/** One hook denial, as the hook runtime appends it to the task's denial log. */
export interface HookDenial {
  at: string;
  tool: string;
  rule_id: string;
  reason: string;
  target: string;
}

type SafetySettings = {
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
  /** Target repo root used when compiling the session policy. */
  repoRoot?: string;
  /** Task worktree path the agent is allowed to write to. */
  worktreePath?: string;
  /** Run folder outside the worktree holding policy, logs and per-session settings. */
  runDir?: string;
  /** Task identifier for naming per-session files. */
  taskId?: string;
  /** Python executable used to run hooks. */
  python?: string;
}

/** Per-session `agy --settings` keys enforcing defense-in-depth alongside `.agents/hooks.json`. */
export interface AntigravitySettings {
  agentMode: "auto";
  allowNonWorkspaceAccess: false;
  permissions: {
    allow?: string[];
    deny: string[];
  };
}

/** Files staged for one Antigravity CLI session. */
export interface StagedAntigravitySession {
  hooksPath: string;
  settingsPath: string;
  settings: AntigravitySettings;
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

const AGY_HOOK_NAME = "turbo-safety-gate";
const AGY_HOOKS_REL = ".agents/hooks.json";

interface CompiledSessionPolicy {
  worktree: string;
  protected_paths?: string[];
  customer_workspaces?: string[];
  deny_read_write_globs?: string[];
  deny_bash_patterns?: string[];
}

function escapeRegex(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function formatShellHookCommand(python: string, script: string, policyPath: string, denialLog: string): string {
  if (process.platform === "win32") {
    const q = (s: string) => `"${s.replaceAll('"', '\\"')}"`;
    const exe = /\s/.test(python) ? `call ${q(python)}` : python;
    return `${exe} -I ${q(script)} --policy ${q(policyPath)} --denial-log ${q(denialLog)}`;
  }
  const sq = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
  return [python, "-I", script, "--policy", policyPath, "--denial-log", denialLog].map(sq).join(" ");
}

function isLinkedGitWorktreeSync(worktreePath: string): boolean {
  const dotGit = path.join(worktreePath, ".git");
  if (!existsSync(dotGit)) return false;
  if (!statSync(dotGit).isFile()) return false;
  return /^gitdir:\s*.+$/m.test(readFileSync(dotGit, "utf8"));
}

function resolveCommonGitDirSync(worktreePath: string, repoRoot?: string): string | undefined {
  for (const candidate of [worktreePath, repoRoot].filter((v): v is string => Boolean(v))) {
    const dotGit = path.join(candidate, ".git");
    if (!existsSync(dotGit)) continue;
    const st = statSync(dotGit);
    if (st.isDirectory()) return dotGit;
    const match = readFileSync(dotGit, "utf8").match(/^gitdir:\s*(.+)$/m);
    if (!match) continue;
    const gitDir = path.resolve(candidate, match[1]!.trim());
    const commonFile = path.join(gitDir, "commondir");
    if (existsSync(commonFile)) {
      return path.resolve(gitDir, readFileSync(commonFile, "utf8").trim());
    }
    return gitDir;
  }
  return undefined;
}

function ensureExcludedSync(worktreePath: string, repoRoot: string | undefined, entries: string[]): void {
  const gitDir = resolveCommonGitDirSync(worktreePath, repoRoot);
  if (!gitDir) return;
  const infoDir = path.join(gitDir, "info");
  mkdirSync(infoDir, { recursive: true });
  const excludeFile = path.join(infoDir, "exclude");
  const existing = existsSync(excludeFile) ? readFileSync(excludeFile, "utf8") : "";
  const have = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
  const missing = entries.filter((e) => !have.has(e));
  if (missing.length === 0) return;
  const lead = existing === "" || existing.endsWith("\n") ? "" : "\n";
  appendFileSync(excludeFile, `${lead}${missing.join("\n")}\n`);
}

function loadCompiledPolicySync(policyPath: string): CompiledSessionPolicy {
  const parsed = JSON.parse(readFileSync(policyPath, "utf8")) as Partial<CompiledSessionPolicy>;
  if (!parsed || typeof parsed.worktree !== "string" || parsed.worktree.trim() === "") {
    throw new Error(`compiled session policy is missing worktree: ${policyPath}`);
  }
  return parsed as CompiledSessionPolicy;
}

/**
 * Compile the task's session policy and describe the PreToolUse hook for Claude Code. Throws when the policy
 * cannot be compiled (for example a corrupt guardrail configuration): the caller must not start the agent then.
 *
 * The hook runs in exec form (`command` + `args`, no shell), so it behaves the same under Git Bash, PowerShell
 * or cmd. `onFailure: "block"` and the hook's own exit code 2 mean a hook that cannot run blocks the call.
 */
export async function installSafetyHooks(o: InstallOptions): Promise<SafetySession> {
  const python = pythonExe(o.python);
  const script = path.join(turboRoot(), "harness", "core", "turbo_hook.py");
  const hooksDir = path.join(o.runDir, "hooks");
  mkdirSync(hooksDir, { recursive: true });
  const policyPath = path.join(hooksDir, `${fileSafe(o.taskId)}.policy.json`);
  const denialLog = path.join(hooksDir, `${fileSafe(o.taskId)}.denials.jsonl`);
  const agyHooksPath = path.join(o.worktreePath, ".agents", "hooks.json");
  try {
    await execFileAsync(
      python,
      [
        "-I",
        script,
        "compile",
        "--target",
        o.repoRoot,
        "--worktree",
        o.worktreePath,
        "--out",
        policyPath,
        "--protect",
        o.runDir,
        "--protect",
        agyHooksPath,
      ],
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
    repoRoot: o.repoRoot,
    worktreePath: o.worktreePath,
    runDir: o.runDir,
    taskId: o.taskId,
    python,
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

/** Build per-session `agy --settings` JSON from the compiled session policy for defense-in-depth. */
export function buildAntigravitySettings(policyPath: string, worktreePath: string, repoRoot?: string, runDir?: string): AntigravitySettings {
  const policy = loadCompiledPolicySync(policyPath);
  const deny = new Set<string>();
  for (const glob of policy.deny_read_write_globs ?? []) {
    deny.add(`read_file(${glob})`);
  }
  for (const protectedPath of policy.protected_paths ?? []) {
    deny.add(`write_file(${protectedPath})`);
  }
  deny.add(`write_file(${path.join(worktreePath, ".agents", "hooks.json")})`);
  for (const pattern of policy.deny_bash_patterns ?? []) {
    deny.add(`command(regex:${pattern})`);
  }
  for (const ident of policy.customer_workspaces ?? []) {
    deny.add(`command(regex:(?i).*${escapeRegex(ident)}.*)`);
  }
  const allow = new Set<string>();
  if (isLinkedGitWorktreeSync(worktreePath)) {
    const commonGitDir = resolveCommonGitDirSync(worktreePath, repoRoot);
    if (commonGitDir) allow.add(`write_file(${commonGitDir})`);
    allow.add(`read_file(${turboRoot()})`);
    if (runDir) allow.add(`read_file(${runDir})`);
    if (repoRoot) {
      const repoConfig = repoGuardrailConfig(repoRoot);
      if (repoConfig) allow.add(`read_file(${repoConfig})`);
      const repoHarnessDir = path.join(repoRoot, "harness");
      if (existsSync(repoHarnessDir)) allow.add(`read_file(${repoHarnessDir})`);
      const gitConfigsDir = path.join(repoRoot, ".sandcastle", "gitconfigs");
      if (existsSync(gitConfigsDir)) allow.add(`read_file(${gitConfigsDir})`);
    }
  }
  return {
    agentMode: "auto",
    allowNonWorkspaceAccess: false,
    permissions: {
      ...(allow.size > 0 ? { allow: [...allow] } : {}),
      deny: [...deny],
    },
  };
}

/**
 * Stage Antigravity CLI safety hooks in `<worktree>/.agents/hooks.json` (git-excluded so it never leaks into
 * commits) and write a per-session `--settings` JSON file outside the worktree.
 */
export function stageAntigravitySession(session: SafetySession): StagedAntigravitySession {
  const policy = loadCompiledPolicySync(session.policyPath);
  const worktreePath = session.worktreePath ?? policy.worktree;
  const python = pythonExe(session.python);
  const agyScript = path.join(turboRoot(), "harness", "core", "agy_hook.py");
  const hooksDir = path.join(worktreePath, ".agents");
  const hooksPath = path.join(hooksDir, "hooks.json");

  ensureExcludedSync(worktreePath, session.repoRoot, [AGY_HOOKS_REL]);
  mkdirSync(hooksDir, { recursive: true });

  let existing: Record<string, unknown> = {};
  if (existsSync(hooksPath)) {
    try {
      const parsed = JSON.parse(readFileSync(hooksPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      }
    } catch {}
  }

  const hookCommand = formatShellHookCommand(python, agyScript, session.policyPath, session.denialLog);
  const nextHooks = {
    ...existing,
    [AGY_HOOK_NAME]: {
      PreToolUse: [
        {
          matcher: "*",
          hooks: [
            {
              type: "command",
              command: hookCommand,
              timeout: 30,
            },
          ],
        },
      ],
    },
  };
  writeFileSync(hooksPath, JSON.stringify(nextHooks, null, 2) + "\n", "utf8");

  const settings = buildAntigravitySettings(session.policyPath, worktreePath, session.repoRoot, session.runDir);
  const settingsDir = path.dirname(session.policyPath);
  mkdirSync(settingsDir, { recursive: true });
  const baseName = session.taskId ? fileSafe(session.taskId) : path.basename(session.policyPath, ".policy.json");
  const settingsPath = path.join(settingsDir, `${baseName}.agy-settings.json`);
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n", "utf8");

  return { hooksPath, settingsPath, settings };
}

/** Remove Turbo's staged hook entry from `<worktree>/.agents/hooks.json` and prune empty files/folders. */
export function cleanupAntigravityHooks(worktreePath: string): void {
  const hooksDir = path.join(worktreePath, ".agents");
  const hooksPath = path.join(hooksDir, "hooks.json");
  if (!existsSync(hooksPath)) return;
  try {
    const parsed = JSON.parse(readFileSync(hooksPath, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const rest = { ...(parsed as Record<string, unknown>) };
      delete rest[AGY_HOOK_NAME];
      if (Object.keys(rest).length > 0) {
        writeFileSync(hooksPath, JSON.stringify(rest, null, 2) + "\n", "utf8");
        return;
      }
    }
  } catch {}
  rmSync(hooksPath, { force: true });
  if (existsSync(hooksDir) && readdirSync(hooksDir).length === 0) {
    rmSync(hooksDir, { recursive: true, force: true });
  }
}

/** Denials the hook recorded for this session, oldest first. */
export function readDenials(session: SafetySession): HookDenial[] {
  if (!existsSync(session.denialLog)) return [];
  return readFileSync(session.denialLog, "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as HookDenial);
}
