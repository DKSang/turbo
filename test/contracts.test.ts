import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import Ajv2020Module from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  SCHEMA_FILES,
  SCHEMA_IDS,
  SCHEMA_REGISTRY,
  SCHEMA_VERSION,
  resolveSchemasDir,
} from "../src/contracts/index.js";

const Ajv2020 =
  (Ajv2020Module as unknown as { default?: typeof Ajv2020Module }).default ??
  Ajv2020Module;

const addFormats =
  (addFormatsModule as unknown as { default?: typeof addFormatsModule }).default ??
  addFormatsModule;

function loadSchemaRegistryAjv() {
  const schemasDir = resolveSchemasDir();
  const ajv = new Ajv2020({
    strict: false,
    validateSchema: true,
    allErrors: true,
  });
  addFormats(ajv);

  for (const descriptor of SCHEMA_REGISTRY) {
    const raw = readFileSync(join(schemasDir, descriptor.fileName), "utf8");
    const schema = JSON.parse(raw) as Record<string, unknown>;
    ajv.addSchema(schema, descriptor.id);
  }
  return ajv;
}

function collectTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      results.push(...collectTsFiles(full));
    } else if (full.endsWith(".ts")) {
      results.push(full);
    }
  }
  return results;
}

describe("Open Factory Spec v0.2.0 schemas and contracts", () => {
  it("resolves schemas/v0.2.0 with all 12 schema files and compiles them in Ajv2020", () => {
    expect(SCHEMA_VERSION).toBe("0.2.0");
    expect(SCHEMA_FILES).toHaveLength(12);
    expect(SCHEMA_REGISTRY).toHaveLength(12);
    expect(Object.keys(SCHEMA_IDS)).toHaveLength(12);

    const schemasDir = resolveSchemasDir();
    const repoRoot = resolve(schemasDir, "..", "..");
    const distSchemasDir = resolveSchemasDir(
      pathToFileURL(join(repoRoot, "dist", "contracts", "schemas.js")).href,
    );
    expect(distSchemasDir).toBe(schemasDir);
    const filesOnDisk = readdirSync(schemasDir).sort();
    const expectedFiles = [...SCHEMA_FILES].sort();
    expect(filesOnDisk).toEqual(expectedFiles);

    for (const fileName of SCHEMA_FILES) {
      const parsed = JSON.parse(
        readFileSync(join(schemasDir, fileName), "utf8"),
      ) as { title?: string; $schema?: string };
      expect(parsed.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
      expect(parsed.title).toContain(SCHEMA_VERSION);
    }

    const ajv = loadSchemaRegistryAjv();
    for (const descriptor of SCHEMA_REGISTRY) {
      const validate = ajv.getSchema(descriptor.id);
      expect(validate).toBeDefined();
    }
  });

  it("validates valid and invalid v0.2.0 factory.yaml payloads", () => {
    const ajv = loadSchemaRegistryAjv();
    const validate = ajv.getSchema(SCHEMA_IDS.factory);
    expect(validate).toBeDefined();

    const validFactory = parseYaml(`
schemaVersion: "0.2.0"
name: "turbo-self-host"
codeForges:
  - github
  - azure-devops
repositories:
  - owner: "acme"
    name: "turbo"
    codeForge: "github"
  - owner: "org/project"
    name: "platform"
    codeForge: "azure-devops"
    deferred: true
hooks:
  - format: "cursor"
    path: ".cursor/hooks"
    repository:
      owner: "acme"
      name: "turbo"
      codeForge: "github"
    strict: true
    onAsk: "deny"
    allowDeferred: false
workerDefaults:
  harness:
    type: "claude-code"
    model: "claude-sonnet-4-5"
    auth:
      source: "environment"
  runner: "local-dev"
blueprint:
  worker: "foreman"
  start:
    to: "implement"
  stages:
    implement:
      worker: "task-worker"
      prompt:
        file: "stages/implement.md"
      gates:
        handoff:
          prompt: "Approve PR handoff?"
          outputs: "approved or changes_requested"
      to: "end"
`);
    expect(validate!(validFactory)).toBe(true);

    const invalidFactory = parseYaml(`
schemaVersion: "0.1"
name: "bad-factory"
repositories: []
`);
    expect(validate!(invalidFactory)).toBe(false);
  });

  it("validates valid and invalid v0.2.0 worker.md frontmatter payloads", () => {
    const ajv = loadSchemaRegistryAjv();
    const validate = ajv.getSchema(SCHEMA_IDS.worker);
    expect(validate).toBeDefined();

    const validWorker = parseYaml(`
description: "Primary task worker"
workerRole: "implement"
harness:
  type: "agy"
  model: "gemini-2.5-pro"
  reasoningLevel: "high"
runner: "docker-linux"
secrets:
  - "GITHUB_TOKEN"
hooks:
  - format: "cursor"
    path: "/opt/factory/hooks"
    strict: true
    onAsk: "fail_run"
networkPolicy: {}
`);
    expect(validate!(validWorker)).toBe(true);

    const invalidWorker = parseYaml(`
model: "claude-sonnet-4-5"
harness:
  type: "claude-code"
  model: "claude-sonnet-4-5"
`);
    expect(validate!(invalidWorker)).toBe(false);
  });

  it("validates valid and invalid v0.2.0 runner.yaml payloads", () => {
    const ajv = loadSchemaRegistryAjv();
    const validate = ajv.getSchema(SCHEMA_IDS.runner);
    expect(validate).toBeDefined();

    const validLinuxRunner = parseYaml(`
description: "Containerized Linux runner"
setupCommands:
  - "npm ci"
instanceShape:
  vcpus: 4
  memoryGb: 16
capabilities:
  computerUse: false
platform:
  os: "linux"
  arch: "x86_64"
  linux:
    dockerImage: "node:22-bookworm"
`);
    expect(validate!(validLinuxRunner)).toBe(true);

    const invalidLinuxRunner = parseYaml(`
platform:
  os: "linux"
  mac:
    version: "15.0"
`);
    expect(validate!(invalidLinuxRunner)).toBe(false);
  });

  it("validates valid and invalid v0.2.0 webhook.yaml payloads", () => {
    const ajv = loadSchemaRegistryAjv();
    const validate = ajv.getSchema(SCHEMA_IDS.webhook);
    expect(validate).toBeDefined();

    const validWebhook = parseYaml(`
authMode: "signature"
signatureScheme: "github"
secretName: "GITHUB_WEBHOOK_SECRET"
deliveryIdHeader: "X-GitHub-Delivery"
enabled: true
`);
    expect(validate!(validWebhook)).toBe(true);

    const invalidWebhook = parseYaml(`
authMode: "signature"
secretName: "MISSING_SCHEME"
`);
    expect(validate!(invalidWebhook)).toBe(false);
  });

  it("validates valid and invalid v0.2.0 benchmark-task.yaml payloads", () => {
    const ajv = loadSchemaRegistryAjv();
    const validate = ajv.getSchema(SCHEMA_IDS["benchmark-task"]);
    expect(validate).toBeDefined();

    const validTask = parseYaml(`
title: "Fix fail-closed hook timeout"
prompt: "Ensure hook timeouts deny actions under strict mode."
successCriteria: "All hook timeout tests pass."
tags:
  - "hooks"
  - "security"
startingRepoRefs:
  - "github.com:acme/turbo@aeafa83000000000000000000000000000000000"
  - codeForge: "azure-devops"
    owner: "org/proj"
    repo: "platform"
    ref: "0123456789abcdef0123456789abcdef01234567"
`);
    expect(validate!(validTask)).toBe(true);

    const invalidTask = parseYaml(`
title: "Short SHA"
prompt: "Run benchmark"
successCriteria: "Passes"
startingRepoRefs:
  - "github.com:acme/turbo@aeafa83"
`);
    expect(validate!(invalidTask)).toBe(false);
  });

  it("enforces zero // inline comments across all .ts files under src/ and test/", () => {
    const repoRoot = resolve(resolveSchemasDir(), "..", "..");
    const tsFiles = [
      ...collectTsFiles(join(repoRoot, "src")),
      ...collectTsFiles(join(repoRoot, "test")),
    ];
    expect(tsFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const filePath of tsFiles) {
      const content = readFileSync(filePath, "utf8");
      const scanner = ts.createScanner(
        ts.ScriptTarget.ES2023,
        false,
        ts.LanguageVariant.Standard,
        content,
      );
      let token = scanner.scan();
      while (token !== ts.SyntaxKind.EndOfFileToken) {
        if (token === ts.SyntaxKind.SingleLineCommentTrivia) {
          violations.push(`${filePath}: ${scanner.getTokenText()}`);
        }
        token = scanner.scan();
      }
    }
    expect(violations).toEqual([]);
  });
});
