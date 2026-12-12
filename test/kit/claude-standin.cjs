// Stand-in for the `claude` CLI, started through a `claude.cmd` shim on PATH (the way npm installs it on Windows).
// Records its argv and stdin, commits one file in its cwd (the task worktree) unless an earlier invocation already did
// (so a second invocation, the Reviewer, finds nothing to fix), and prints Claude Code's stream-json.
const { execFileSync } = require("node:child_process");
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");

const stdin = readFileSync(0, "utf8");
appendFileSync(process.env.CLAUDE_STANDIN_RECORD, JSON.stringify({ argv: process.argv.slice(2), stdin }) + "\n");

if (!existsSync("greeting.txt")) {
  writeFileSync("greeting.txt", "hello\n");
  const git = (...a) => execFileSync("git", ["-c", "user.name=standin", "-c", "user.email=standin@example.invalid", ...a], { stdio: "ignore" });
  git("add", "-A");
  git("commit", "-m", "add greeting");
}

const text = "done <promise>COMPLETE</promise>";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
out({ type: "system", subtype: "init", session_id: "standin-session" });
out({ type: "assistant", message: { content: [{ type: "text", text }] } });
out({ type: "result", subtype: "success", is_error: false, result: text });
