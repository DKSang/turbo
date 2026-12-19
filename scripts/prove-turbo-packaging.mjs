import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Ajv2020Module from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { parse as parseYaml } from "yaml";

const Ajv2020 = Ajv2020Module.default ?? Ajv2020Module;
const addFormats = addFormatsModule.default ?? addFormatsModule;

const REPO_ROOT = process.cwd();
const NPM_CMD = process.platform === "win32" ? "npm.cmd" : "npm";
const BIN_PATH = resolve(REPO_ROOT, "dist", "cli", "bin.js");

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function runCommand(command, args, cwd = REPO_ROOT) {
  const isWinCmd = process.platform === "win32" && command.endsWith(".cmd");
  const effectiveCmd = isWinCmd ? "cmd.exe" : command;
  const effectiveArgs = isWinCmd ? ["/d", "/s", "/c", command, ...args] : args;
  const res = spawnSync(effectiveCmd, effectiveArgs, {
    cwd,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error(
      `Command failed (${command} ${args.join(" ")}): exit=${res.status}\n${res.stderr || res.stdout}`,
    );
  }
  return res.stdout ?? "";
}

function collectFiles(dir) {
  const out = [];
  if (!existsSync(dir)) {
    return out;
  }
  for (const entry of readdirSync(dir)) {
    const abs = join(dir, entry);
    const st = statSync(abs);
    if (st.isDirectory()) {
      out.push(...collectFiles(abs));
    } else {
      out.push(abs);
    }
  }
  return out;
}

async function verifyMcpRoundTrip() {
  const workDir = mkdtempSync(join(tmpdir(), "turbo-prove-mcp-"));
  try {
    const child = spawn(
      process.execPath,
      [BIN_PATH, "mcp", "--factory", REPO_ROOT, "--state-dir", join(workDir, "state")],
      { cwd: REPO_ROOT, stdio: ["pipe", "pipe", "pipe"] },
    );

    let stdoutData = "";
    let stderrData = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdoutData += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderrData += chunk;
    });

    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {} },
      })}\n`,
    );
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
      })}\n`,
    );
    child.stdin.end();

    const exitCode = await new Promise((resolveExit, rejectExit) => {
      child.on("error", rejectExit);
      child.on("close", (code) => resolveExit(code ?? 1));
    });

    assert(
      exitCode === 0,
      `MCP subprocess exited with ${exitCode}: ${stderrData}`,
    );

    const messages = stdoutData
      .trim()
      .split(/\r?\n/)
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line));

    assert(messages.length === 2, `Expected 2 MCP responses, got ${messages.length}`);
    assert(
      messages[0]?.result?.serverInfo?.name !== undefined,
      "Missing MCP initialize serverInfo",
    );
    const tools = messages[1]?.result?.tools ?? [];
    assert(
      Array.isArray(tools) && tools.some((t) => t.name === "factory_list_runs"),
      "Missing factory_list_runs tool in MCP tools/list",
    );
    return tools.map((t) => t.name);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

