// Scripted stand-in for a coding agent. Runs with cwd = the task worktree.
// Behaviour comes from the JSON in env FAKE_AGENT_SPEC (see fake-agent.ts). Must drain stdin (Sandcastle 0.19.0).
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const startedAt = Date.now();
const prompt = readFileSync(0, "utf8");
const spec = JSON.parse(process.argv[2] ? readFileSync(process.argv[2], "utf8") : (process.env.FAKE_AGENT_SPEC ?? "{}"));

if (spec.recordTo) {
  appendFileSync(
    spec.recordTo,
    JSON.stringify({ prompt, cwd: process.cwd(), scratchExists: existsSync(".scratch") }) + "\n",
  );
}

// Tool calls go through the session's PreToolUse hook first, as Claude Code does: JSON on stdin, exec form (no shell).
// A hook that exits with anything but 0 blocks the call (the hook is installed with onFailure "block").
const settings = process.env.FAKE_AGENT_SETTINGS ? JSON.parse(process.env.FAKE_AGENT_SETTINGS) : undefined;
let toolWrites = 0;
for (const call of spec.toolCalls ?? []) {
  let decision = "allowed";
  for (const group of settings?.hooks?.PreToolUse ?? []) {
    if (!new RegExp(`^(?:${group.matcher === "*" ? ".*" : group.matcher})$`).test(call.tool_name)) continue;
    for (const hook of group.hooks) {
      const payload = { session_id: "fake", cwd: process.cwd(), hook_event_name: "PreToolUse", tool_name: call.tool_name, tool_input: call.tool_input };
      const r = spawnSync(hook.command, hook.args, { input: JSON.stringify(payload), encoding: "utf8" });
      if (r.status !== 0) decision = `denied (exit ${r.status}): ${r.stderr.trim()}`;
    }
  }
  if (spec.toolLogTo) appendFileSync(spec.toolLogTo, JSON.stringify({ tool_name: call.tool_name, decision }) + "\n");
  if (decision === "allowed" && call.tool_name === "Write") {
    const file = path.resolve(call.tool_input.file_path);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, call.tool_input.content ?? "");
    toolWrites++;
  }
}

for (const [file, content] of Object.entries(spec.rawWrites ?? {})) writeFileSync(file, content);

for (const [rel, content] of Object.entries(spec.writes ?? {})) {
  mkdirSync(path.dirname(rel) === "." ? "." : path.dirname(rel), { recursive: true });
  writeFileSync(rel, content);
}

if (spec.commit !== false && (Object.keys(spec.writes ?? {}).length > 0 || toolWrites > 0)) {
  const git = (...a) => execFileSync("git", ["-c", "user.name=fake-agent", "-c", "user.email=fake@example.invalid", ...a], { stdio: "ignore" });
  git("add", "-A");
  // An agent that rewrites a file with the same content has nothing to commit.
  const nothingStaged = spawnSync("git", ["diff", "--cached", "--quiet"]).status === 0;
  if (!nothingStaged) git("commit", "-m", spec.commitMessage ?? "fake agent work");
}

if (spec.barrier) {
  const { dir, count, timeoutMs = 90_000 } = spec.barrier;
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `agent-${process.pid}`), "");
  const until = Date.now() + timeoutMs;
  while (readdirSync(dir).length < count) {
    if (Date.now() > until) {
      process.stderr.write("the other agents never started alongside this one\n");
      process.exit(4);
    }
    process.stdout.write(JSON.stringify({ type: "text", text: "waiting" }) + "\n");
    await new Promise((r) => setTimeout(r, 200));
  }
}

// A silent agent that never finishes and has left a child process of its own behind (like a stuck `claude`).
if (spec.hang) {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  writeFileSync(spec.hang.pidsTo, JSON.stringify([process.pid, child.pid]));
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}

if (spec.busyMs) {
  const until = Date.now() + spec.busyMs;
  while (Date.now() < until) {
    process.stdout.write(JSON.stringify({ type: "text", text: "working" }) + "\n");
    await new Promise((r) => setTimeout(r, 200));
  }
}

if (spec.windowTo) appendFileSync(spec.windowTo, JSON.stringify({ cwd: process.cwd(), start: startedAt, end: Date.now() }) + "\n");

if (spec.stderr) process.stderr.write(spec.stderr + "\n");
if (spec.exitCode) process.exit(spec.exitCode);

const text = spec.say ?? (spec.text ? spec.text + "\n" : "") + (spec.signal === false ? "finished without signalling" : "done <promise>COMPLETE</promise>");
process.stdout.write(JSON.stringify({ type: "text", text }) + "\n");
process.stdout.write(JSON.stringify({ type: "result", result: text }) + "\n");
