import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const startedAt = Date.now();
const HEARTBEAT_MS = 200;
const heartbeat = setInterval(() => process.stdout.write(JSON.stringify({ type: "text", text: "working" }) + "\n"), HEARTBEAT_MS);
process.stdout.write(JSON.stringify({ type: "text", text: "started" }) + "\n");

const run = (command, args, { input } = {}) =>
  new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", () => resolve({ status: null, stderr }));
    child.on("close", (status) => resolve({ status, stderr }));
    child.stdin.end(input ?? "");
  });
const prompt = readFileSync(0, "utf8");
const spec = JSON.parse(process.argv[2] ? readFileSync(process.argv[2], "utf8") : (process.env.FAKE_AGENT_SPEC ?? "{}"));

if (spec.recordTo) {
  appendFileSync(
    spec.recordTo,
    JSON.stringify({ prompt, cwd: process.cwd(), scratchExists: existsSync(".scratch") }) + "\n",
  );
}

const settings = process.env.FAKE_AGENT_SETTINGS ? JSON.parse(process.env.FAKE_AGENT_SETTINGS) : undefined;
let toolWrites = 0;
for (const call of spec.toolCalls ?? []) {
  let decision = "allowed";
  for (const group of settings?.hooks?.PreToolUse ?? []) {
    if (!new RegExp(`^(?:${group.matcher === "*" ? ".*" : group.matcher})$`).test(call.tool_name)) continue;
    for (const hook of group.hooks) {
      const payload = { session_id: "fake", cwd: process.cwd(), hook_event_name: "PreToolUse", tool_name: call.tool_name, tool_input: call.tool_input };
      const r = await run(hook.command, hook.args, { input: JSON.stringify(payload) });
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
  const git = (...a) => run("git", ["-c", "user.name=fake-agent", "-c", "user.email=fake@example.invalid", ...a]);
  await git("add", "-A");
  const nothingStaged = (await git("diff", "--cached", "--quiet")).status === 0;
  if (!nothingStaged) await git("commit", "-m", spec.commitMessage ?? "fake agent work");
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

if (spec.hang) {
  clearInterval(heartbeat);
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

clearInterval(heartbeat);

if (spec.windowTo) appendFileSync(spec.windowTo, JSON.stringify({ cwd: process.cwd(), start: startedAt, end: Date.now() }) + "\n");

if (spec.stderr) process.stderr.write(spec.stderr + "\n");
if (spec.exitCode) process.exit(spec.exitCode);

const text = spec.say ?? (spec.text ? spec.text + "\n" : "") + (spec.signal === false ? "finished without signalling" : "done <promise>COMPLETE</promise>");
process.stdout.write(JSON.stringify({ type: "text", text }) + "\n");
const u = spec.usage;
const usageFields = u
  ? {
      num_turns: u.turns,
      total_cost_usd: u.totalCostUsd,
      usage: { input_tokens: u.inputTokens, output_tokens: u.outputTokens, cache_read_input_tokens: u.cacheReadTokens, cache_creation_input_tokens: u.cacheWriteTokens },
    }
  : {};
process.stdout.write(JSON.stringify({ type: "result", result: text, ...usageFields }) + "\n");
