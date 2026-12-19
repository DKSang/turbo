import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FactoryCompileError,
  type CompiledLeafStage,
  type CompiledScopeStage,
} from "../../src/contracts/index.js";
import {
  FactoryCompiler,
  createCompilerService,
  expandPromptTemplate,
  satisfiesSemver,
} from "../../src/compiler/index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeTree(root: string, files: Readonly<Record<string, string>>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
}

function runGit(args: readonly string[], cwd?: string): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
  }).trim();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Open Factory Spec v0.2.0 FactoryCompiler", () => {
  it("compiles a complete multi-stage factory.yaml with nested scopes, file prompts, runners, webhooks, scorers, and benchmarks", async () => {
    const root = makeTempDir("of-valid-");
    writeTree(root, {
      "factory.yaml": `
schemaVersion: "0.2.0"
name: "acme-factory"
description: "Full multi-stage factory"
codeForges:
  - github
  - azure-devops
repositories:
  - owner: "acme"
    name: "app"
    codeForge: "github"
  - owner: "org/proj"
    name: "platform"
    codeForge: "azure-devops"
    deferred: true
secrets:
  - "NPM_TOKEN"
x-turbo:
  maxRetries: 2
workerDefaults:
  harness:
    type: "claude-code"
    model: "claude-sonnet-4-5"
    reasoningLevel: "high"
    auth:
      source: "secret"
      secretName: "ANTHROPIC_API_KEY"
  runner: "linux-std"
  secrets:
    - "NPM_TOKEN"
scorerDefaults:
  model: "claude-haiku-4-5"
  runner: "linux-std"
blueprint:
  worker: "foreman"
  start:
    to: "work"
  stages:
    work:
      worker: "builder"
      start:
        to: "implement"
      stages:
        implement:
          worker: "builder"
          prompt:
            file: "stages/implement.md"
          gates:
            review_gate:
              when: "Changes touch public API"
              prompt: "Approve API changes?"
              outputs: "approved or revise"
          to:
            - stage: "implement"
              when: "revise requested"
            - stage: "end"
              when: "approved"
      to: "end"
`,
      "stages/implement.md": "---\ntitle: implement\n---\r\nImplement the feature.\r\nVerify tests pass.\r\n",
      "runners/linux-std.yaml": `
description: "Standard Linux runner"
setupCommands:
  - "npm ci"
platform:
  os: "linux"
  arch: "x86_64"
  linux:
    dockerImage: "node:22-bookworm"
`,
      "workers/foreman/worker.md": `---
workerRole: "foreman"
---
Coordinate work items.
`,
      "workers/builder/worker.md": `---
workerRole: "implement"
requiredRepos:
  - owner: "acme"
    name: "app"
---
Build and test changes.
`,
      "automations/pr-opened/automation.md": `---
worker: "builder"
triggers:
  - provider: "github"
    event: "pull_request_opened"
    filter:
      base: "main"
---
Handle opened PR.
`,
      "webhooks/sentry.yaml": `
authMode: "signature"
signatureScheme: "sentry"
secretName: "SENTRY_SECRET"
deliveryIdHeader: "Sentry-Hook-Resource"
`,
      "scorers/quality/scorer.md": `---
name: "Code Quality"
stages:
  - "implement"
labels:
  - value: "pass"
    score: 1
  - value: "fail"
    score: 0
passingScore: 0.8
samplingRate: 50
---
Evaluate code quality against repository standards.
`,
      "benchmarks/core-suite/suite.yaml": `
name: "Core Suite"
stage: "implement"
correctnessScorer:
  runner: "linux-std"
  model: "claude-sonnet-4-5"
configurations:
  - name: "baseline"
    workers:
      - worker: "builder"
        model: "claude-sonnet-4-5"
tasks:
  - "fix-bug"
`,
      "benchmarks/core-suite/tasks/fix-bug.yaml": `
title: "Fix compiler edge case"
prompt: "Fix the edge case"
successCriteria: "All tests pass"
startingRepoRefs:
  - "github.com:acme/app@0123456789abcdef0123456789abcdef01234567"
`,
    });

    const compiler = createCompilerService();
    expect(compiler).toBeInstanceOf(FactoryCompiler);
    const valRes = await compiler.validate(root);
    expect(valRes.valid).toBe(true);
    expect(valRes.value).toBeDefined();

    const compiled = await compiler.compile(root);
    expect(compiled.name).toBe("acme-factory");
    expect(compiled.foremanWorker).toBe("foreman");
    expect(compiled.extensions?.["x-turbo"]).toEqual({ maxRetries: 2 });
    expect(compiled.runners["linux-std"]?.kind).toBe("docker");
    expect(compiled.webhooks["sentry"]?.authMode).toBe("signature");
    expect(compiled.scorers["quality"]?.model).toBe("claude-haiku-4-5");
    expect(compiled.scorers["quality"]?.samplingRate).toBe(0.5);
    expect(compiled.benchmarks["core-suite"]?.tasks[0]?.startingRepoRefs[0]).toEqual({
      codeForge: "github",
      owner: "acme",
      repo: "app",
      commitSha: "0123456789abcdef0123456789abcdef01234567",
    });

    const workStage = compiled.blueprint?.stages["work"] as CompiledScopeStage;
    expect(workStage.kind).toBe("scope");
    const implStage = workStage.scope.stages["implement"] as CompiledLeafStage;
    expect(implStage.kind).toBe("leaf");
    expect(implStage.prompt).toBe("Implement the feature.\nVerify tests pass.\n");
    expect(implStage.promptFile).toBe("stages/implement.md");
    expect(implStage.gates[0]?.name).toBe("review_gate");
  });

  it("composes warp/core blueprint via sharedSourceRoots with params, staffing, workers, and gateOverrides", async () => {
    const warpCore = makeTempDir("of-warp-core-");
    writeTree(warpCore, {
      "blueprints/core/blueprint.yaml": `
version: "1.2.0"
blueprint:
  worker: "warp/core/foreman@^1"
  start:
    to: "implement"
  stages:
    implement:
      worker: "warp/core/task-worker@^1"
      prompt:
        file: "stages/implement.md"
      gates:
        approval:
          when: "Always ask"
          prompt: "Approve?"
          outputs: "yes or no"
      to: "end"
`,
      "blueprints/core/stages/implement.md": `
<choice name="visual_verification" default="always">
<when value="always">
Capture UI screenshot proof.
</when>
<when value="never">
Run unit tests only.
</when>
</choice>
<slot name="additional_instructions">
<default>
Follow default instructions.
</default>
</slot>
`,
      "workers/core/foreman/worker.md": `---
workerRole: "foreman"
---
Foreman prompt.
`,
      "workers/core/task-worker/worker.md": `---
workerRole: "implement"
---
Task worker prompt.
<slot name="additional_instructions"/>
`,
    });

    const factoryRoot = makeTempDir("of-consumer-");
    writeTree(factoryRoot, {
      "factory.yaml": `
schemaVersion: "0.2.0"
name: "core-consumer"
codeForges:
  - github
repositories:
  - owner: "acme"
    name: "repo"
workerDefaults:
  model: "claude-sonnet-4-5"
blueprint:
  extends: "warp/core@^1"
  staffing:
    foreman: "local-foreman"
  workers:
    warp/core/task-worker: "local-task-worker"
  params:
    implement:
      visual_verification: "never"
      additional_instructions:
        text: ""
  gateOverrides:
    implement:
      approval: null
      security_signoff:
        when: ""
        prompt: "Security check?"
        outputs: "pass or fail"
`,
      "workers/local-foreman/worker.md": `---
workerRole: "foreman"
---
Local foreman.
`,
      "workers/local-task-worker/worker.md": `---
extends: "warp/core/task-worker@^1"
---
Prefer Vitest unit tests.
`,
    });

    const compiler = createCompilerService();
    const compiled = await compiler.compile(factoryRoot, {
      sharedSourceRoots: { "warp/core": warpCore },
    });

    expect(compiled.foremanWorker).toBe("local-foreman");
    const impl = compiled.blueprint?.stages["implement"] as CompiledLeafStage;
    expect(impl.worker).toBe("local-task-worker");
    expect(impl.prompt).toContain("Run unit tests only.");
    expect(impl.prompt).not.toContain("Follow default instructions.");
    expect(impl.gates).toHaveLength(1);
    expect(impl.gates[0]?.name).toBe("security_signoff");
    expect(impl.gates[0]?.when).toBeUndefined();

    const taskWorker = compiled.workers["local-task-worker"];
    expect(taskWorker?.prompt).toContain("Prefer Vitest unit tests.");
  });

  it("resolves warp/core from <factoryRoot>/components/core automatically and supports core-blueprint-minimal with zero local workers", async () => {
    const factoryRoot = makeTempDir("of-local-core-");
    writeTree(factoryRoot, {
      "components/core/blueprints/core/blueprint.yaml": `
version: "1.0.0"
blueprint:
  worker: "warp/core/foreman@^1"
  start:
    to: "work"
  stages:
    work:
      worker: "warp/core/task-worker@^1"
      prompt: "Execute work"
      to: "end"
`,
      "components/core/workers/core/foreman/worker.md": `---
workerRole: "foreman"
---
Hosted foreman.
`,
      "components/core/workers/core/task-worker/worker.md": `---
workerRole: "custom"
hooks:
  - format: "cursor"
    path: "/hosted/should/not/inherit"
---
Hosted task worker.
`,
      "factory.yaml": `
schemaVersion: "0.2.0"
name: "minimal-core"
codeForges:
  - github
repositories:
  - owner: "acme"
    name: "app"
workerDefaults:
  model: "gpt-5"
blueprint:
  extends: "warp/core@^1"
`,
    });

    const compiler = createCompilerService();
    const compiled = await compiler.compile(factoryRoot);
    expect(compiled.foremanWorker).toBe("warp/core/foreman");
    expect(compiled.workers["warp/core/task-worker"]).toBeDefined();
    expect(compiled.blueprint?.worker).toBe("warp/core/foreman");
  });

  it("allows embedded warp/core inside a nested stage without treating nested warp/core/foreman as duplicate root foreman", async () => {
    const warpCore = makeTempDir("of-embedded-core-");
    writeTree(warpCore, {
      "blueprints/core/blueprint.yaml": `
version: "1.0.0"
blueprint:
  worker: "warp/core/foreman@^1"
  start:
    to: "triage"
  stages:
    triage:
      worker: "warp/core/task-worker@^1"
      prompt: "Triage task"
      to: "end"
`,
      "workers/core/foreman/worker.md": `---
workerRole: "foreman"
---
Hosted foreman.
`,
      "workers/core/task-worker/worker.md": `---
workerRole: "custom"
---
Hosted task worker.
`,
    });

    const factoryRoot = makeTempDir("of-embedded-factory-");
    writeTree(factoryRoot, {
      "factory.yaml": `
schemaVersion: "0.2.0"
name: "embedded-factory"
codeForges:
  - github
repositories:
  - owner: "acme"
    name: "app"
workerDefaults:
  model: "claude-sonnet-4-5"
blueprint:
  worker: "foreman"
  start:
    to: "engineering"
  stages:
    engineering:
      extends: "warp/core@^1"
      to: "end"
`,
      "workers/foreman/worker.md": `---
workerRole: "foreman"
---
Root foreman.
`,
    });

    const compiler = createCompilerService();
    const compiled = await compiler.compile(factoryRoot, {
      sharedSourceRoots: { "warp/core": warpCore },
    });
    expect(compiled.foremanWorker).toBe("foreman");
    expect(compiled.workers["warp/core/foreman"]?.workerRole).toBe("custom");
    const eng = compiled.blueprint?.stages["engineering"] as CompiledScopeStage;
    expect(eng.scope.worker).toBe("warp/core/foreman");
  });

  it("resolves imports/<alias>.yaml bundles, include/exclude, settings/<name>.yaml, auto-materialization, and suppression when extended", async () => {
    const sharedDir = makeTempDir("of-shared-");
    writeTree(sharedDir, {
      "warp-factory-component-exports.yaml": `
schemaVersion: "0.2.0"
displayName: "Platform Kit"
bundles:
  base-kit:
    settings:
      - "org-defaults"
    runners:
      - "linux-base"
    workers:
      - "reviewer"
      - "auditor"
    skills:
      - "security-*"
`,
      "settings/org-defaults.yaml": `
secrets:
  - "ORG_SECRET"
workerDefaults:
  model: "claude-sonnet-4-5"
  runner: "platform/linux-base"
`,
      "runners/linux-base.yaml": `
platform:
  os: "linux"
  linux:
    dockerImage: "ubuntu:24.04"
`,
      "workers/reviewer/worker.md": `---
workerRole: "review"
---
Review code.
<slot name="additional_instructions"/>
`,
      "workers/auditor/worker.md": `---
workerRole: "verify"
---
Audit security.
`,
      "skills/security-baseline/SKILL.md": `---
name: "security-baseline"
---
Baseline security checks.
`,
      "skills/other-ignored/SKILL.md": `---
name: "other-ignored"
---
Should be excluded.
`,
    });

    const factoryRoot = makeTempDir("of-import-consumer-");
    writeTree(factoryRoot, {
      "imports/platform.yaml": `
source: "github.com:acme/platform-kit@v1.0.0"
bundles:
  - "base-kit"
workers:
  include:
    - "reviewer"
    - "auditor"
  exclude:
    - "auditor"
`,
      "factory.yaml": `
schemaVersion: "0.2.0"
name: "import-consumer"
extends: "platform/org-defaults"
codeForges:
  - github
repositories:
  - owner: "acme"
    name: "app"
`,
      "workers/foreman/worker.md": `---
workerRole: "foreman"
---
Foreman.
`,
      "workers/local-reviewer/worker.md": `---
extends: "platform/reviewer"
---
Extended reviewer.
`,
    });

    const compiler = createCompilerService();
    const compiled = await compiler.compile(factoryRoot, {
      sharedSourceRoots: { platform: sharedDir },
    });

    expect(compiled.secrets).toEqual(["ORG_SECRET"]);
    expect(compiled.runners["@platform/linux-base"]).toBeDefined();
    expect(compiled.workers["local-reviewer"]?.runner).toBe("@platform/linux-base");
    expect(compiled.workers["@platform/reviewer"]).toBeUndefined();
    expect(compiled.workers["@platform/auditor"]).toBeUndefined();
    expect(compiled.sharedSkillPaths.some((p) => p.endsWith("security-baseline/SKILL.md"))).toBe(true);
    expect(compiled.sharedSkillPaths.some((p) => p.endsWith("other-ignored/SKILL.md"))).toBe(false);
  });

  it("supports @alias/name direct-import overrides and rejects orphan overrides", async () => {
    const sharedDir = makeTempDir("of-override-shared-");
    writeTree(sharedDir, {
      "workers/Change Requested/worker.md": `---
workerRole: "implement"
model: "gpt-4o"
---
Original shared prompt.
`,
      "runners/base-linux.yaml": `
platform:
  os: "linux"
  linux:
    dockerImage: "node:20"
`,
    });

    const factoryRoot = makeTempDir("of-override-consumer-");
    writeTree(factoryRoot, {
      "imports/team-kit.yaml": `
source: "github.com:acme/team-kit"
workers:
  include:
    - "Change Requested"
runners:
  include:
    - "base-linux"
`,
      "factory.yaml": `
schemaVersion: "0.2.0"
name: "override-factory"
codeForges:
  - github
repositories:
  - owner: "acme"
    name: "app"
workerDefaults:
  model: "claude-sonnet-4-5"
`,
      "workers/foreman/worker.md": `---
workerRole: "foreman"
---
Foreman.
`,
      "workers/@team-kit/Change Requested/worker.md": `---
extends: "team-kit/Change Requested"
model: "claude-opus-4-6"
---
`,
      "runners/@team-kit/base-linux.yaml": `
platform:
  os: "linux"
  linux:
    dockerImage: "node:22-alpine"
`,
    });

    const compiler = createCompilerService();
    const compiled = await compiler.compile(factoryRoot, {
      sharedSourceRoots: { "team-kit": sharedDir },
    });

    expect(compiled.workers["@team-kit/Change Requested"]?.model).toBe("claude-opus-4-6");
    expect(compiled.runners["@team-kit/base-linux"]?.dockerImage).toBe("node:22-alpine");

    writeTree(factoryRoot, {
      "runners/@team-kit/not-selected.yaml": `
platform:
  os: "linux"
  linux:
    dockerImage: "node:22"
`,
    });

    const bad = await compiler.validate(factoryRoot, {
      sharedSourceRoots: { "team-kit": sharedDir },
    });
    expect(bad.valid).toBe(false);
    expect(bad.diagnostics.some((d) => d.code === "ORPHAN_DIRECT_OVERRIDE")).toBe(true);
  });

  it("clones and caches Git-backed imports under .factory-state/imports with branch-over-tag precedence", async () => {
    const workRepo = makeTempDir("of-git-work-");
    const bareRepo = makeTempDir("of-git-bare-");

    runGit(["init", "--bare"], bareRepo);
    runGit(["init"], workRepo);
    runGit(["config", "user.email", "test@example.com"], workRepo);
    runGit(["config", "user.name", "Test User"], workRepo);

    writeTree(workRepo, {
      "runners/git-linux.yaml": `
description: "Tag version"
platform:
  os: "linux"
  linux:
    dockerImage: "node:20"
`,
    });
    runGit(["add", "."], workRepo);
    runGit(["commit", "-m", "v1"], workRepo);
    runGit(["tag", "shared-ref"], workRepo);

    runGit(["checkout", "-b", "shared-ref"], workRepo);
    writeTree(workRepo, {
      "runners/git-linux.yaml": `
description: "Branch version"
platform:
  os: "linux"
  linux:
    dockerImage: "node:22"
`,
    });
    runGit(["add", "."], workRepo);
    runGit(["commit", "-m", "branch-v2"], workRepo);
    runGit(["remote", "add", "origin", bareRepo], workRepo);
    runGit(["push", "origin", "refs/heads/shared-ref"], workRepo);
    runGit(["push", "origin", "refs/tags/shared-ref"], workRepo);

    const factoryRoot = makeTempDir("of-git-consumer-");
    writeTree(factoryRoot, {
      "imports/gitkit.yaml": `
source: "github.com:acme/gitkit@shared-ref"
runners:
  include:
    - "git-linux"
`,
      "factory.yaml": `
schemaVersion: "0.2.0"
name: "git-factory"
codeForges:
  - github
repositories:
  - owner: "acme"
    name: "app"
workerDefaults:
  model: "claude-sonnet-4-5"
  runner: "gitkit/git-linux"
`,
      "workers/foreman/worker.md": `---
workerRole: "foreman"
---
Foreman.
`,
    });

    const compiler = createCompilerService();
    const compiled = await compiler.compile(factoryRoot, {
      sharedSourceRoots: { gitkit: bareRepo },
    });

    expect(compiled.runners["@gitkit/git-linux"]?.dockerImage).toBe("node:22");
    expect(existsSync(join(factoryRoot, ".factory-state", "imports"))).toBe(true);
  });

  it("enforces two-chain inheritance, null clear rules, harness type change discard, and additive automation requiredRepos", async () => {
    const root = makeTempDir("of-inherit-");
    writeTree(root, {
      "factory.yaml": `
schemaVersion: "0.2.0"
name: "inherit-factory"
codeForges:
  - github
repositories:
  - owner: "acme"
    name: "repo-a"
  - owner: "acme"
    name: "repo-b"
networkPolicy:
  allowedHosts:
    - "api.acme.internal"
workerDefaults:
  harness:
    type: "claude-code"
    model: "claude-sonnet-4-5"
    reasoningLevel: "high"
    auth:
      source: "secret"
      secretName: "KEY_A"
  secrets:
    - "SEC_DEFAULT"
  mcpServers:
    linear:
      url: "https://mcp.linear.app/sse"
scorerDefaults:
  model: "claude-haiku-4-5"
`,
      "workers/foreman/worker.md": `---
workerRole: "foreman"
harness:
  type: null
  reasoningLevel: null
  auth: null
secrets: []
mcpServers: {}
networkPolicy: {}
requiredRepos:
  - owner: "acme"
    name: "repo-a"
---
Foreman.
`,
      "workers/coder/worker.md": `---
workerRole: "implement"
harness:
  type: "agy"
  model: "gemini-2.5-pro"
requiredRepos:
  - owner: "acme"
    name: "repo-a"
---
Coder.
`,
      "automations/on-issue/automation.md": `---
worker: "coder"
model: null
requiredRepos:
  - owner: "acme"
    name: "repo-b"
triggers:
  - provider: "github"
    event: "issue_created"
---
Triage issue.
`,
      "scorers/judge/scorer.md": `---
name: "Judge"
scopeMode: "task"
labels:
  - value: "good"
    score: 1
  - value: "bad"
    score: 0
passingScore: 1
---
Judge rubric.
`,
    });

    const compiler = createCompilerService();
    const compiled = await compiler.compile(root);

    const foreman = compiled.workers["foreman"];
    expect(foreman?.harness).toEqual({
      type: "claude-code",
      model: "claude-sonnet-4-5",
    });
    expect(foreman?.secrets).toEqual([]);
    expect(foreman?.mcpServers).toEqual({});
    expect(foreman?.networkPolicy).toEqual({
      denyAllEgress: true,
      allowedHosts: [],
      deniedHosts: [],
    });

    const coder = compiled.workers["coder"];
    expect(coder?.harness).toEqual({
      type: "agy",
      model: "gemini-2.5-pro",
    });

    const auto = compiled.automations["on-issue"];
    expect(auto?.harness).toEqual({
      type: "agy",
      model: "gemini-2.5-pro",
    });
    expect(auto?.requiredRepos).toEqual([
      { owner: "acme", name: "repo-a", codeForge: "github" },
      { owner: "acme", name: "repo-b", codeForge: "github" },
    ]);

    const scorer = compiled.scorers["judge"];
    expect(scorer?.model).toBe("claude-haiku-4-5");
  });

  it("enforces two-tier SKILL.md precedence and append-only factory.yaml hooks", async () => {
    const root = makeTempDir("of-skills-hooks-");
    writeTree(root, {
      "factory.yaml": `
schemaVersion: "0.2.0"
name: "hooks-skills-factory"
codeForges:
  - github
repositories:
  - owner: "acme"
    name: "app"
hooks:
  - format: "cursor"
    repository:
      owner: "acme"
      name: "app"
    path: ".cursor/factory-hooks"
    strict: true
    onAsk: "fail_run"
workerDefaults:
  model: "claude-sonnet-4-5"
  hooks:
    - format: "cursor"
      path: "/opt/default-hooks"
      strict: false
`,
      "skills/code-quality/SKILL.md": `---
name: "code-quality"
---
Factory code quality.
`,
      "skills/shared-only/SKILL.md": `---
name: "shared-only"
---
Shared skill.
`,
      "workers/foreman/worker.md": `---
workerRole: "foreman"
---
Foreman.
`,
      "workers/impl/worker.md": `---
workerRole: "implement"
hooks: []
---
Impl.
`,
      "workers/impl/skills/code-quality/SKILL.md": `---
name: "code-quality"
---
Impl override code quality.
`,
    });

    const compiler = createCompilerService();
    const compiled = await compiler.compile(root);

    const foreman = compiled.workers["foreman"];
    expect(foreman?.hooks.map((h) => h.origin)).toEqual(["worker", "factory"]);
    expect(foreman?.hooks[0]?.path).toBe("/opt/default-hooks");
    expect(foreman?.hooks[1]?.path).toBe(".cursor/factory-hooks");

    const impl = compiled.workers["impl"];
    expect(impl?.hooks.map((h) => h.origin)).toEqual(["factory"]);
    expect(impl?.hooks[0]?.path).toBe(".cursor/factory-hooks");
    expect(impl?.hooks[0]?.strict).toBe(true);
    expect(impl?.hooks[0]?.onAsk).toBe("fail_run");

    expect(impl?.skillPaths.some((p) => p.endsWith("workers/impl/skills/code-quality/SKILL.md"))).toBe(true);
    expect(impl?.skillPaths.some((p) => p.endsWith("/skills/code-quality/SKILL.md") && !p.includes("workers/impl"))).toBe(false);
    expect(impl?.skillPaths.some((p) => p.endsWith("skills/shared-only/SKILL.md"))).toBe(true);
  });

  it("permits disconnected blueprint stages such as nightly_qa targeted by stage automations and benchmarks", async () => {
    const root = makeTempDir("of-disconnected-");
    writeTree(root, {
      "factory.yaml": `
schemaVersion: "0.2.0"
name: "disconnected-factory"
codeForges:
  - github
repositories:
  - owner: "acme"
    name: "app"
workerDefaults:
  model: "claude-sonnet-4-5"
blueprint:
  worker: "foreman"
  start:
    to: "engineering"
  stages:
    engineering:
      worker: "task-worker"
      prompt: "Build features."
      to: "end"
    nightly_qa:
      worker: "qa-worker"
      prompt: "Run nightly smoke suite."
      to:
        - stage: "qa_triage"
          when: "Failure detected"
        - stage: "end"
          when: "All checks green"
    qa_triage:
      worker: "task-worker"
      prompt: "Bisect regression."
      to: "end"
`,
      "workers/foreman/worker.md": `---
workerRole: "foreman"
---
Foreman.
`,
      "workers/task-worker/worker.md": `---
workerRole: "implement"
---
Task worker.
`,
      "workers/qa-worker/worker.md": `---
workerRole: "verify"
---
QA verifier.
`,
      "automations/nightly/automation.md": `---
stage: "nightly_qa"
triggers:
  - provider: "schedule"
    event: "cron_fired"
    schedule:
      name: "nightly-utc"
      cron: "0 2 * * *"
---
Run nightly QA.
`,
      "benchmarks/qa-bench/suite.yaml": `
name: "QA Bench"
stage: "nightly_qa"
tasks: []
`,
    });

    const compiler = createCompilerService();
    const compiled = await compiler.compile(root);
    expect(compiled.blueprint?.stages["nightly_qa"]).toBeDefined();
    expect(compiled.automations["nightly"]?.target).toEqual({
      kind: "stage",
      stage: "nightly_qa",
    });
    expect(compiled.benchmarks["qa-bench"]?.target).toEqual({
      kind: "stage",
      stage: "nightly_qa",
    });
  });

  it("rejects undeclared prompt parameters and unsupported choice values", () => {
    const unknownParam = expandPromptTemplate({
      prompt: `<choice name="mode" default="fast">\n<when value="fast">\nFast\n</when>\n</choice>`,
      values: { nonexistent: "foo" },
      filePath: "stages/test.md",
    });
    expect(unknownParam.ok).toBe(false);
    expect(unknownParam.diagnostics.some((d) => d.code === "PROMPT_UNKNOWN_PARAMETER")).toBe(true);

    const badChoice = expandPromptTemplate({
      prompt: `<choice name="mode" default="fast">\n<when value="fast">\nFast\n</when>\n</choice>`,
      values: { mode: "turbo" },
      filePath: "stages/test.md",
    });
    expect(badChoice.ok).toBe(false);
    expect(badChoice.diagnostics.some((d) => d.code === "PROMPT_UNSUPPORTED_CHOICE_VALUE")).toBe(true);
    expect(satisfiesSemver("1.2.3", "^1")).toBe(true);
    expect(satisfiesSemver("2.0.0", "^1")).toBe(false);
  });

  it("rejects symlinks/junctions anywhere inside factoryRoot with FACTORY_SYMLINK_FORBIDDEN", async () => {
    const root = makeTempDir("of-symlink-");
    const outside = makeTempDir("of-outside-");
    writeTree(outside, {
      "secret.md": "Outside secret",
    });
    writeTree(root, {
      "factory.yaml": `
schemaVersion: "0.2.0"
name: "symlink-factory"
codeForges:
  - github
repositories:
  - owner: "acme"
    name: "app"
workerDefaults:
  model: "claude-sonnet-4-5"
`,
      "workers/foreman/worker.md": `---
workerRole: "foreman"
---
Foreman.
`,
    });

    symlinkSync(outside, join(root, "skills"), "junction");

    const compiler = createCompilerService();
    const res = await compiler.validate(root);
    expect(res.valid).toBe(false);
    expect(res.diagnostics.some((d) => d.code === "FACTORY_SYMLINK_FORBIDDEN")).toBe(true);
    await expect(compiler.compile(root)).rejects.toThrow(FactoryCompileError);
  });

  it("rejects duplicate YAML keys in factory.yaml and frontmatter Markdown", async () => {
    const root = makeTempDir("of-dupkey-");
    writeTree(root, {
      "factory.yaml": `
schemaVersion: "0.2.0"
name: "dup-factory"
name: "dup-factory-2"
codeForges:
  - github
repositories:
  - owner: "acme"
    name: "app"
workerDefaults:
  model: "claude-sonnet-4-5"
`,
      "workers/foreman/worker.md": `---
workerRole: "foreman"
model: "gpt-4o"
model: "gpt-5"
---
Foreman.
`,
    });

    const compiler = createCompilerService();
    const res = await compiler.validate(root);
    expect(res.valid).toBe(false);
    expect(res.diagnostics.some((d) => d.code === "YAML_DUPLICATE_KEY")).toBe(true);
  });

  it("rejects malformed frontmatter Markdown missing closing --- fence", async () => {
    const root = makeTempDir("of-bad-fm-");
    writeTree(root, {
      "factory.yaml": `
schemaVersion: "0.2.0"
name: "bad-fm"
codeForges:
  - github
repositories:
  - owner: "acme"
    name: "app"
workerDefaults:
  model: "claude-sonnet-4-5"
`,
      "workers/foreman/worker.md": `---
workerRole: "foreman"
No closing fence!
`,
    });

    const compiler = createCompilerService();
    const res = await compiler.validate(root);
    expect(res.valid).toBe(false);
    expect(res.diagnostics.some((d) => d.code === "FRONTMATTER_MISSING_CLOSE_FENCE")).toBe(true);
  });

  it("rejects cyclic extends in blueprint, workers, and runners", async () => {
    const sharedDir = makeTempDir("of-cycle-shared-");
    writeTree(sharedDir, {
      "blueprints/loop-a/blueprint.yaml": `
version: "1.0.0"
blueprint:
  extends: "loop/loop-a"
`,
      "workers/w-a/worker.md": `---
extends: "loop/w-b"
---
A
`,
      "workers/w-b/worker.md": `---
extends: "loop/w-a"
---
B
`,
      "runners/r-a.yaml": `
extends: "loop/r-b"
`,
      "runners/r-b.yaml": `
extends: "loop/r-a"
`,
    });

    const root = makeTempDir("of-cycle-factory-");
    writeTree(root, {
      "imports/loop.yaml": `
source: "github.com:acme/loop"
blueprints:
  include:
    - "loop-a"
workers:
  include:
    - "w-a"
    - "w-b"
runners:
  include:
    - "r-a"
    - "r-b"
`,
      "factory.yaml": `
schemaVersion: "0.2.0"
name: "cycle-factory"
codeForges:
  - github
repositories:
  - owner: "acme"
    name: "app"
workerDefaults:
  model: "claude-sonnet-4-5"
blueprint:
  extends: "loop/loop-a"
`,
      "workers/foreman/worker.md": `---
workerRole: "foreman"
---
Foreman.
`,
    });

    const compiler = createCompilerService();
    const res = await compiler.validate(root, {
      sharedSourceRoots: { loop: sharedDir },
    });
    expect(res.valid).toBe(false);
    expect(res.diagnostics.some((d) => d.code === "BLUEPRINT_EXTENDS_CYCLE")).toBe(true);
    expect(res.diagnostics.some((d) => d.code === "WORKER_EXTENDS_CYCLE")).toBe(true);
    expect(res.diagnostics.some((d) => d.code === "RUNNER_EXTENDS_CYCLE")).toBe(true);
  });

  it("rejects nested foreman and non-foreman root blueprint", async () => {
    const root = makeTempDir("of-nested-foreman-");
    writeTree(root, {
      "factory.yaml": `
schemaVersion: "0.2.0"
name: "nested-foreman"
codeForges:
  - github
repositories:
  - owner: "acme"
    name: "app"
workerDefaults:
  model: "claude-sonnet-4-5"
blueprint:
  worker: "worker-a"
  start:
    to: "nested"
  stages:
    nested:
      worker: "foreman"
      start:
        to: "leaf"
      stages:
        leaf:
          worker: "foreman"
          prompt: "Run"
          to: "end"
      to: "end"
`,
      "workers/foreman/worker.md": `---
workerRole: "foreman"
---
Foreman.
`,
      "workers/worker-a/worker.md": `---
workerRole: "implement"
---
Worker A.
`,
    });

    const compiler = createCompilerService();
    const res = await compiler.validate(root);
    expect(res.valid).toBe(false);
    expect(res.diagnostics.some((d) => d.code === "BLUEPRINT_ROOT_NOT_FOREMAN")).toBe(true);
    expect(res.diagnostics.some((d) => d.code === "BLUEPRINT_NESTED_FOREMAN")).toBe(true);
  });

  it("rejects cyclic worker containment across nested blueprint scopes", async () => {
    const root = makeTempDir("of-contain-cycle-");
    writeTree(root, {
      "factory.yaml": `
schemaVersion: "0.2.0"
name: "contain-cycle"
codeForges:
  - github
repositories:
  - owner: "acme"
    name: "app"
workerDefaults:
  model: "claude-sonnet-4-5"
blueprint:
  worker: "foreman"
  start:
    to: "scope_a"
  stages:
    scope_a:
      worker: "lead-a"
      start:
        to: "scope_b"
      stages:
        scope_b:
          worker: "lead-b"
          start:
            to: "scope_c"
          stages:
            scope_c:
              worker: "lead-a"
              start:
                to: "leaf"
              stages:
                leaf:
                  worker: "lead-a"
                  prompt: "Work"
                  to: "end"
              to: "end"
          to: "end"
      to: "end"
`,
      "workers/foreman/worker.md": `---
workerRole: "foreman"
---
Foreman.
`,
      "workers/lead-a/worker.md": `---
workerRole: "spec"
---
Lead A.
`,
      "workers/lead-b/worker.md": `---
workerRole: "implement"
---
Lead B.
`,
    });

    const compiler = createCompilerService();
    const res = await compiler.validate(root);
    expect(res.valid).toBe(false);
    expect(res.diagnostics.some((d) => d.code === "BLUEPRINT_WORKER_CONTAINMENT_CYCLE")).toBe(true);
  });

  it("rejects unreachable end, duplicate global stage names, and start.to targeting end", async () => {
    const root = makeTempDir("of-unreachable-end-");
    writeTree(root, {
      "factory.yaml": `
schemaVersion: "0.2.0"
name: "bad-graph"
codeForges:
  - github
repositories:
  - owner: "acme"
    name: "app"
workerDefaults:
  model: "claude-sonnet-4-5"
blueprint:
  worker: "foreman"
  start:
    to: "end"
  stages:
    step_one:
      worker: "worker-a"
      prompt: "Loop forever"
      to: "step_one"
    nested:
      worker: "worker-a"
      start:
        to: "step_one"
      stages:
        step_one:
          worker: "worker-a"
          prompt: "Duplicate name"
          to: "end"
      to: "end"
`,
      "workers/foreman/worker.md": `---
workerRole: "foreman"
---
Foreman.
`,
      "workers/worker-a/worker.md": `---
workerRole: "implement"
---
Worker A.
`,
    });

    const compiler = createCompilerService();
    const res = await compiler.validate(root);
    expect(res.valid).toBe(false);
    expect(res.diagnostics.some((d) => d.code === "BLUEPRINT_INVALID_START_TARGET")).toBe(true);
    expect(res.diagnostics.some((d) => d.code === "BLUEPRINT_END_UNREACHABLE")).toBe(true);
    expect(res.diagnostics.some((d) => d.code === "BLUEPRINT_DUPLICATE_STAGE_NAME")).toBe(true);
  });

  it("rejects illegal execution overrides on stage-targeted automations (both direct and via extends)", async () => {
    const sharedDir = makeTempDir("of-stage-auto-shared-");
    writeTree(sharedDir, {
      "automations/base-auto/automation.md": `---
model: "gpt-5"
triggers:
  - provider: "github"
    event: "issue_created"
---
Base prompt.
`,
    });

    const root = makeTempDir("of-stage-auto-");
    writeTree(root, {
      "imports/kit.yaml": `
source: "github.com:acme/kit"
automations:
  include:
    - "base-auto"
`,
      "factory.yaml": `
schemaVersion: "0.2.0"
name: "stage-auto-factory"
codeForges:
  - github
repositories:
  - owner: "acme"
    name: "app"
workerDefaults:
  model: "claude-sonnet-4-5"
blueprint:
  worker: "foreman"
  start:
    to: "triage"
  stages:
    triage:
      worker: "foreman"
      prompt: "Triage"
      to: "end"
`,
      "workers/foreman/worker.md": `---
workerRole: "foreman"
---
Foreman.
`,
      "automations/bad-direct/automation.md": `---
stage: "triage"
secrets:
  - "TOKEN"
triggers:
  - provider: "github"
    event: "issue_created"
---
Bad direct override.
`,
      "automations/bad-inherited/automation.md": `---
extends: "kit/base-auto"
stage: "triage"
---
Bad inherited override.
`,
    });

    const compiler = createCompilerService();
    const res = await compiler.validate(root, {
      sharedSourceRoots: { kit: sharedDir },
    });
    expect(res.valid).toBe(false);
    expect(res.diagnostics.some((d) => d.code === "SCHEMA_VALIDATION_ERROR")).toBe(true);
    expect(res.diagnostics.some((d) => d.code === "AUTOMATION_STAGE_OVERRIDE_FORBIDDEN")).toBe(true);
  });

  it("rejects spawnableBy when blueprint exists, and defaults spawnableBy to [foreman] when no blueprint exists", async () => {
    const noBpRoot = makeTempDir("of-no-bp-");
    writeTree(noBpRoot, {
      "factory.yaml": `
schemaVersion: "0.2.0"
name: "no-bp"
codeForges:
  - github
repositories:
  - owner: "acme"
    name: "app"
workerDefaults:
  model: "claude-sonnet-4-5"
`,
      "workers/foreman/worker.md": `---
workerRole: "foreman"
---
Foreman.
`,
      "workers/helper/worker.md": `---
workerRole: "implement"
---
Helper.
`,
      "workers/restricted/worker.md": `---
workerRole: "verify"
spawnableBy: []
---
Restricted.
`,
    });

    const compiler = createCompilerService();
    const ok = await compiler.compile(noBpRoot);
    expect(ok.workers["helper"]?.spawnableBy).toEqual(["foreman"]);
    expect(ok.workers["restricted"]?.spawnableBy).toEqual([]);

    writeTree(noBpRoot, {
      "factory.yaml": `
schemaVersion: "0.2.0"
name: "with-bp"
codeForges:
  - github
repositories:
  - owner: "acme"
    name: "app"
workerDefaults:
  model: "claude-sonnet-4-5"
blueprint:
  worker: "foreman"
  start:
    to: "step"
  stages:
    step:
      worker: "helper"
      prompt: "Run"
      to: "end"
`,
    });

    const bad = await compiler.validate(noBpRoot);
    expect(bad.valid).toBe(false);
    expect(bad.diagnostics.some((d) => d.code === "WORKER_SPAWNABLE_BY_WITH_BLUEPRINT")).toBe(true);
  });

  it("rejects credential-bearing webhook deliveryIdHeader, invalid scorer labels, and mismatched benchmark tasks", async () => {
    const root = makeTempDir("of-misc-errors-");
    writeTree(root, {
      "factory.yaml": `
schemaVersion: "0.2.0"
name: "misc-errors"
codeForges:
  - github
repositories:
  - owner: "acme"
    name: "app"
workerDefaults:
  model: "claude-sonnet-4-5"
`,
      "workers/foreman/worker.md": `---
workerRole: "foreman"
---
Foreman.
`,
      "webhooks/bad-hook.yaml": `
secretName: "WH_SECRET"
deliveryIdHeader: "Authorization"
`,
      "scorers/bad-scorer/scorer.md": `---
name: "Bad Scorer"
scopeMode: "task"
labels:
  - value: "ok"
    score: 0.9
  - value: "great"
    score: 1.0
passingScore: 0.5
---
`,
      "benchmarks/bad-bench/suite.yaml": `
name: "Bad Bench"
scopeMode: "task"
tasks:
  - "missing-task"
`,
      "benchmarks/bad-bench/tasks/unlisted-task.yaml": `
title: "Unlisted"
prompt: "Prompt"
successCriteria: "Criteria"
startingRepoRefs:
  - "github.com:acme/app@shortsha"
`,
    });

    const compiler = createCompilerService();
    const res = await compiler.validate(root);
    expect(res.valid).toBe(false);
    expect(res.diagnostics.some((d) => d.code === "WEBHOOK_FORBIDDEN_DELIVERY_HEADER")).toBe(true);
    expect(res.diagnostics.some((d) => d.code === "SCORER_EMPTY_RUBRIC")).toBe(true);
    expect(res.diagnostics.some((d) => d.code === "SCORER_INVALID_LABELS")).toBe(true);
    expect(res.diagnostics.some((d) => d.code === "BENCHMARK_MISSING_TASK_FILE")).toBe(true);
    expect(res.diagnostics.some((d) => d.code === "BENCHMARK_UNLISTED_TASK_FILE")).toBe(true);
    expect(res.diagnostics.some((d) => d.code === "SCHEMA_VALIDATION_ERROR")).toBe(true);
  });

  it("rejects factories with missing foreman or multiple foremen", async () => {
    const missingRoot = makeTempDir("of-no-foreman-");
    writeTree(missingRoot, {
      "factory.yaml": `
schemaVersion: "0.2.0"
name: "no-foreman"
codeForges:
  - github
repositories:
  - owner: "acme"
    name: "app"
workerDefaults:
  model: "claude-sonnet-4-5"
`,
      "workers/worker-a/worker.md": `---
workerRole: "implement"
---
Worker A.
`,
    });

    const compiler = createCompilerService();
    const missingRes = await compiler.validate(missingRoot);
    expect(missingRes.valid).toBe(false);
    expect(missingRes.diagnostics.some((d) => d.code === "FACTORY_MISSING_FOREMAN")).toBe(true);

    writeTree(missingRoot, {
      "workers/foreman-1/worker.md": `---
workerRole: "foreman"
---
Foreman 1.
`,
      "workers/foreman-2/worker.md": `---
workerRole: "foreman"
---
Foreman 2.
`,
    });

    const multiRes = await compiler.validate(missingRoot);
    expect(multiRes.valid).toBe(false);
    expect(multiRes.diagnostics.some((d) => d.code === "FACTORY_MULTIPLE_FOREMEN")).toBe(true);
  });

  it("rejects repository references missing codeForge when multiple codeForges are declared", async () => {
    const root = makeTempDir("of-ambig-repo-");
    writeTree(root, {
      "factory.yaml": `
schemaVersion: "0.2.0"
name: "ambig-repo"
codeForges:
  - github
  - azure-devops
repositories:
  - owner: "acme"
    name: "app"
    codeForge: "github"
  - owner: "acme"
    name: "app"
    codeForge: "azure-devops"
workerDefaults:
  model: "claude-sonnet-4-5"
`,
      "workers/foreman/worker.md": `---
workerRole: "foreman"
requiredRepos:
  - owner: "acme"
    name: "app"
---
Foreman.
`,
    });

    const compiler = createCompilerService();
    const res = await compiler.validate(root);
    expect(res.valid).toBe(false);
    expect(res.diagnostics.some((d) => d.code === "AMBIGUOUS_REPOSITORY_REF")).toBe(true);
  });

  it("skips root node_modules junctions while rejecting symlinks inside real Factory directories", async () => {
    const root = makeTempDir("of-nm-junction-");
    const outsideModules = makeTempDir("of-outside-nm-");
    const outsideSkill = makeTempDir("of-outside-skill-");
    writeTree(outsideModules, {
      "pkg/index.js": "export const ok = true;\n",
    });
    writeTree(outsideSkill, {
      "SKILL.md": "---\nname: evil\n---\nEvil\n",
    });
    writeTree(root, {
      "factory.yaml": `
schemaVersion: "0.2.0"
name: "nm-factory"
codeForges:
  - github
repositories:
  - owner: "acme"
    name: "app"
workerDefaults:
  model: "claude-sonnet-4-5"
`,
      "workers/foreman/worker.md": `---
workerRole: "foreman"
---
Foreman.
`,
    });

    symlinkSync(outsideModules, join(root, "node_modules"), "junction");

    const compiler = createCompilerService();
    const okRes = await compiler.validate(root);
    expect(okRes.valid).toBe(true);
    expect(okRes.diagnostics.some((d) => d.code === "FACTORY_SYMLINK_FORBIDDEN")).toBe(false);

    mkdirSync(join(root, "workers", "foreman", "skills"), { recursive: true });
    symlinkSync(outsideSkill, join(root, "workers", "foreman", "skills", "evil"), "junction");

    const badRes = await compiler.validate(root);
    expect(badRes.valid).toBe(false);
    expect(badRes.diagnostics.some((d) => d.code === "FACTORY_SYMLINK_FORBIDDEN")).toBe(true);
  });

  it("compiles cloudProviders, integrations, x-turbo-mergeGate, and RepoAttachment.{project, defaultBranch}", async () => {
    const root = makeTempDir("of-cloud-int-");
    writeTree(root, {
      "factory.yaml": `
schemaVersion: "0.2.0"
name: "enterprise-factory"
codeForges:
  - github
  - azure-devops
repositories:
  - owner: "acme"
    name: "web"
    codeForge: "github"
    x-turbo-defaultBranch: "main"
  - owner: "contoso/core-proj"
    name: "platform"
    codeForge: "azure-devops"
    deferred: true
  - owner: "contoso"
    name: "billing"
    codeForge: "azure-devops"
    x-turbo-project: "finance"
    x-turbo-defaultBranch: "trunk"
cloudProviders:
  gcp:
    projectNumber: "123456789012"
    serviceAccountEmail: "factory@acme.iam.gserviceaccount.com"
    workloadIdentityFederationPoolId: "turbo-pool"
    workloadIdentityFederationProviderId: "github-oidc"
  aws:
    roleArn: "arn:aws:iam::123456789012:role/turbo-worker"
integrations:
  - type: "microsoft-teams"
    x-turbo-name: "eng-alerts"
    x-turbo-config:
      channel: "Engineering Gates"
      secretName: "TEAMS_WEBHOOK_SECRET"
  - type: "linear"
    x-teamKey: "ENG"
x-turbo-mergeGate:
  enabled: true
  sensitiveGlobs:
    - "src/contracts/**"
    - "schemas/**"
  maxChangedLines: 400
  requirePassingChecks: true
  requireBaseBranchHealthy: true
  autoRebase: true
  verifyCommand: "npm test"
  mergeMethod: "squash"
workerDefaults:
  model: "claude-sonnet-4-5"
`,
      "workers/foreman/worker.md": `---
workerRole: "foreman"
---
Foreman.
`,
    });

    const compiler = createCompilerService();
    const compiled = await compiler.compile(root);

    expect(compiled.cloudProviders).toEqual({
      gcp: {
        projectNumber: "123456789012",
        serviceAccountEmail: "factory@acme.iam.gserviceaccount.com",
        workloadIdentityFederationPoolId: "turbo-pool",
        workloadIdentityFederationProviderId: "github-oidc",
      },
      aws: {
        roleArn: "arn:aws:iam::123456789012:role/turbo-worker",
      },
    });
    expect(compiled.integrations).toEqual([
      {
        name: "eng-alerts",
        type: "microsoft-teams",
        config: {
          channel: "Engineering Gates",
          secretName: "TEAMS_WEBHOOK_SECRET",
        },
      },
      {
        name: "linear",
        type: "linear",
        config: {
          "x-teamKey": "ENG",
        },
      },
    ]);
    expect(compiled.mergeGate).toEqual({
      enabled: true,
      sensitiveGlobs: ["src/contracts/**", "schemas/**"],
      maxChangedLines: 400,
      requirePassingChecks: true,
      requireBaseBranchHealthy: true,
      autoRebase: true,
      verifyCommand: "npm test",
      mergeMethod: "squash",
    });
    expect(compiled.repositories).toEqual([
      {
        codeForge: "github",
        owner: "acme",
        name: "web",
        defaultBranch: "main",
        deferred: false,
      },
      {
        codeForge: "azure-devops",
        owner: "contoso/core-proj",
        name: "platform",
        project: "core-proj",
        deferred: true,
      },
      {
        codeForge: "azure-devops",
        owner: "contoso",
        name: "billing",
        project: "finance",
        defaultBranch: "trunk",
        deferred: false,
      },
    ]);

    writeTree(root, {
      "factory.yaml": `
schemaVersion: "0.2.0"
name: "bad-merge-gate"
codeForges:
  - github
repositories:
  - owner: "acme"
    name: "web"
x-turbo-mergeGate:
  mergeMethod: "fast-forward-only"
workerDefaults:
  model: "claude-sonnet-4-5"
`,
    });
    const invalid = await compiler.validate(root);
    expect(invalid.valid).toBe(false);
    expect(invalid.diagnostics.some((d) => d.code === "EXTENSION_INVALID_MERGE_GATE")).toBe(true);
  });

  it("parses stage.outputs lines into outputFields with enum allowedValues on leaf and scope stages", async () => {
    const root = makeTempDir("of-output-fields-");
    writeTree(root, {
      "factory.yaml": `
schemaVersion: "0.2.0"
name: "outputs-factory"
codeForges:
  - github
repositories:
  - owner: "acme"
    name: "app"
workerDefaults:
  model: "claude-sonnet-4-5"
blueprint:
  worker: "foreman"
  start:
    to: "work"
  stages:
    work:
      worker: "worker-a"
      outputs: |-
        result: one of answered, declined, or pr_delivered.
        artifacts: PR link and verification summary.
      start:
        to: "triage"
      stages:
        triage:
          worker: "worker-a"
          outputs: |-
            goal: one of answer or change.
            next: for goal change, one of spec or implement.
            notes?: Optional diagnostic notes.
          prompt: "Triage the task."
          to: "end"
      to: "end"
`,
      "workers/foreman/worker.md": `---
workerRole: "foreman"
---
Foreman.
`,
      "workers/worker-a/worker.md": `---
workerRole: "implement"
---
Worker A.
`,
    });

    const compiler = createCompilerService();
    const compiled = await compiler.compile(root);
    const workStage = compiled.blueprint?.stages["work"] as CompiledScopeStage;
    expect(workStage.outputFields).toEqual([
      {
        name: "result",
        description: "one of answered, declined, or pr_delivered.",
        allowedValues: ["answered", "declined", "pr_delivered"],
        required: true,
      },
      {
        name: "artifacts",
        description: "PR link and verification summary.",
        required: true,
      },
    ]);

    const triageStage = workStage.scope.stages["triage"] as CompiledLeafStage;
    expect(triageStage.outputFields).toEqual([
      {
        name: "goal",
        description: "one of answer or change.",
        allowedValues: ["answer", "change"],
        required: true,
      },
      {
        name: "next",
        description: "for goal change, one of spec or implement.",
        allowedValues: ["spec", "implement"],
        required: false,
      },
      {
        name: "notes",
        description: "Optional diagnostic notes.",
        required: false,
      },
    ]);
  });

  it("compiles x-turbo-model, x-turbo-reasoningLevel, x-turbo-mergeGate on stages and x-turbo-baseUrl/command/args on harnesses", async () => {
    const root = makeTempDir("of-turbo-ext-");
    writeTree(root, {
      "factory.yaml": `
schemaVersion: "0.2.0"
name: "extensions-factory"
codeForges:
  - github
repositories:
  - owner: "acme"
    name: "app"
workerDefaults:
  harness:
    type: "custom"
    model: "qwen-2.5-coder"
    reasoningLevel: "medium"
    x-turbo-baseUrl: "http://127.0.0.1:11434/v1"
    x-turbo-command: "my-agent-cli"
    x-turbo-args:
      - "--json"
      - "--full-auto"
blueprint:
  worker: "foreman"
  start:
    to: "work"
  stages:
    work:
      worker: "builder"
      x-turbo-model: "claude-sonnet-4-6"
      x-turbo-reasoningLevel: "medium"
      x-turbo-mergeGate:
        enabled: true
        autoRebase: false
        mergeMethod: "rebase"
      start:
        to: "implement"
      stages:
        implement:
          worker: "builder"
          x-turbo-model: "claude-opus-4-6"
          x-turbo-reasoningLevel: "high"
          x-turbo-mergeGate:
            enabled: true
            sensitiveGlobs:
              - "src/auth/**"
            maxChangedLines: 200
            requirePassingChecks: true
            requireBaseBranchHealthy: false
            autoRebase: true
            verifyCommand: "npm test"
            mergeMethod: "squash"
          prompt: "Implement change."
          to: "end"
      to: "end"
`,
      "workers/foreman/worker.md": `---
workerRole: "foreman"
harness:
  type: null
  reasoningLevel: "medium"
  x-turbo-baseUrl: "https://llm.internal/v1"
  x-turbo-args: null
---
Foreman.
`,
      "workers/builder/worker.md": `---
workerRole: "implement"
---
Builder.
`,
    });

    const compiler = createCompilerService();
    const compiled = await compiler.compile(root);

    expect(compiled.workers["builder"]?.harness).toEqual({
      type: "custom",
      model: "qwen-2.5-coder",
      reasoningLevel: "medium",
      baseUrl: "http://127.0.0.1:11434/v1",
      command: "my-agent-cli",
      args: ["--json", "--full-auto"],
    });
    expect(compiled.workers["foreman"]?.harness).toEqual({
      type: "custom",
      model: "qwen-2.5-coder",
      reasoningLevel: "medium",
      baseUrl: "https://llm.internal/v1",
      command: "my-agent-cli",
    });

    const workStage = compiled.blueprint?.stages["work"] as CompiledScopeStage;
    expect(workStage.roleOverride).toEqual({
      model: "claude-sonnet-4-6",
      reasoningLevel: "medium",
    });
    expect(workStage.mergeGate).toEqual({
      enabled: true,
      sensitiveGlobs: [],
      requirePassingChecks: true,
      requireBaseBranchHealthy: true,
      autoRebase: false,
      mergeMethod: "rebase",
    });

    const implStage = workStage.scope.stages["implement"] as CompiledLeafStage;
    expect(implStage.roleOverride).toEqual({
      model: "claude-opus-4-6",
      reasoningLevel: "high",
    });
    expect(implStage.mergeGate).toEqual({
      enabled: true,
      sensitiveGlobs: ["src/auth/**"],
      maxChangedLines: 200,
      requirePassingChecks: true,
      requireBaseBranchHealthy: false,
      autoRebase: true,
      verifyCommand: "npm test",
      mergeMethod: "squash",
    });
  });

  it("propagates staffing, workers, params, and gateOverrides across 3 levels of nested extends", async () => {
    const sharedDir = makeTempDir("of-3lvl-shared-");
    writeTree(sharedDir, {
      "blueprints/engineering/blueprint.yaml": `
version: "1.0.0"
blueprint:
  worker: "base-foreman"
  start:
    to: "work"
  stages:
    work:
      extends: "kit/work"
      to: "end"
`,
      "blueprints/work/blueprint.yaml": `
version: "1.0.0"
blueprint:
  worker: "base-lead"
  start:
    to: "delivery"
  stages:
    delivery:
      extends: "kit/delivery"
      to: "end"
`,
      "blueprints/delivery/blueprint.yaml": `
version: "1.0.0"
blueprint:
  worker: "base-delivery-lead"
  start:
    to: "triage"
  stages:
    triage:
      worker: "base-triage"
      prompt:
        file: "stages/triage.md"
      gates:
        scoping:
          when: "Unclear"
          prompt: "Clarify?"
          outputs: "yes or no"
      to: "implement"
    implement:
      worker: "warp/core/task-worker@^1"
      prompt:
        file: "stages/implement.md"
      to: "end"
`,
      "blueprints/delivery/stages/triage.md": `
Triage step.
<slot name="extra_triage">
<default>
Default triage.
</default>
</slot>
`,
      "blueprints/delivery/stages/implement.md": `
<choice name="visual_verification" default="always">
<when value="always">
Capture visual proof.
</when>
<when value="never">
Skip visual proof.
</when>
</choice>
`,
      "workers/base-foreman/worker.md": `---
workerRole: "foreman"
---
Base foreman.
<slot name="additional_instructions"/>
`,
      "workers/base-lead/worker.md": `---
workerRole: "custom"
---
Base lead.
`,
      "workers/base-delivery-lead/worker.md": `---
workerRole: "custom"
---
Base delivery lead.
`,
      "workers/base-triage/worker.md": `---
workerRole: "triage"
---
Base triage.
`,
      "workers/base-impl/worker.md": `---
workerRole: "implement"
---
Base impl.
`,
    });

    const root = makeTempDir("of-3lvl-consumer-");
    writeTree(root, {
      "imports/kit.yaml": `
source: "github.com:acme/kit"
blueprints:
  include:
    - "engineering"
    - "work"
    - "delivery"
workers:
  include:
    - "base-foreman"
    - "base-lead"
    - "base-delivery-lead"
    - "base-triage"
    - "base-impl"
`,
      "factory.yaml": `
schemaVersion: "0.2.0"
name: "nested-extends-factory"
codeForges:
  - github
repositories:
  - owner: "acme"
    name: "app"
workerDefaults:
  model: "claude-sonnet-4-5"
blueprint:
  extends: "kit/engineering"
  staffing:
    foreman: "local-foreman"
    work: "local-work-lead"
    delivery: "local-delivery-lead"
    triage: "local-triage"
  workers:
    warp/core/task-worker: "local-impl"
  params:
    triage:
      extra_triage:
        text: "Custom triage focus."
    implement:
      computer_use: "never"
  gateOverrides:
    triage:
      scoping: null
      deep_gate:
        prompt: "Proceed from deep triage?"
        outputs: "go or stop"
`,
      "workers/local-foreman/worker.md": `---
extends: "kit/base-foreman"
workerRole: "foreman"
---
Local foreman.
`,
      "workers/local-work-lead/worker.md": `---
workerRole: "custom"
---
Local work lead.
`,
      "workers/local-delivery-lead/worker.md": `---
workerRole: "custom"
---
Local delivery lead.
`,
      "workers/local-triage/worker.md": `---
workerRole: "triage"
---
Local triage.
`,
      "workers/local-impl/worker.md": `---
extends: "warp/core/task-worker@^1"
---
Local impl.
`,
    });

    const compiler = createCompilerService();
    const compiled = await compiler.compile(root, {
      sharedSourceRoots: { kit: sharedDir },
    });

    expect(compiled.foremanWorker).toBe("local-foreman");
    const work = compiled.blueprint?.stages["work"] as CompiledScopeStage;
    expect(work.worker).toBe("local-work-lead");
    const delivery = work.scope.stages["delivery"] as CompiledScopeStage;
    expect(delivery.worker).toBe("local-delivery-lead");

    const triage = delivery.scope.stages["triage"] as CompiledLeafStage;
    expect(triage.worker).toBe("local-triage");
    expect(triage.prompt).toContain("Custom triage focus.");
    expect(triage.prompt).not.toContain("Default triage.");
    expect(triage.gates).toHaveLength(1);
    expect(triage.gates[0]?.name).toBe("deep_gate");

    const impl = delivery.scope.stages["implement"] as CompiledLeafStage;
    expect(impl.worker).toBe("local-impl");
    expect(impl.prompt).toContain("Skip visual proof.");

    writeTree(root, {
      "factory.yaml": `
schemaVersion: "0.2.0"
name: "nested-extends-bad"
codeForges:
  - github
repositories:
  - owner: "acme"
    name: "app"
workerDefaults:
  model: "claude-sonnet-4-5"
blueprint:
  extends: "kit/engineering"
  staffing:
    nonexistent_stage: "local-triage"
`,
    });
    const bad = await compiler.validate(root, {
      sharedSourceRoots: { kit: sharedDir },
    });
    expect(bad.valid).toBe(false);
    expect(bad.diagnostics.some((d) => d.code === "BLUEPRINT_UNKNOWN_OVERLAY_STAGE")).toBe(true);
  });

  it("supports computer_use and visual_verification parameter alias in choice expansion", () => {
    const visualTemplate = `<choice name="visual_verification" default="always">\n<when value="always">\nUse visual.\n</when>\n<when value="never">\nSkip visual.\n</when>\n</choice>`;
    const computerUseTemplate = `<choice name="computer_use" default="always">\n<when value="always">\nUse computer use.\n</when>\n<when value="never">\nSkip computer use.\n</when>\n</choice>`;

    const res1 = expandPromptTemplate({
      prompt: visualTemplate,
      values: { computer_use: "never" },
      filePath: "stages/implement.md",
    });
    expect(res1.ok).toBe(true);
    expect(res1.text).toBe("Skip visual.");

    const res2 = expandPromptTemplate({
      prompt: computerUseTemplate,
      values: { visual_verification: "never" },
      filePath: "stages/implement.md",
    });
    expect(res2.ok).toBe(true);
    expect(res2.text).toBe("Skip computer use.");

    const res3 = expandPromptTemplate({
      prompt: `<slot name="extra"/>`,
      values: { computer_use: "never" },
      filePath: "stages/other.md",
    });
    expect(res3.ok).toBe(false);
    expect(res3.diagnostics.some((d) => d.code === "PROMPT_UNKNOWN_PARAMETER")).toBe(true);
  });

  it("inherits bundled warp/core skills automatically and lets factory and worker skills override on name collision", async () => {
    const root = makeTempDir("of-bundled-skills-");
    writeTree(root, {
      "factory.yaml": `
schemaVersion: "0.2.0"
name: "warp-core-consumer"
codeForges:
  - github
repositories:
  - owner: "acme"
    name: "app"
workerDefaults:
  model: "claude-sonnet-4-5"
blueprint:
  extends: "warp/core@^1"
  workers:
    warp/core/task-worker: "local-task-worker"
  params:
    implement:
      computer_use: "never"
`,
      "skills/code-review/SKILL.md": `---
name: "code-review"
---
Factory override for code-review.
`,
      "workers/local-task-worker/worker.md": `---
extends: "warp/core/task-worker@^1"
---
Custom task worker instructions.
`,
      "workers/local-task-worker/skills/ui-verification/SKILL.md": `---
name: "ui-verification"
---
Worker override for ui-verification.
`,
    });

    const compiler = createCompilerService();
    const compiled = await compiler.compile(root);

    const expectedCoreSkills = [
      "pre-work-checks",
      "issue-tracker",
      "code-forge",
      "code-review",
      "ui-verification",
    ];
    for (const skillName of expectedCoreSkills) {
      expect(
        compiled.sharedSkillPaths.some((p) => p.endsWith(`/${skillName}/SKILL.md`)),
      ).toBe(true);
    }

    expect(
      compiled.sharedSkillPaths.some(
        (p) => p.includes("of-bundled-skills-") && p.endsWith("/skills/code-review/SKILL.md"),
      ),
    ).toBe(true);
    expect(
      compiled.sharedSkillPaths.some(
        (p) => p.includes("components/core/skills/code-review/SKILL.md"),
      ),
    ).toBe(false);

    const taskWorker = compiled.workers["local-task-worker"];
    expect(taskWorker).toBeDefined();
    expect(
      taskWorker?.skillPaths.some((p) =>
        p.endsWith("/workers/local-task-worker/skills/ui-verification/SKILL.md"),
      ),
    ).toBe(true);
    expect(
      taskWorker?.skillPaths.some((p) =>
        p.includes("components/core/skills/ui-verification/SKILL.md"),
      ),
    ).toBe(false);
    expect(
      taskWorker?.skillPaths.some((p) =>
        p.includes("components/core/skills/pre-work-checks/SKILL.md"),
      ),
    ).toBe(true);

    const workStage = compiled.blueprint?.stages["work"] as CompiledScopeStage;
    const implStage = workStage.scope.stages["implement"] as CompiledLeafStage;
    expect(implStage.prompt).toContain("do not use computer use to capture proof.");
    expect(implStage.outputFields?.find((f) => f.name === "review_decision")?.allowedValues).toEqual([
      "review",
      "skip",
    ]);
  });
});
