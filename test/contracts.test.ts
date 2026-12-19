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
  type AutomationTriggerProvider,
  type BenchmarkCurator,
  type BlueprintEngine,
  type BlueprintGraph,
  type BlueprintGraphEdge,
  type BlueprintGraphNode,
  type BlueprintGraphScope,
  type BranchHealthInfo,
  type ChildSpawnDirective,
  type CompiledAwsProvider,
  type CompiledCloudProviders,
  type CompiledFactory,
  type CompiledGcpProvider,
  type CompiledHarnessConfig,
  type CompiledIntegration,
  type CompiledLeafStage,
  type CompiledOutputField,
  type CompiledScopeStage,
  type CreateIssueParams,
  type CuratedBenchmarkCandidate,
  type CuratedBenchmarkResult,
  type FactoryMetricsSummary,
  type ForgeAdapter,
  type ForgeType,
  type GateNotificationPayload,
  type HarnessDriver,
  type HarnessRegistry,
  type HarnessTurnResult,
  type IssueCommentParams,
  type IssueRecord,
  type IssueSearchParams,
  type IssueTrackerAdapter,
  type IssueTrackerProvider,
  type IssueTrackerRegistry,
  type MergeGateDecision,
  type MergeGateEvaluateParams,
  type MergeGateEvaluationResult,
  type MergeGateEvaluator,
  type MergeGatePolicy,
  type MetricsTimeseriesPoint,
  type NotificationChannel,
  type NotificationDeliveryResult,
  type NotificationDispatcher,
  type RunArtifactKind,
  type RunStore,
  type RunnerLease,
  type RunnerManager,
  type SpawnStreamHandle,
  type SpawnStreamRequest,
  type StageRoleOverride,
  type WebhookSignatureScheme,
  type WorkItemRecord,
  type WorkerMetricBreakdown,
  type WorkerRunRecord,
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

  it("exports all Wave A contract types from src/contracts/index.ts and src/index.ts", () => {
    const repoRoot = resolve(resolveSchemasDir(), "..", "..");
    const contractsIndex = join(repoRoot, "src", "contracts", "index.ts");
    const rootIndex = join(repoRoot, "src", "index.ts");
    const program = ts.createProgram([contractsIndex, rootIndex], {
      target: ts.ScriptTarget.ES2023,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      strict: true,
      noUncheckedIndexedAccess: true,
      skipLibCheck: true,
    });
    const checker = program.getTypeChecker();

    const expectedContractExports = [
      "CompiledCloudProviders",
      "CompiledGcpProvider",
      "CompiledAwsProvider",
      "CompiledIntegration",
      "CompiledOutputField",
      "StageRoleOverride",
      "MergeGatePolicy",
      "CompiledFactory",
      "CompiledLeafStage",
      "CompiledScopeStage",
      "CompiledHarnessConfig",
      "AutomationTriggerProvider",
      "WebhookSignatureScheme",
      "HarnessDriver",
      "HarnessRegistry",
      "SpawnStreamRequest",
      "SpawnStreamHandle",
      "RunnerLease",
      "RunnerManager",
      "ChildSpawnDirective",
      "HarnessTurnResult",
      "WorkItemRecord",
      "WorkerRunRecord",
      "RunArtifactKind",
      "WorkerMetricBreakdown",
      "MetricsTimeseriesPoint",
      "FactoryMetricsSummary",
      "RunStore",
      "BlueprintEngine",
      "ForgeType",
      "BranchHealthInfo",
      "ForgeAdapter",
      "MergeGateDecision",
      "MergeGateEvaluationResult",
      "MergeGateEvaluateParams",
      "MergeGateEvaluator",
      "IssueTrackerProvider",
      "IssueRecord",
      "IssueSearchParams",
      "CreateIssueParams",
      "IssueCommentParams",
      "IssueTrackerAdapter",
      "IssueTrackerRegistry",
      "NotificationChannel",
      "GateNotificationPayload",
      "NotificationDeliveryResult",
      "NotificationDispatcher",
      "BlueprintGraphNode",
      "BlueprintGraphEdge",
      "BlueprintGraphScope",
      "BlueprintGraph",
      "BenchmarkVariantMetrics",
      "CuratedBenchmarkCandidate",
      "CuratedBenchmarkResult",
      "BenchmarkCurator",
    ];

    for (const entryPath of [contractsIndex, rootIndex]) {
      const sourceFile = program.getSourceFile(entryPath);
      expect(sourceFile).toBeDefined();
      const moduleSymbol = checker.getSymbolAtLocation(sourceFile!);
      expect(moduleSymbol).toBeDefined();
      const exportNames = new Set(
        checker.getExportsOfModule(moduleSymbol!).map((sym) => sym.getName()),
      );
      for (const expectedName of expectedContractExports) {
        expect(exportNames.has(expectedName)).toBe(true);
      }
    }

    const sampleProviders: readonly AutomationTriggerProvider[] = [
      "microsoft-teams",
      "asana",
    ];
    const sampleSchemes: readonly WebhookSignatureScheme[] = [
      "gitlab",
      "slack",
      "linear",
      "jira",
      "asana",
    ];
    const sampleDrivers: readonly HarnessDriver[] = [
      "agy",
      "claude-code",
      "codex",
      "custom",
    ];
    const sampleForges: readonly ForgeType[] = ["github", "azure-devops", "gitlab"];
    const sampleArtifactKinds: readonly RunArtifactKind[] = ["TRANSCRIPT", "DIFF"];
    const sampleIssues: readonly IssueTrackerProvider[] = [
      "github",
      "gitlab",
      "azure-devops",
      "linear",
      "jira",
    ];
    const sampleChannels: readonly NotificationChannel[] = [
      "slack",
      "microsoft-teams",
      "forge-comment",
    ];
    const sampleDecisions: readonly MergeGateDecision[] = [
      "auto_merge",
      "require_human_review",
      "block_checks_failing",
      "block_base_unhealthy",
      "block_conflict",
    ];

    const samplePolicy: MergeGatePolicy = {
      enabled: true,
      sensitiveGlobs: ["src/contracts/**"],
      maxChangedLines: 500,
      requirePassingChecks: true,
      requireBaseBranchHealthy: true,
      autoRebase: true,
      verifyCommand: "npm test",
      mergeMethod: "squash",
    };
    const sampleGraph: BlueprintGraph = {
      factoryName: "turbo",
      foremanWorker: "foreman",
      rootScopeId: "root",
      scopes: [
        {
          id: "root",
          name: "root",
          worker: "foreman",
          nodeIds: ["n1"],
          edgeIds: ["e1"],
          childScopeIds: [],
        },
      ],
      nodes: [
        {
          id: "n1",
          kind: "leaf",
          scopeId: "root",
          name: "implement",
          worker: "task-worker",
          gates: [],
          outputFields: [
            {
              name: "status",
              description: "Implementation status",
              allowedValues: ["ready", "blocked"],
              required: true,
            },
          ],
          roleOverride: {
            model: "claude-opus-4-6",
            reasoningLevel: "high",
          },
        },
      ],
      edges: [
        {
          id: "e1",
          scopeId: "root",
          from: "start",
          to: "n1",
          unconditional: true,
        },
      ],
    };

    expect(sampleProviders).toHaveLength(2);
    expect(sampleSchemes).toHaveLength(5);
    expect(sampleDrivers).toHaveLength(4);
    expect(sampleForges).toHaveLength(3);
    expect(sampleArtifactKinds).toHaveLength(2);
    expect(sampleIssues).toHaveLength(5);
    expect(sampleChannels).toHaveLength(3);
    expect(sampleDecisions).toHaveLength(5);
    expect(samplePolicy.mergeMethod).toBe("squash");
    expect(sampleGraph.nodes).toHaveLength(1);
  });

  it("enforces zero // inline and narrative /* */ comments across all .ts files under src/ and test/", () => {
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
        } else if (token === ts.SyntaxKind.MultiLineCommentTrivia) {
          const text = scanner.getTokenText();
          if (!text.startsWith("/**") && !/@ts-|eslint-/.test(text)) {
            violations.push(`${filePath}: ${text}`);
          }
        }
        token = scanner.scan();
      }
    }
    expect(violations).toEqual([]);
  });
});
