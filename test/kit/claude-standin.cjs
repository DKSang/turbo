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
