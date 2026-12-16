const { execFileSync, spawnSync } = require("node:child_process");
const { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const path = require("node:path");

const rawStdin = readFileSync(0, "utf8");
const firstLine = rawStdin.split(/\r?\n/).find((l) => l.trim() !== "") ?? "";
const message = firstLine ? JSON.parse(firstLine) : null;
const argv = process.argv.slice(2);
const settingsIdx = argv.indexOf("--settings");
const settingsPath = settingsIdx >= 0 ? argv[settingsIdx + 1] : undefined;
const settingsContent = settingsPath && existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, "utf8")) : null;
const hooksPath = path.join(process.cwd(), ".agents", "hooks.json");
const hooksJson = existsSync(hooksPath) ? JSON.parse(readFileSync(hooksPath, "utf8")) : null;

if (process.env.AGY_STANDIN_RECORD) {
  appendFileSync(
    process.env.AGY_STANDIN_RECORD,
    JSON.stringify({
      argv,
      stdin: rawStdin,
      message,
      cwd: process.cwd(),
      hooksJsonExists: existsSync(hooksPath),
      settingsPath,
      settingsContent,
    }) + "\n",
  );
}

const promptText = typeof message?.message?.content === "string" ? message.message.content : "";
const isReviewer = promptText.includes("You are the Reviewer");
const isOrchestrator = promptText.includes("You are the Orchestrator");

function runStagedPreToolHooks(call) {
  if (!hooksJson || typeof hooksJson !== "object") return { decision: "allow" };
  for (const def of Object.values(hooksJson)) {
    if (!def || typeof def !== "object" || def.enabled === false) continue;
    for (const group of def.PreToolUse ?? []) {
      const pattern = group.matcher === "*" || group.matcher === "" ? ".*" : group.matcher;
      if (!new RegExp(`^(?:${pattern})$`).test(call.name)) continue;
      for (const hook of group.hooks ?? []) {
        const payload = {
          conversationId: "standin-conv-1",
          rootConversationId: "standin-conv-1",
          workspacePaths: [process.cwd()],
          cwd: process.cwd(),
          hookEventName: "PreToolUse",
          stepIdx: 1,
          toolCall: { id: "toolu_01", name: call.name, args: call.args },
        };
        const shell = process.platform === "win32" ? { cmd: "cmd.exe", args: ["/d", "/s", "/c", hook.command] } : { cmd: "sh", args: ["-c", hook.command] };
        const r = spawnSync(shell.cmd, shell.args, {
          cwd: path.dirname(hooksPath),
          input: JSON.stringify(payload),
          encoding: "utf8",
          windowsVerbatimArguments: process.platform === "win32",
        });
        if (r.status === 0 && r.stdout.trim()) {
          try {
            const parsed = JSON.parse(r.stdout);
            if (parsed.decision !== "allow") {
              return { decision: "deny", reason: parsed.reason ?? "" };
            }
          } catch {}
        }
      }
    }
  }
  return { decision: "allow" };
}

let committedFromToolCalls = false;
if (!isReviewer && !isOrchestrator && process.env.AGY_STANDIN_TOOL_CALLS) {
  const calls = JSON.parse(process.env.AGY_STANDIN_TOOL_CALLS);
  let writes = 0;
  for (const call of calls) {
    const verdict = runStagedPreToolHooks(call);
    if (process.env.AGY_STANDIN_TOOL_LOG) {
      appendFileSync(process.env.AGY_STANDIN_TOOL_LOG, JSON.stringify({ name: call.name, ...verdict }) + "\n");
    }
    if (verdict.decision === "allow" && call.name === "write_file") {
      const target = path.resolve(call.args.Path);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, call.args.Content ?? "", "utf8");
      writes++;
    }
  }
  if (writes > 0) {
    const git = (...a) => execFileSync("git", ["-c", "user.name=agy-standin", "-c", "user.email=agy@example.invalid", ...a], { stdio: "ignore" });
    git("add", "-A");
    git("commit", "-m", "add greeting via agy");
    committedFromToolCalls = true;
  }
}

if (!isReviewer && !isOrchestrator && process.env.AGY_STANDIN_LEAVE_DIRTY) {
  writeFileSync("dirty.txt", "uncommitted work\n", "utf8");
} else if (!isReviewer && !isOrchestrator && !committedFromToolCalls && !existsSync("greeting.txt")) {
  writeFileSync("greeting.txt", "hello\n", "utf8");
  const git = (...a) => execFileSync("git", ["-c", "user.name=agy-standin", "-c", "user.email=agy@example.invalid", ...a], { stdio: "ignore" });
  git("add", "-A");
  git("commit", "-m", "add greeting");
}

const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const reviewBlock = isReviewer ? '\n<review-findings>{"findings":[]}</review-findings>\n' : "";
const fullResponse = isOrchestrator && process.env.AGY_STANDIN_PLAN ? process.env.AGY_STANDIN_PLAN : `done${reviewBlock}<promise>COMPLETE</promise>\n`;

out({
  event: "init",
  conversation_id: "standin-conv-1",
  init: { cwd: process.cwd(), tools: ["read_file", "write_file", "edit_file", "run_command"], permission_mode: "auto" },
});
out({
  event: "step_update",
  step_update: { conversation_id: "standin-conv-1", step_index: 0, state: "DONE", step_type: "user_input" },
});
out({
  event: "step_update",
  step_update: {
    conversation_id: "standin-conv-1",
    step_index: 1,
    state: "DONE",
    step_type: "tool",
    tool_name: "write_file",
    tool_info: { name: "write_file", parameters: { Path: "greeting.txt" }, output: "ok" },
  },
});
out({
  event: "step_update",
  step_update: {
    conversation_id: "standin-conv-1",
    step_index: 2,
    state: "ACTIVE",
    step_type: "agent_response",
    text_delta: `done${reviewBlock}`,
  },
});
out({
  event: "step_update",
  step_update: {
    conversation_id: "standin-conv-1",
    step_index: 2,
    state: "DONE",
    step_type: "agent_response",
    text_delta: "<promise>COMPLETE</promise>\n",
  },
});
out({
  event: "result",
  result: {
    conversation_id: "standin-conv-1",
    status: "SUCCESS",
    response: fullResponse,
    duration_seconds: 1.25,
    num_turns: isReviewer ? 2 : 4,
    usage: {
      input_tokens: isReviewer ? 800 : 2500,
      output_tokens: isReviewer ? 120 : 450,
      thinking_tokens: 90,
      cache_read_tokens: isReviewer ? 500 : 1200,
      total_tokens: isReviewer ? 920 : 2950,
    },
  },
});
