// Scripted stand-in for a coding agent. Runs with cwd = the task worktree.
// Behaviour comes from the JSON in env FAKE_AGENT_SPEC (see fake-agent.ts). Must drain stdin (Sandcastle 0.19.0).
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const prompt = readFileSync(0, "utf8");
const spec = JSON.parse(process.env.FAKE_AGENT_SPEC ?? "{}");

if (spec.recordTo) {
  appendFileSync(
    spec.recordTo,
    JSON.stringify({ prompt, cwd: process.cwd(), scratchExists: existsSync(".scratch") }) + "\n",
  );
}

for (const [rel, content] of Object.entries(spec.writes ?? {})) {
  mkdirSync(path.dirname(rel) === "." ? "." : path.dirname(rel), { recursive: true });
  writeFileSync(rel, content);
}

if (spec.commit !== false && Object.keys(spec.writes ?? {}).length > 0) {
  const git = (...a) => execFileSync("git", ["-c", "user.name=fake-agent", "-c", "user.email=fake@example.invalid", ...a], { stdio: "ignore" });
  git("add", "-A");
  git("commit", "-m", spec.commitMessage ?? "fake agent work");
}

if (spec.stderr) process.stderr.write(spec.stderr + "\n");
if (spec.exitCode) process.exit(spec.exitCode);

const text = spec.signal === false ? "finished without signalling" : "done <promise>COMPLETE</promise>";
process.stdout.write(JSON.stringify({ type: "text", text }) + "\n");
process.stdout.write(JSON.stringify({ type: "result", result: text }) + "\n");