async function main() {
  assert(existsSync(BIN_PATH), `Missing built CLI binary at ${BIN_PATH}; run npm run build first.`);

  const pkg = JSON.parse(readFileSync(resolve(REPO_ROOT, "package.json"), "utf8"));
  assert(pkg.license === "Apache-2.0", `Expected package.json license Apache-2.0, got ${pkg.license}`);
  assert(pkg.bin?.turbo === "./dist/cli/bin.js", "Missing package.json bin.turbo");
  assert(pkg.bin?.factory === "./dist/cli/bin.js", "Missing package.json bin.factory");

  const packRaw = runCommand(NPM_CMD, ["pack", "--dry-run", "--json"]);
  const packParsed = JSON.parse(packRaw);
  const packEntry = Array.isArray(packParsed) ? packParsed[0] : packParsed;
  const packedPaths = (packEntry?.files ?? []).map((f) => f.path);

  assert(packedPaths.length > 0, "npm pack --dry-run returned zero files");
  assert(!packedPaths.some((p) => p.startsWith("src/")), "Tarball must not include src/");
  assert(!packedPaths.some((p) => p.startsWith("test/")), "Tarball must not include test/");
  assert(!packedPaths.some((p) => p.endsWith(".map")), "Tarball must not include *.map");
  assert(!packedPaths.some((p) => p.startsWith(".factory-state/")), "Tarball must not include .factory-state/");

  for (const requiredPrefix of [
    "dist/index.js",
    "dist/cli/bin.js",
    "schemas/v0.2.0/factory.schema.json",
    "components/core/warp-factory-component-exports.yaml",
    "templates/engineering/factory.yaml",
    "templates/growth/factory.yaml",
    "templates/markdown-app/factory.yaml",
    "LICENSE",
    "README.md",
    "GLOSSARY.md",
  ]) {
    assert(
      packedPaths.includes(requiredPrefix),
      `Tarball missing required file "${requiredPrefix}"`,
    );
  }

  const rootValidateOut = JSON.parse(
    runCommand(process.execPath, [BIN_PATH, "validate", ".", "--json"]),
  );
  assert(rootValidateOut.valid === true, "Root factory validation failed");
  assert(
    Array.isArray(rootValidateOut.diagnostics) && rootValidateOut.diagnostics.length === 0,
    "Root factory validation produced diagnostics",
  );

  const vizOut = runCommand(process.execPath, [
    BIN_PATH,
    "visualize",
    "--factory",
    ".",
    "--format",
    "mermaid",
  ]);
  assert(vizOut.includes("flowchart TD"), "visualize --format mermaid did not emit flowchart TD");

  const tempInitRoot = mkdtempSync(join(tmpdir(), "turbo-prove-templates-"));
  try {
    for (const template of ["engineering", "growth", "markdown-app"]) {
      const target = join(tempInitRoot, template);
      mkdirSync(target, { recursive: true });
      runCommand(process.execPath, [
        BIN_PATH,
        "init",
        target,
        "--template",
        template,
        "--name",
        `prove-${template}`,
        "--json",
      ]);
      const valJson = JSON.parse(
        runCommand(process.execPath, [BIN_PATH, "validate", target, "--json"]),
      );
      assert(valJson.valid === true, `Template "${template}" failed validation`);
      assert(
        valJson.diagnostics.length === 0,
        `Template "${template}" had diagnostics`,
      );
    }
  } finally {
    rmSync(tempInitRoot, { recursive: true, force: true });
  }

  const mcpTools = await verifyMcpRoundTrip();

  for (const requiredFile of [
    "Dockerfile",
    ".dockerignore",
    "docker-compose.yml",
    "LICENSE",
    "docs/building-blueprints.md",
    "docs/evals-and-benchmarks.md",
    "benchmarks/web-dashboard-ab/suite.yaml",
    "benchmarks/web-dashboard-ab/tasks/build-web-dashboard.yaml",
  ]) {
    assert(
      existsSync(resolve(REPO_ROOT, requiredFile)),
      `Missing required packaging file "${requiredFile}"`,
    );
  }

  const dockerfile = readFileSync(resolve(REPO_ROOT, "Dockerfile"), "utf8");
  assert(dockerfile.includes("node:22-bookworm-slim"), "Dockerfile must use node:22-bookworm-slim");
  assert(dockerfile.includes("USER turbo"), "Dockerfile must run as non-root user turbo");
  assert(dockerfile.includes("EXPOSE 8080"), "Dockerfile must expose 8080");
  assert(dockerfile.includes("HEALTHCHECK"), "Dockerfile must define HEALTHCHECK");

  const schemasDir = resolve(REPO_ROOT, "schemas", "v0.2.0");
  const ajv = new Ajv2020({ strict: false, validateSchema: true, allErrors: true });
  addFormats(ajv);
  for (const fileName of readdirSync(schemasDir)) {
    const schema = JSON.parse(readFileSync(join(schemasDir, fileName), "utf8"));
    ajv.addSchema(schema, schema.$id || fileName);
  }
  const validateSuite = ajv.getSchema("https://openfactory.dev/schemas/v0.2.0/benchmark-suite.schema.json")
    ?? ajv.compile(JSON.parse(readFileSync(join(schemasDir, "benchmark-suite.schema.json"), "utf8")));
  const validateTask = ajv.getSchema("https://openfactory.dev/schemas/v0.2.0/benchmark-task.schema.json")
    ?? ajv.compile(JSON.parse(readFileSync(join(schemasDir, "benchmark-task.schema.json"), "utf8")));

  const abSuite = parseYaml(
    readFileSync(resolve(REPO_ROOT, "benchmarks", "web-dashboard-ab", "suite.yaml"), "utf8"),
  );
  const abTask = parseYaml(
    readFileSync(
      resolve(REPO_ROOT, "benchmarks", "web-dashboard-ab", "tasks", "build-web-dashboard.yaml"),
      "utf8",
    ),
  );
  assert(validateSuite(abSuite), "web-dashboard-ab/suite.yaml failed schema validation");
  assert(validateTask(abTask), "web-dashboard-ab/tasks/build-web-dashboard.yaml failed schema validation");

  assert(!existsSync(resolve(REPO_ROOT, "src", "api", "ui.ts")), "Scope leak: src/api/ui.ts must not exist");
  assert(!existsSync(resolve(REPO_ROOT, "src", "forges", "gitlab.ts")), "Scope leak: src/forges/gitlab.ts must not exist");

  const forbiddenTerms = ["slack", "gitlab"];
  for (const scanDir of [
    resolve(REPO_ROOT, "src", "integrations"),
    resolve(REPO_ROOT, "src", "forges"),
    resolve(REPO_ROOT, "templates"),
  ]) {
    for (const file of collectFiles(scanDir)) {
      const content = readFileSync(file, "utf8").toLowerCase();
      for (const term of forbiddenTerms) {
        assert(
          !content.includes(term),
          `Scope leak: found "${term}" in ${file}`,
        );
      }
    }
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        packedFileCount: packedPaths.length,
        templatesValidated: ["engineering", "growth", "markdown-app"],
        mcpToolsCount: mcpTools.length,
        abBenchmarkSuite: abSuite.name,
      },
      null,
      2,
    ),
  );
}

await main();
