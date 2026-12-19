import { readFileSync } from "node:fs";

function respond(permission, reason) {
  const payload = reason ? { permission, reason } : { permission };
  process.stdout.write(`${JSON.stringify(payload)}\n`);
  process.exit(0);
}

function collectStrings(value, out) {
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectStrings(item, out);
    }
    return;
  }
  if (typeof value === "object" && value !== null) {
    for (const v of Object.values(value)) {
      collectStrings(v, out);
    }
  }
}

function isSensitiveEnvPath(target) {
  const normalized = target.replaceAll("\\", "/");
  const segments = normalized.split("/");
  const base = segments[segments.length - 1] ?? "";
  if (base === ".env") {
    return true;
  }
  if (base.startsWith(".env.")) {
    return base !== ".env.example" && base !== ".env.sample" && base !== ".env.template";
  }
  return false;
}

function checkCommand(command) {
  if (/\bgit\s+push\b[^\r\n]*\s(-f|--force(?:=\S+)?)(?:\s|$)/i.test(command)) {
    return "Blocked destructive command: force-pushing git history is forbidden.";
  }
  if (/\bgit\s+reset\s+--hard\b/i.test(command)) {
    return "Blocked destructive command: git reset --hard is forbidden.";
  }
  if (/\brm\s+-rf\s+\/(?:\s|$)/i.test(command)) {
    return "Blocked destructive command: root filesystem deletion is forbidden.";
  }
  const envTokenMatch = /(?:^|[\s"'=/\\])(\.env(?:\.[a-z0-9._-]+)?)(?:$|[\s"'])/gi;
  let match;
  while ((match = envTokenMatch.exec(command)) !== null) {
    const token = match[1];
    if (token && isSensitiveEnvPath(token)) {
      return `Blocked secret access: reading "${token}" is forbidden.`;
    }
  }
  return undefined;
}

let rawInput = "";
try {
  rawInput = readFileSync(0, "utf8").trim();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  respond("deny", `Failed to read hook payload from stdin: ${message}`);
}

if (rawInput.length === 0) {
  respond("deny", "Empty hook payload on stdin; failing closed.");
}

let payload;
try {
  payload = JSON.parse(rawInput);
} catch {
  respond("deny", "Malformed JSON hook payload on stdin; failing closed.");
}

if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
  respond("deny", "Hook payload must be a JSON object.");
}

const toolInput =
  typeof payload.tool_input === "object" && payload.tool_input !== null
    ? payload.tool_input
    : typeof payload.toolInput === "object" && payload.toolInput !== null
      ? payload.toolInput
      : {};

const commandCandidates = [];
if (typeof payload.command === "string") {
  commandCandidates.push(payload.command);
}
if (typeof toolInput.command === "string") {
  commandCandidates.push(toolInput.command);
}

for (const cmd of commandCandidates) {
  const violation = checkCommand(cmd);
  if (violation) {
    respond("deny", violation);
  }
}

const pathCandidates = [];
for (const key of ["file_path", "filePath", "path"]) {
  if (typeof payload[key] === "string") {
    pathCandidates.push(payload[key]);
  }
  if (typeof toolInput[key] === "string") {
    pathCandidates.push(toolInput[key]);
  }
}
collectStrings(toolInput, pathCandidates);

for (const candidate of pathCandidates) {
  if (isSensitiveEnvPath(candidate)) {
    respond("deny", `Blocked secret access: reading "${candidate}" is forbidden.`);
  }
}

respond("allow");
