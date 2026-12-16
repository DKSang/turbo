import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AgentProvider, Sandbox } from "@ai-hero/sandcastle";
import { git } from "../../src/git.js";
import type { SafetyHookConfig } from "../../src/hooks.js";
import { createWorktreeLeaseManager, type WorktreeLeaseManager, type WorktreePoolStats } from "../../src/worktree.js";
import type { FakeAgentSpec } from "./fake-agent.js";

const FLAGS = ["-c", "core.longpaths=true", "-c", "branch.autoSetupMerge=false", "-c", "push.autoSetupRemote=false"];

function readHeadShaSync(cwd: string): string | undefined {
  try {
    const dotGit = path.join(cwd, ".git");
    let gitDir: string;
    let commonDir: string;
    if (statSync(dotGit).isDirectory()) {
      gitDir = dotGit;
      commonDir = dotGit;
    } else {
      const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
      if (!match) return undefined;
      gitDir = path.resolve(cwd, match[1]!.trim());
      const commonFile = path.join(gitDir, "commondir");
      commonDir = existsSync(commonFile) ? path.resolve(gitDir, readFileSync(commonFile, "utf8").trim()) : gitDir;
    }
    const head = readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
    if (/^[0-9a-f]{40}$/i.test(head)) return head;
    const refMatch = /^ref:\s*(.+)$/.exec(head);
    if (!refMatch) return undefined;
    const refPath = path.join(commonDir, ...refMatch[1]!.trim().split("/"));
    if (existsSync(refPath)) return readFileSync(refPath, "utf8").trim();
  } catch {}
  return undefined;
}

function branchRefExistsSync(repoRoot: string, branch: string): boolean {
  const ref = `refs/heads/${branch}`;
  const dotGit = path.join(repoRoot, ".git");
  try {
    if (statSync(dotGit).isDirectory()) {
      if (existsSync(path.join(dotGit, ...ref.split("/")))) return true;
      const packed = path.join(dotGit, "packed-refs");
      if (existsSync(packed)) {
        for (const line of readFileSync(packed, "utf8").split(/\r?\n/)) {
          if (!line || line.startsWith("#") || line.startsWith("^")) continue;
          const space = line.indexOf(" ");
          if (space !== -1 && line.slice(space + 1).trim() === ref) return true;
        }
      }
    }
  } catch {}
  return false;
}

function runHookProcess(command: string, args: string[], cwd: string, input: string): Promise<{ status: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", () => resolve({ status: null, stderr }));
    child.on("close", (status) => resolve({ status, stderr }));
    child.stdin.end(input);
  });
}

function parseFakeCommandSpec(command: string, env: Record<string, string> | undefined): { spec: FakeAgentSpec; settings?: SafetyHookConfig["settings"] } {
  const matches = [...command.matchAll(/'([^']*(?:'\\''[^']*)*)'/g)].map((m) => m[1]!.replaceAll("'\\''", "'"));
  const specFile = matches[2];
  const spec = JSON.parse(specFile ? readFileSync(specFile, "utf8") : (env?.FAKE_AGENT_SPEC ?? "{}")) as FakeAgentSpec;
  const settings = env?.FAKE_AGENT_SETTINGS ? (JSON.parse(env.FAKE_AGENT_SETTINGS) as SafetyHookConfig["settings"]) : undefined;
  return { spec, ...(settings ? { settings } : {}) };
}

