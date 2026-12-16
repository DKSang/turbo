import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { fileSafe } from "./evidence.js";
import { pythonExe, repoGuardrailConfig, turboRoot } from "./guardrail.js";

const execFileAsync = promisify(execFile);

interface CompiledPolicyTemplate {
  baseFields: Record<string, unknown>;
  engineProtected: string[];
}

const compiledPolicyMemo = new Map<string, CompiledPolicyTemplate>();

function canonPath(raw: string): string {
  const abs = path.resolve(raw);
  const parts: string[] = [];
  let cur = abs;
  while (!existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    parts.unshift(path.basename(cur));
    cur = parent;
  }
  let resolved = existsSync(cur) ? realpathSync.native(cur) : cur;
  if (parts.length > 0) resolved = path.join(resolved, ...parts);
  if (resolved.startsWith("\\\\?\\")) resolved = resolved.slice(4);
  const posix = resolved.replaceAll("\\", "/");
  return process.platform === "win32" ? posix.toLowerCase() : posix;
}

function canonicalPolicyJson(body: Record<string, unknown>, pretty = false): string {
  const ordered: Record<string, unknown> = {};
  for (const key of Object.keys(body).sort()) ordered[key] = body[key];
  return pretty ? JSON.stringify(ordered, null, 2) + "\n" : JSON.stringify(ordered);
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function canMemoizeRepoConfig(text: string): boolean {
  const lines = text.split(/\r?\n/);
  let inExtends = false;
  for (const line of lines) {
    if (/^\s*#/.test(line) || line.trim() === "") continue;
    if (/^extends\s*:/.test(line)) {
      const rest = line.slice(line.indexOf(":") + 1).trim();
      if (rest !== "" && rest !== "[]") return false;
      inExtends = rest === "";
      continue;
    }
    if (inExtends) {
      const item = /^\s+-\s*(.+)$/.exec(line);
      if (item) {
        const value = item[1]!.trim().replace(/^['"]|['"]$/g, "");
        if (!value.startsWith("builtin:")) return false;
        continue;
      }
      if (!/^\s/.test(line)) inExtends = false;
    }
  }
  return true;
}

function policyMemoKey(root: string, python: string, repoRoot: string): string | undefined {
  const turboLayerPath = path.join(root, "guardrail", "turbo-layer.yaml");
  let turboHash: string;
  try {
    turboHash = sha256Hex(readFileSync(turboLayerPath, "utf8"));
  } catch {
    return undefined;
  }
  const repoConfig = repoGuardrailConfig(repoRoot);
  if (!repoConfig) return JSON.stringify([root, python, turboHash, "none"]);
  try {
    const text = readFileSync(repoConfig, "utf8");
    if (!canMemoizeRepoConfig(text)) return undefined;
    return JSON.stringify([root, python, turboHash, sha256Hex(text)]);
  } catch {
    return undefined;
  }
}

function stampSessionPolicy(
  template: CompiledPolicyTemplate,
  worktreePath: string,
  policyPath: string,
  runDir: string,
  agyHooksPath: string,
): void {
  const body: Record<string, unknown> = {
    ...template.baseFields,
    worktree: canonPath(worktreePath),
    protected_paths: [
      ...new Set([...template.engineProtected, canonPath(policyPath), canonPath(runDir), canonPath(agyHooksPath)]),
    ].sort(),
  };
  const digest = sha256Hex(canonicalPolicyJson(body, false));
  body.policy_sha256 = digest;
  writeFileSync(policyPath, canonicalPolicyJson(body, true), "utf8");
}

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

/** Read-only hook configuration view passed into pure `AgentProvider` factories. */
export interface SafetyHookConfig {
  readonly settings: SafetySettings;
  readonly policyPath: string;
  readonly denialLog: string;
  /** Staged Antigravity CLI hooks and `--settings`, present when opened with `antigravity: true`. */
  readonly antigravity?: StagedAntigravitySession;
}

/** Active safety-hook session owning compiled policy, staged hooks, denial reading, and deterministic teardown. */
export interface SafetySession extends SafetyHookConfig {
  /** Denials the safety hooks recorded for this session, oldest first. */
  readDenials(): HookDenial[];
  /** Remove Turbo's staged `.agents/hooks.json` entry while preserving any pre-existing non-Turbo hooks. Idempotent. */
  close(): void;
}

/** Options for opening one task or Orchestrator safety-hook session. */
export interface SafetySessionOptions {
  /** The target repo checkout on the host: where the guardrail configuration (and Customer workspace identifiers) live. */
  repoRoot: string;
  /** The task's own worktree: the only place the agent may write. */
  worktreePath: string;
  /** The run folder (outside the worktree): holds the compiled policy and the denial log. */
  runDir: string;
  taskId: string;
  /** Stage Antigravity `.agents/hooks.json` and per-session `--settings` upfront so provider construction stays pure. */
  antigravity?: boolean;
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

function buildAntigravitySettings(policyPath: string, worktreePath: string, repoRoot?: string, runDir?: string): AntigravitySettings {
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

function cleanupAntigravityHooks(worktreePath: string): void {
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

function stageAntigravityFiles(
  policyPath: string,
  denialLog: string,
  worktreePath: string,
  repoRoot: string,
  runDir: string,
  taskId: string,
  python: string,
): StagedAntigravitySession {
  const agyScript = path.join(turboRoot(), "harness", "core", "agy_hook.py");
  const hooksDir = path.join(worktreePath, ".agents");
  const hooksPath = path.join(hooksDir, "hooks.json");

  ensureExcludedSync(worktreePath, repoRoot, [AGY_HOOKS_REL]);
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

  const hookCommand = formatShellHookCommand(python, agyScript, policyPath, denialLog);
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

  try {
    const settings = buildAntigravitySettings(policyPath, worktreePath, repoRoot, runDir);
    const settingsDir = path.dirname(policyPath);
    mkdirSync(settingsDir, { recursive: true });
    const settingsPath = path.join(settingsDir, `${fileSafe(taskId)}.agy-settings.json`);
    writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n", "utf8");
    return { hooksPath, settingsPath, settings };
  } catch (e) {
    cleanupAntigravityHooks(worktreePath);
    throw e;
  }
}

/** Read recorded PreToolUse hook denials from a session's JSONL denial log, oldest first. */
export function readDenialLog(denialLog: string): HookDenial[] {
  if (!existsSync(denialLog)) return [];
  return readFileSync(denialLog, "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as HookDenial);
}

/**
 * Compile the task's session policy, initialize the denial log, and stage Antigravity hooks when requested.
 * Throws when the policy cannot be compiled: the caller must not start the agent then. Call `session.close()`
 * unconditionally in a `finally` block so staged `.agents/hooks.json` entries never linger in worktrees.
 */
export async function openSafetySession(o: SafetySessionOptions): Promise<SafetySession> {
  const root = turboRoot();
  const python = pythonExe(o.python);
  const script = path.join(root, "harness", "core", "turbo_hook.py");
  const hooksDir = path.join(o.runDir, "hooks");
  mkdirSync(hooksDir, { recursive: true });
  const policyPath = path.join(hooksDir, `${fileSafe(o.taskId)}.policy.json`);
  const denialLog = path.join(hooksDir, `${fileSafe(o.taskId)}.denials.jsonl`);
  const agyHooksPath = path.join(o.worktreePath, ".agents", "hooks.json");
  const memoKey = policyMemoKey(root, python, o.repoRoot);
  const cached = memoKey ? compiledPolicyMemo.get(memoKey) : undefined;
  if (cached) {
    stampSessionPolicy(cached, o.worktreePath, policyPath, o.runDir, agyHooksPath);
  } else {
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
    if (memoKey) {
      try {
        const compiled = JSON.parse(readFileSync(policyPath, "utf8")) as Record<string, unknown>;
        const sessionProtected = new Set([canonPath(policyPath), canonPath(o.runDir), canonPath(agyHooksPath)]);
        const rawProtected = Array.isArray(compiled.protected_paths)
          ? compiled.protected_paths.filter((p): p is string => typeof p === "string")
          : [];
        const engineProtected = rawProtected.filter((p) => !sessionProtected.has(p));
        const { worktree: _w, protected_paths: _p, policy_sha256: _s, ...baseFields } = compiled;
        compiledPolicyMemo.set(memoKey, { baseFields, engineProtected });
      } catch {}
    }
  }
  writeFileSync(denialLog, "");

  const antigravity = o.antigravity
    ? stageAntigravityFiles(policyPath, denialLog, o.worktreePath, o.repoRoot, o.runDir, o.taskId, python)
    : undefined;

  let closed = false;
  return {
    policyPath,
    denialLog,
    ...(antigravity ? { antigravity } : {}),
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
    readDenials: () => readDenialLog(denialLog),
    close: () => {
      if (closed || !antigravity) return;
      closed = true;
      cleanupAntigravityHooks(o.worktreePath);
    },
  };
}