async function runFakeInProcess(
  worktreePath: string,
  agent: AgentProvider,
  prompt: string,
  completionSignal: string | undefined,
  logPath: string | undefined,
): Promise<{ stdout: string; completionSignal: string | undefined; commits: { sha: string }[] }> {
  const startedAt = Date.now();
  const headBefore = readHeadShaSync(worktreePath);
  const { command, stdin } = agent.buildPrintCommand({ prompt, dangerouslySkipPermissions: true });
  const { spec, settings } = parseFakeCommandSpec(command, agent.env);
  const effectivePrompt = stdin ?? prompt;

  if (spec.recordTo) {
    appendFileSync(
      spec.recordTo,
      JSON.stringify({ prompt: effectivePrompt, cwd: worktreePath, scratchExists: existsSync(path.join(worktreePath, ".scratch")) }) + "\n",
    );
  }

  let toolWrites = 0;
  for (const call of spec.toolCalls ?? []) {
    let decision = "allowed";
    for (const group of settings?.hooks?.PreToolUse ?? []) {
      if (!new RegExp(`^(?:${group.matcher === "*" ? ".*" : group.matcher})$`).test(call.tool_name)) continue;
      for (const hook of group.hooks) {
        const payload = { session_id: "fake", cwd: worktreePath, hook_event_name: "PreToolUse", tool_name: call.tool_name, tool_input: call.tool_input };
        const r = await runHookProcess(hook.command, hook.args, worktreePath, JSON.stringify(payload));
        if (r.status !== 0) decision = `denied (exit ${r.status}): ${r.stderr.trim()}`;
      }
    }
    if (spec.toolLogTo) appendFileSync(spec.toolLogTo, JSON.stringify({ tool_name: call.tool_name, decision }) + "\n");
    if (decision === "allowed" && call.tool_name === "Write") {
      const rawPath = String(call.tool_input.file_path ?? "");
      const file = path.isAbsolute(rawPath) ? rawPath : path.resolve(worktreePath, rawPath);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, String(call.tool_input.content ?? ""));
      toolWrites++;
    }
  }

  for (const [file, content] of Object.entries(spec.rawWrites ?? {})) writeFileSync(file, content);

  for (const [rel, content] of Object.entries(spec.writes ?? {})) {
    const abs = path.join(worktreePath, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }

  if (spec.commit !== false && (Object.keys(spec.writes ?? {}).length > 0 || toolWrites > 0)) {
    await git(worktreePath, "-c", "user.name=fake-agent", "-c", "user.email=fake@example.invalid", "add", "-A");
    await git(worktreePath, "-c", "user.name=fake-agent", "-c", "user.email=fake@example.invalid", "commit", "-q", "-m", spec.commitMessage ?? "fake agent work");
  }

  if (spec.barrier) {
    const { dir, count, timeoutMs = 90_000 } = spec.barrier;
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, `agent-${process.pid}-${Math.random().toString(36).slice(2)}`), "");
    const until = Date.now() + timeoutMs;
    while (readdirSync(dir).length < count) {
      if (Date.now() > until) throw new Error("the other agents never started alongside this one");
      await new Promise((r) => setTimeout(r, 30));
    }
  }

  if (spec.busyMs) await new Promise((r) => setTimeout(r, spec.busyMs));

  if (spec.windowTo) {
    appendFileSync(spec.windowTo, JSON.stringify({ cwd: worktreePath, start: startedAt, end: Date.now() }) + "\n");
  }

  if (spec.exitCode) {
    throw new Error(`agent exited with code ${spec.exitCode}${spec.stderr ? `: ${spec.stderr}` : ""}`);
  }

  const text = spec.say ?? (spec.text ? spec.text + "\n" : "") + (spec.signal === false ? "finished without signalling" : "done <promise>COMPLETE</promise>");
  const u = spec.usage;
  const usageFields = u
    ? {
        num_turns: u.turns,
        total_cost_usd: u.totalCostUsd,
        usage: { input_tokens: u.inputTokens, output_tokens: u.outputTokens, cache_read_input_tokens: u.cacheReadTokens, cache_creation_input_tokens: u.cacheWriteTokens },
      }
    : {};
  const resultLine = JSON.stringify({ type: "result", result: text, ...usageFields });
  agent.parseStreamLine(JSON.stringify({ type: "text", text }));
  agent.parseStreamLine(resultLine);

  if (logPath) {
    mkdirSync(path.dirname(logPath), { recursive: true });
    writeFileSync(logPath, text + "\n", "utf8");
  }

  const headAfter = readHeadShaSync(worktreePath);
  const commits = headAfter && headAfter !== headBefore ? [{ sha: headAfter }] : [];
  const signal = completionSignal && text.includes(completionSignal) ? completionSignal : undefined;
  return { stdout: text, completionSignal: signal, commits };
}

/** Wrap the real Sandcastle-backed `createWorktreeLeaseManager` so worktree pooling is 100% real while `fakeAgent` scripts run in-process. */
export function wrapRealWorktreesWithFastAgent(repoRoot: string, options: { pool: boolean }): WorktreeLeaseManager {
  const real = createWorktreeLeaseManager(repoRoot, options);
  return {
    async acquire(acquireOpts) {
      const lease = await real.acquire(acquireOpts);
      const fastSandbox = {
        ...lease.sandbox,
        worktreePath: lease.worktreePath,
        async run(opts: { agent: AgentProvider; prompt: string; completionSignal?: string; logging?: { type: string; path?: string } }) {
          const logPath = opts.logging?.type === "file" ? opts.logging.path : undefined;
          return runFakeInProcess(lease.worktreePath, opts.agent, opts.prompt, opts.completionSignal, logPath);
        },
        close: () => lease.sandbox.close(),
      } as unknown as Sandbox;
      return { ...lease, sandbox: fastSandbox };
    },
    stats: () => real.stats(),
    close: () => real.close(),
  };
}

/** Fast real-git-worktree lease manager that runs `fakeAgent` scripts in-process without Sandcastle's `git fetch origin` overhead. */
export function fastWorktreeManager(repoRoot: string): WorktreeLeaseManager {
  let lockTail: Promise<unknown> = Promise.resolve();
  let closed = false;
  const counters: WorktreePoolStats = { hits: 0, misses: 0, returned: 0, discarded: 0, idle: 0 };

  function withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = lockTail.then(fn, fn);
    lockTail = run.catch(() => {});
    return run;
  }

  return {
    async acquire({ branch, baseBranch, deleteBranchOnRelease = false }) {
      return withLock(async () => {
        if (closed) throw new Error("worktree lease manager is closed");
        const target = path.join(repoRoot, ".sandcastle", "worktrees", branch.replaceAll("/", "-"));
        mkdirSync(path.dirname(target), { recursive: true });
        const args = branchRefExistsSync(repoRoot, branch) ? [target, branch] : ["-b", branch, target, baseBranch];
        const add = await git(repoRoot, ...FLAGS, "worktree", "add", "-q", ...args);
        if (add.exitCode !== 0) throw new Error(`could not create the worktree for branch ${branch}`);
        counters.misses += 1;

        const sandbox = {
          worktreePath: target,
          async run(opts: { agent: AgentProvider; prompt: string; completionSignal?: string; logging?: { type: string; path?: string } }) {
            const logPath = opts.logging?.type === "file" ? opts.logging.path : undefined;
            return runFakeInProcess(target, opts.agent, opts.prompt, opts.completionSignal, logPath);
          },
          async close() {},
        } as unknown as Sandbox;

        let released = false;
        const release = async (): Promise<void> => {
          if (released) return;
          released = true;
          await withLock(async () => {
            const status = await git(target, ...FLAGS, "status", "--porcelain");
            const dirty = status.exitCode !== 0 || status.stdout.trim() !== "";
            if (dirty) return;
            const removed = await git(repoRoot, ...FLAGS, "worktree", "remove", "--force", "--force", target);
            if (existsSync(target)) rmSync(target, { recursive: true, force: true });
            if (removed.exitCode !== 0) await git(repoRoot, "worktree", "prune");
            if (deleteBranchOnRelease) await git(repoRoot, "branch", "-D", branch);
          });
        };

        return { branch, worktreePath: target, sandbox, release };
      });
    },
    stats: () => ({ ...counters }),
    async close() {
      closed = true;
    },
  };
}
