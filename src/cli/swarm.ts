import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { buildBlueprintGraph } from "../api/index.js";
import type {
  BlueprintGraph,
  CompiledBlueprintScope,
  CompiledFactory,
  CompiledOutputField,
  CompiledStage,
  CompiledWorker,
  ForgeAdapter,
  ForgeType,
  GateCheckpoint,
  MergeGateEvaluationResult,
  MergeGatePolicy,
  ResolvedRepoCheckout,
  RunStore,
  WorkerRunRecord,
  WorkItemRecord,
} from "../contracts/index.js";
import { createForgeRegistry, createMergeGateEvaluator } from "../forges/index.js";
import { stageAgyWorkspaceHooks } from "../hooks/index.js";

const execFileAsync = promisify(execFile);

const AGY_HOOK_ENTRY_KEY = "open-factory-hooks";
const AGY_HOOKS_REL_PATH = ".agents/hooks.json";
const FACTORY_HOOKS_REL_DIR = ".factory-hooks";
const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const COMPLETED_TASK_STATUSES = new Set([
  "handed-off",
  "done",
  "completed",
  "merged",
  "closed",
]);

export interface SwarmSubcommandContext {
  readonly cwd: string;
  readonly factoryDir: string;
  readonly stateDir: string;
  readonly jsonMode: boolean;
  readonly binName: "turbo" | "factory";
  readonly store: RunStore;
  readonly compileFactory: () => Promise<CompiledFactory>;
  readonly positionals: readonly string[];
  readonly flags: ReadonlyMap<string, readonly string[]>;
  readonly booleans: ReadonlySet<string>;
  readonly emitStdout: (text: string) => void;
  readonly emitStderr: (text: string) => void;
}

export interface SwarmSubcommandResult {
  readonly exitCode: number;
}

export interface SwarmUiPlan {
  readonly goal: {
    readonly title: string;
    readonly line: string;
  };
  readonly tasks: Readonly<Record<string, string>>;
  readonly threads: readonly {
    readonly id: string;
    readonly title: string;
    readonly goal: string;
    readonly tasks: readonly string[];
  }[];
}

export interface SwarmManifestStageEntry {
  readonly path: string;
  readonly name: string;
  readonly displayName?: string;
  readonly description?: string;
  readonly kind: "leaf" | "scope";
  readonly worker: string;
  readonly workerRole: string;
  readonly model?: string;
  readonly harnessType?: string;
  readonly inputs?: string;
  readonly outputs?: string;
  readonly outputFields?: readonly CompiledOutputField[];
  readonly gates: readonly {
    readonly name: string;
    readonly when?: string;
    readonly prompt: string;
    readonly outputs: string;
  }[];
  readonly transitions: readonly {
    readonly stage: string;
    readonly when?: string;
    readonly unconditional: boolean;
  }[];
}

export interface SwarmBatchTaskEntry {
  readonly taskId: string;
  readonly slug: string;
  readonly title: string;
  readonly taskPath: string;
  readonly relPath: string;
  readonly status: string;
  readonly branch: string;
  readonly blockedBy: readonly string[];
  readonly resolvedBlockers: readonly string[];
  readonly worker: string;
  readonly workItemId: string;
}

export interface SwarmStaleTaskEntry {
  readonly taskId: string;
  readonly relPath: string;
  readonly taskPath: string;
  readonly title: string;
  readonly branch: string;
}

export interface SwarmManifest {
  readonly schemaVersion: "0.2.0";
  readonly mode: "blueprint" | "batch";
  readonly runId: string | null;
  readonly workItemId?: string;
  readonly manifestPath?: string;
  readonly factoryDir: string;
  readonly factoryName: string;
  readonly targetRepo: string;
  readonly repoRoot: string;
  readonly baseBranch: string;
  readonly baseCommit: string;
  readonly preparedAt: string;
  readonly entryStage?: string;
  readonly blueprintGraph?: BlueprintGraph;
  readonly stages?: readonly SwarmManifestStageEntry[];
  readonly workers?: Readonly<
    Record<
      string,
      {
        readonly name: string;
        readonly workerRole: string;
        readonly model?: string;
        readonly harnessType?: string;
        readonly runner?: string;
        readonly skillPaths: readonly string[];
      }
    >
  >;
  readonly stale: readonly SwarmStaleTaskEntry[];
  readonly blocked?: readonly {
    readonly taskId: string;
    readonly relPath: string;
    readonly blockedBy: readonly string[];
    readonly unresolvedBlockers: readonly string[];
  }[];
  readonly tasks: readonly SwarmBatchTaskEntry[];
  readonly planJson?: SwarmUiPlan;
}

interface ParsedIssueFile {
  readonly taskId: string;
  readonly slug: string;
  readonly title: string;
  readonly taskPath: string;
  readonly relPath: string;
  readonly status: string;
  readonly branch: string;
  readonly blockedBy: readonly string[];
  readonly body: string;
}

interface ParsedReviewFinding {
  readonly review?: "standards-and-spec" | "correctness";
  readonly severity: "important" | "pre_existing" | "nit";
  readonly path?: string;
  readonly line?: number;
  readonly message: string;
  readonly status?: "fixed" | "open";
}

interface StagedHookMeta {
  readonly worktreeDir: string;
  readonly hooksPath: string;
  readonly shimDir: string;
  readonly shimScriptPath: string;
  readonly shimConfigPath: string;
  readonly excludePath?: string;
  readonly workItemId: string;
  readonly workerName: string;
  readonly sessionId: string;
  readonly stagedAt: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getFlag(
  flags: ReadonlyMap<string, readonly string[]>,
  name: string,
): string | undefined {
  const values = flags.get(name);
  if (values === undefined || values.length === 0) {
    return undefined;
  }
  return values[values.length - 1];
}

function requireFlag(
  flags: ReadonlyMap<string, readonly string[]>,
  name: string,
): string {
  const value = getFlag(flags, name);
  if (value === undefined || value.trim().length === 0) {
    throw new Error(`Missing required option "--${name}".`);
  }
  return value;
}

function assertAllowedSwarmFlags(
  subcommand: string,
  flags: ReadonlyMap<string, readonly string[]>,
  booleans: ReadonlySet<string>,
  allowedFlags: readonly string[],
  allowedBooleans: readonly string[] = [],
): void {
  const flagSet = new Set(["factory", "state-dir", "repo-path", ...allowedFlags]);
  const boolSet = new Set(["json", "help", ...allowedBooleans]);
  for (const key of flags.keys()) {
    if (!flagSet.has(key)) {
      throw new Error(`Unknown option "--${key}" for "swarm ${subcommand}".`);
    }
  }
  for (const key of booleans) {
    if (!boolSet.has(key)) {
      throw new Error(`Unknown flag "--${key}" for "swarm ${subcommand}".`);
    }
  }
}

async function writeTextAtomic(filePath: string, content: string): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = join(dir, `.tmp-${process.pid}-${randomUUID()}.tmp`);
  try {
    await writeFile(tmpPath, content, "utf8");
    await rename(tmpPath, filePath);
  } catch (error) {
    try {
      await unlink(tmpPath);
    } catch {
    }
    throw error;
  }
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  await writeTextAtomic(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

async function runGit(
  cwd: string,
  args: readonly string[],
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync("git", [...args], {
      cwd,
      maxBuffer: 32 * 1024 * 1024,
    });
    return {
      exitCode: 0,
      stdout: stdout ?? "",
      stderr: stderr ?? "",
    };
  } catch (error) {
    const errObj = error as {
      readonly code?: unknown;
      readonly stdout?: unknown;
      readonly stderr?: unknown;
      readonly message?: unknown;
    };
    return {
      exitCode: typeof errObj.code === "number" ? errObj.code : 1,
      stdout: typeof errObj.stdout === "string" ? errObj.stdout : "",
      stderr:
        typeof errObj.stderr === "string"
          ? errObj.stderr
          : typeof errObj.message === "string"
            ? errObj.message
            : "git command failed",
    };
  }
}

async function runShellCommand(
  command: string,
  cwd: string,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolveRun) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      resolveRun({
        exitCode: 1,
        stdout,
        stderr: err.message,
      });
    });
    child.on("close", (code) => {
      resolveRun({
        exitCode: code ?? 1,
        stdout,
        stderr,
      });
    });
  });
}

async function resolveGitRepoInfo(repoDir: string): Promise<{
  readonly baseBranch: string;
  readonly baseCommit: string;
}> {
  if (!existsSync(repoDir) || !statSync(repoDir).isDirectory()) {
    throw new Error(`Target repository directory does not exist: ${repoDir}`);
  }
  const headRes = await runGit(repoDir, ["rev-parse", "HEAD"]);
  if (headRes.exitCode !== 0) {
    throw new Error(
      `Failed to resolve git HEAD commit in "${repoDir}": ${headRes.stderr.trim() || headRes.stdout.trim()}`,
    );
  }
  const baseCommit = headRes.stdout.trim();
  if (!FULL_SHA_RE.test(baseCommit)) {
    throw new Error(
      `Resolved invalid base commit SHA "${baseCommit}" in "${repoDir}".`,
    );
  }
  const branchRes = await runGit(repoDir, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const rawBranch = branchRes.exitCode === 0 ? branchRes.stdout.trim() : "";
  const baseBranch = rawBranch.length > 0 ? rawBranch : "HEAD";
  return { baseBranch, baseCommit };
}

function toPosix(p: string): string {
  return p.replaceAll("\\", "/");
}

function toSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 48) : "task";
}

function normalizeWordRange(
  raw: string,
  minWords: number,
  maxWords: number,
  padWords: readonly string[],
): string {
  const words = raw
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .filter((w) => w.length > 0);
  const out = [...words];
  let padIdx = 0;
  while (out.length < minWords && padIdx < padWords.length) {
    const candidate = padWords[padIdx];
    padIdx += 1;
    if (candidate !== undefined && candidate.length > 0) {
      out.push(candidate);
    }
  }
  return out.slice(0, maxWords).join(" ");
}

function flattenBlueprintStages(
  factory: CompiledFactory,
): readonly SwarmManifestStageEntry[] {
  if (factory.blueprint === undefined) {
    return [];
  }
  const out: SwarmManifestStageEntry[] = [];
  const visitScope = (scope: CompiledBlueprintScope, prefix: string): void => {
    const seen = new Set<string>();
    const names = [
      ...scope.stageOrder,
      ...Object.keys(scope.stages).filter((name) => !scope.stageOrder.includes(name)),
    ];
    for (const name of names) {
      if (seen.has(name)) {
        continue;
      }
      seen.add(name);
      const stage = scope.stages[name];
      if (stage === undefined) {
        continue;
      }
      const path = prefix.length > 0 ? `${prefix}.${stage.name}` : stage.name;
      const worker = factory.workers[stage.worker];
      out.push({
        path,
        name: stage.name,
        ...(stage.displayName !== undefined ? { displayName: stage.displayName } : {}),
        ...(stage.description !== undefined ? { description: stage.description } : {}),
        kind: stage.kind,
        worker: stage.worker,
        workerRole: worker?.workerRole ?? "custom",
        ...(stage.roleOverride?.model !== undefined
          ? { model: stage.roleOverride.model }
          : worker?.harness?.model !== undefined
            ? { model: worker.harness.model }
            : worker?.model !== undefined
              ? { model: worker.model }
              : {}),
        ...(worker?.harness?.type !== undefined
          ? { harnessType: worker.harness.type }
          : {}),
        ...(stage.inputs !== undefined ? { inputs: stage.inputs } : {}),
        ...(stage.outputs !== undefined ? { outputs: stage.outputs } : {}),
        ...(stage.outputFields !== undefined
          ? { outputFields: stage.outputFields }
          : {}),
        gates: stage.gates.map((g) => ({
          name: g.name,
          ...(g.when !== undefined ? { when: g.when } : {}),
          prompt: g.prompt,
          outputs: g.outputs,
        })),
        transitions: stage.to.map((edge) => ({
          stage: edge.stage,
          ...(edge.when !== undefined ? { when: edge.when } : {}),
          unconditional: edge.unconditional,
        })),
      });
      if (stage.kind === "scope") {
        visitScope(stage.scope, path);
      }
    }
  };
  visitScope(factory.blueprint, "");
  return out;
}

function locateStageByPath(
  blueprint: CompiledBlueprintScope | undefined,
  stagePath: string,
): { readonly path: string; readonly stage: CompiledStage } | undefined {
  if (blueprint === undefined) {
    return undefined;
  }
  const normalized = stagePath.trim();
  if (normalized.length === 0) {
    return undefined;
  }
  const segments = normalized
    .split(/[./]/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  if (segments.length > 1) {
    let scope: CompiledBlueprintScope = blueprint;
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i];
      if (seg === undefined) {
        return undefined;
      }
      const found = scope.stages[seg];
      if (found === undefined) {
        break;
      }
      if (i === segments.length - 1) {
        return { path: segments.join("."), stage: found };
      }
      if (found.kind !== "scope") {
        break;
      }
      scope = found.scope;
    }
  }

  const targetName = segments[segments.length - 1] ?? normalized;
  const searchScope = (
    scope: CompiledBlueprintScope,
    prefix: string,
  ): { readonly path: string; readonly stage: CompiledStage } | undefined => {
    const direct = scope.stages[targetName];
    if (direct !== undefined) {
      return {
        path: prefix.length > 0 ? `${prefix}.${direct.name}` : direct.name,
        stage: direct,
      };
    }
    for (const stage of Object.values(scope.stages)) {
      if (stage.kind === "scope") {
        const nextPrefix = prefix.length > 0 ? `${prefix}.${stage.name}` : stage.name;
        const nested = searchScope(stage.scope, nextPrefix);
        if (nested !== undefined) {
          return nested;
        }
      }
    }
    return undefined;
  };
  return searchScope(blueprint, "");
}

function buildBlueprintPlanJson(params: {
  readonly titleInput: string;
  readonly prompt: string;
  readonly factory: CompiledFactory;
  readonly stages: readonly SwarmManifestStageEntry[];
  readonly entryStage?: string;
}): SwarmUiPlan {
  const goalTitle = normalizeWordRange(params.titleInput, 4, 8, [
    "Execute",
    "factory",
    "blueprint",
    "swarm",
  ]);
  const goalLine = normalizeWordRange(
    "Coordinate blueprint stages, worker checks, and deterministic handoff.",
    4,
    12,
    ["workflow"],
  );

  const leafStages = params.stages.filter((s) => s.kind === "leaf");
  const candidateStages =
    params.entryStage !== undefined
      ? leafStages.filter(
          (s) =>
            s.name === params.entryStage ||
            s.path === params.entryStage ||
            s.path.startsWith(`${params.entryStage}.`),
        )
      : leafStages;
  const activeStages = candidateStages.length > 0 ? candidateStages : leafStages;

  const tasks: Record<string, string> = {};
  if (activeStages.length === 0) {
    tasks[params.factory.foremanWorker] = "Execute request and verify handoff";
    return {
      goal: { title: goalTitle, line: goalLine },
      tasks,
      threads: [
        {
          id: "t-execute",
          title: "Deliver requested change",
          goal: "Complete the factory task and verify output quality.",
          tasks: [params.factory.foremanWorker],
        },
      ],
    };
  }

  for (const stage of activeStages) {
    const taskKey = toSlug(stage.name);
    const summary = normalizeWordRange(
      stage.description ?? `${stage.displayName ?? stage.name} stage`,
      2,
      8,
      ["stage", "execution"],
    );
    tasks[taskKey] = summary;
  }

  const discoveryKeys: string[] = [];
  const buildKeys: string[] = [];
  const reviewKeys: string[] = [];
  const otherKeys: string[] = [];

  for (const stage of activeStages) {
    const key = toSlug(stage.name);
    if (
      stage.name === "research" ||
      stage.name === "triage" ||
      stage.name === "spec" ||
      stage.workerRole === "triage" ||
      stage.workerRole === "spec"
    ) {
      discoveryKeys.push(key);
    } else if (
      stage.name === "implement" ||
      stage.name === "security-check" ||
      stage.workerRole === "implement"
    ) {
      buildKeys.push(key);
    } else if (
      stage.name === "review" ||
      stage.workerRole === "review" ||
      stage.workerRole === "verify"
    ) {
      reviewKeys.push(key);
    } else {
      otherKeys.push(key);
    }
  }

  const threads: Array<{
    readonly id: string;
    readonly title: string;
    readonly goal: string;
    readonly tasks: readonly string[];
  }> = [];

  if (discoveryKeys.length > 0) {
    threads.push({
      id: "t-discovery",
      title: "Triage and scope definition",
      goal: "Investigate requirements and lock implementation approach.",
      tasks: discoveryKeys,
    });
  }
  if (buildKeys.length > 0) {
    threads.push({
      id: "t-build",
      title: "Implementation and security checks",
      goal: "Deliver verified code changes inside isolated worktrees.",
      tasks: buildKeys,
    });
  }
  if (reviewKeys.length > 0) {
    threads.push({
      id: "t-review",
      title: "Independent review and handoff",
      goal: "Validate diffs against standards before local branch handoff.",
      tasks: reviewKeys,
    });
  }
  if (otherKeys.length > 0) {
    threads.push({
      id: "t-verify",
      title: "Additional verification tasks",
      goal: "Complete remaining blueprint checks cleanly.",
      tasks: otherKeys,
    });
  }

  const cappedThreads = threads.slice(0, 6);
  if (cappedThreads.length === 0) {
    const allKeys = Object.keys(tasks);
    cappedThreads.push({
      id: "t-workflow",
      title: "Blueprint workflow execution",
      goal: "Execute compiled factory blueprint stages.",
      tasks: allKeys,
    });
  }

  return {
    goal: {
      title: goalTitle,
      line: goalLine,
    },
    tasks,
    threads: cappedThreads,
  };
}

function collectScratchIssueFiles(targetRepo: string): readonly string[] {
  const scratchRoot = join(targetRepo, ".scratch");
  if (!existsSync(scratchRoot)) {
    return [];
  }
  const files: string[] = [];
  const walk = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (
        entry.isFile() &&
        entry.name.endsWith(".md") &&
        toPosix(dir).split("/").pop() === "issues"
      ) {
        files.push(fullPath);
      }
    }
  };
  walk(scratchRoot);
  return files;
}

function parseIssueFile(
  targetRepo: string,
  filePath: string,
  rawText: string,
): ParsedIssueFile {
  const relPath = toPosix(relative(targetRepo, filePath));
  const stem = relPath.split("/").pop()?.replace(/\.md$/i, "") ?? "task";
  const featureMatch = /^\.scratch\/([^/]+)\/issues\//.exec(relPath);
  const feature = featureMatch?.[1];
  const taskId = feature !== undefined ? `${feature}/${stem}` : stem;
  const slug = toSlug(stem);

  const headingMatch = /^#\s+(.+)$/m.exec(rawText);
  const title = headingMatch?.[1]?.trim() || stem;

  const statusMatch = /^\*\*Status:\*\*\s*(.+)$/im.exec(rawText);
  const status = (statusMatch?.[1] ?? "").trim().toLowerCase();

  const branchMatch = /^\*\*Branch:\*\*\s*(.+)$/im.exec(rawText);
  const rawBranch = branchMatch?.[1]?.trim();
  const branch =
    rawBranch !== undefined && rawBranch.length > 0 && rawBranch.toLowerCase() !== "none"
      ? rawBranch
      : `swarm/${slug}`;

  const blockedByMatch = /^\*\*Blocked-By:\*\*\s*(.+)$/im.exec(rawText);
  const rawBlockedBy = (blockedByMatch?.[1] ?? "").trim();
  const blockedBy =
    rawBlockedBy.length === 0 ||
    rawBlockedBy.toLowerCase() === "none" ||
    rawBlockedBy.toLowerCase() === "n/a" ||
    rawBlockedBy === "-"
      ? []
      : rawBlockedBy
          .split(/[,\s]+/)
          .map((item) => item.trim().replace(/^`|`$/g, ""))
          .filter((item) => item.length > 0 && item.toLowerCase() !== "none");

  return {
    taskId,
    slug,
    title,
    taskPath: filePath,
    relPath,
    status,
    branch,
    blockedBy,
    body: rawText,
  };
}

function buildBatchPlanJson(params: {
  readonly titleInput?: string;
  readonly tasks: readonly SwarmBatchTaskEntry[];
}): SwarmUiPlan {
  const defaultTitle = `Execute ${String(params.tasks.length)} ready factory swarm tasks`;
  const goalTitle = normalizeWordRange(
    params.titleInput ?? defaultTitle,
    4,
    8,
    ["Execute", "factory", "swarm", "tasks"],
  );
  const goalLine = normalizeWordRange(
    "Implement ready tasks in isolated worktrees with independent review and handoff.",
    4,
    12,
    ["safely"],
  );

  const taskMap: Record<string, string> = {};
  const implKeys: string[] = [];
  for (const task of params.tasks) {
    const workerKey = `impl-${task.slug}`.slice(0, 24);
    taskMap[workerKey] = normalizeWordRange(task.title, 2, 7, ["task"]);
    implKeys.push(workerKey);
  }
  taskMap["reviewer"] = "Review worktree diffs and emit findings";

  const threads: Array<{
    readonly id: string;
    readonly title: string;
    readonly goal: string;
    readonly tasks: readonly string[];
  }> = [];

  if (params.tasks.length <= 5) {
    for (let i = 0; i < params.tasks.length; i += 1) {
      const task = params.tasks[i]!;
      const implKey = implKeys[i]!;
      threads.push({
        id: `t-${task.slug}`,
        title: normalizeWordRange(task.title, 2, 6, ["Deliver", "task"]),
        goal: `Deliver verified changes on ${task.branch}.`,
        tasks: i === 0 ? [implKey, "reviewer"] : [implKey],
      });
    }
  } else {
    const maxImplThreads = 5;
    const chunkSize = Math.ceil(implKeys.length / maxImplThreads);
    for (let i = 0; i < implKeys.length; i += chunkSize) {
      const chunk = implKeys.slice(i, i + chunkSize);
      const batchIdx = Math.floor(i / chunkSize) + 1;
      threads.push({
        id: `t-batch-${String(batchIdx)}`,
        title: `Deliver task batch ${String(batchIdx)}`,
        goal: "Complete parallel task implementations cleanly.",
        tasks: chunk,
      });
    }
    threads.push({
      id: "t-review",
      title: "Independent diff review",
      goal: "Verify all task diffs and emit review findings.",
      tasks: ["reviewer"],
    });
  }

  return {
    goal: {
      title: goalTitle,
      line: goalLine,
    },
    tasks: taskMap,
    threads: threads.slice(0, 6),
  };
}

function resolveGitExcludePathForWorktree(worktreeDir: string): string | undefined {
  const dotGitPath = join(worktreeDir, ".git");
  if (!existsSync(dotGitPath)) {
    return undefined;
  }
  const st = statSync(dotGitPath);
  if (st.isDirectory()) {
    return join(dotGitPath, "info", "exclude");
  }
  if (st.isFile()) {
    const content = readFileSync(dotGitPath, "utf8");
    const match = /^gitdir:\s*(.+)$/m.exec(content);
    if (!match?.[1]) {
      return undefined;
    }
    const rawGitDir = match[1].trim();
    const gitDir = isAbsolute(rawGitDir)
      ? rawGitDir
      : resolve(worktreeDir, rawGitDir);
    const commonDirFile = join(gitDir, "commondir");
    let commonDir = gitDir;
    if (existsSync(commonDirFile)) {
      const rawCommon = readFileSync(commonDirFile, "utf8").trim();
      if (rawCommon.length > 0) {
        commonDir = isAbsolute(rawCommon) ? rawCommon : resolve(gitDir, rawCommon);
      }
    }
    return join(commonDir, "info", "exclude");
  }
  return undefined;
}

async function unstageSwarmWorktreeHooks(
  worktreeDir: string,
  stateDir: string,
): Promise<{
  readonly removedHookEntry: boolean;
  readonly removedFactoryHooksDir: boolean;
  readonly cleanedExclude: boolean;
}> {
  let removedHookEntry = false;
  const agentsDir = join(worktreeDir, ".agents");
  const hooksPath = join(agentsDir, "hooks.json");

  if (existsSync(hooksPath)) {
    try {
      const raw = await readFile(hooksPath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (isPlainObject(parsed) && Object.prototype.hasOwnProperty.call(parsed, AGY_HOOK_ENTRY_KEY)) {
        const copy: Record<string, unknown> = { ...parsed };
        delete copy[AGY_HOOK_ENTRY_KEY];
        removedHookEntry = true;
        if (Object.keys(copy).length === 0) {
          rmSync(hooksPath, { force: true });
        } else {
          await writeJsonAtomic(hooksPath, copy);
        }
      }
    } catch {
      rmSync(hooksPath, { force: true });
      removedHookEntry = true;
    }
  }

  if (existsSync(agentsDir) && readdirSync(agentsDir).length === 0) {
    rmSync(agentsDir, { recursive: true, force: true });
  }

  const factoryHooksDir = join(worktreeDir, FACTORY_HOOKS_REL_DIR);
  let removedFactoryHooksDir = false;
  if (existsSync(factoryHooksDir)) {
    rmSync(factoryHooksDir, { recursive: true, force: true });
    removedFactoryHooksDir = true;
  }

  const hooksStillExists = existsSync(hooksPath);
  const excludePath = resolveGitExcludePathForWorktree(worktreeDir);
  let cleanedExclude = false;
  if (excludePath !== undefined && existsSync(excludePath)) {
    const current = await readFile(excludePath, "utf8");
    const lines = current.split(/\r?\n/);
    const filtered = lines.filter((line) => {
      const trimmed = line.trim();
      if (trimmed.length === 0) {
        return false;
      }
      if (trimmed === FACTORY_HOOKS_REL_DIR) {
        return false;
      }
      if (trimmed === AGY_HOOKS_REL_PATH && !hooksStillExists) {
        return false;
      }
      return true;
    });
    if (filtered.length !== lines.filter((l) => l.trim().length > 0).length) {
      cleanedExclude = true;
      const nextText = filtered.length > 0 ? `${filtered.join("\n")}\n` : "";
      await writeTextAtomic(excludePath, nextText);
    }
  }

  const hooksMetaRoot = join(stateDir, "swarm-hooks");
  const worktreeHash = createHash("sha256")
    .update(resolve(worktreeDir))
    .digest("hex")
    .slice(0, 16);
  const metaPath = join(hooksMetaRoot, `${worktreeHash}.meta.json`);
  const shimDir = join(hooksMetaRoot, worktreeHash);
  if (existsSync(metaPath)) {
    rmSync(metaPath, { force: true });
  }
  if (existsSync(shimDir)) {
    rmSync(shimDir, { recursive: true, force: true });
  }

  return {
    removedHookEntry,
    removedFactoryHooksDir,
    cleanedExclude,
  };
}

function parseReviewFindingsFile(rawText: string): {
  readonly findings: readonly ParsedReviewFinding[];
  readonly unfixedImportant: readonly ParsedReviewFinding[];
} {
  const regex = /<review-findings>([\s\S]*?)<\/review-findings>/g;
  let match: RegExpExecArray | null;
  let lastBlock: string | undefined;
  while ((match = regex.exec(rawText)) !== null) {
    lastBlock = match[1];
  }
  if (lastBlock === undefined) {
    throw new Error("Review file does not contain a <review-findings>...</review-findings> block.");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(lastBlock.trim());
  } catch (error) {
    throw new Error(
      `Malformed JSON inside <review-findings>: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (!isPlainObject(parsed) || !Array.isArray(parsed["findings"])) {
    throw new Error('<review-findings> JSON must be an object with a "findings" array.');
  }

  const findings: ParsedReviewFinding[] = [];
  for (let i = 0; i < parsed["findings"].length; i += 1) {
    const entry = parsed["findings"][i];
    if (!isPlainObject(entry)) {
      throw new Error(`Finding at index ${String(i)} must be an object.`);
    }
    const severity = entry["severity"];
    if (
      severity !== "important" &&
      severity !== "pre_existing" &&
      severity !== "nit"
    ) {
      throw new Error(
        `Finding at index ${String(i)} has invalid severity "${String(severity)}".`,
      );
    }
    const message = entry["message"];
    if (typeof message !== "string" || message.trim().length === 0) {
      throw new Error(`Finding at index ${String(i)} must have a non-empty string "message".`);
    }
    const review = entry["review"];
    if (
      review !== undefined &&
      review !== "standards-and-spec" &&
      review !== "correctness"
    ) {
      throw new Error(
        `Finding at index ${String(i)} has invalid review "${String(review)}".`,
      );
    }
    const status = entry["status"];
    if (status !== undefined && status !== "fixed" && status !== "open") {
      throw new Error(
        `Finding at index ${String(i)} has invalid status "${String(status)}".`,
      );
    }
    const pathVal = entry["path"];
    if (pathVal !== undefined && typeof pathVal !== "string") {
      throw new Error(`Finding at index ${String(i)} "path" must be a string.`);
    }
    const lineVal = entry["line"];
    if (
      lineVal !== undefined &&
      (typeof lineVal !== "number" || !Number.isInteger(lineVal) || lineVal < 1)
    ) {
      throw new Error(`Finding at index ${String(i)} "line" must be a positive integer.`);
    }

    findings.push({
      ...(review !== undefined ? { review } : {}),
      severity,
      ...(pathVal !== undefined ? { path: pathVal } : {}),
      ...(lineVal !== undefined ? { line: lineVal } : {}),
      message: message.trim(),
      ...(status !== undefined ? { status } : {}),
    });
  }

  const unfixedImportant = findings.filter(
    (f) => f.severity === "important" && f.status !== "fixed",
  );
  return { findings, unfixedImportant };
}

function parseNumstatSummary(stdout: string): {
  readonly changedFiles: readonly string[];
  readonly changedLines: number;
} {
  const changedFiles: string[] = [];
  let changedLines = 0;
  for (const line of stdout.split(/\r?\n/)) {
    if (line.trim().length === 0) {
      continue;
    }
    const parts = line.split("\t");
    if (parts.length < 3) {
      continue;
    }
    const added = Number.parseInt(parts[0] ?? "0", 10);
    const deleted = Number.parseInt(parts[1] ?? "0", 10);
    const file = toPosix(parts.slice(2).join("\t").trim());
    if (file.length > 0) {
      changedFiles.push(file);
    }
    if (Number.isFinite(added) && added > 0) {
      changedLines += added;
    }
    if (Number.isFinite(deleted) && deleted > 0) {
      changedLines += deleted;
    }
  }
  return { changedFiles, changedLines };
}

async function evaluateLocalMergeGate(params: {
  readonly policy: MergeGatePolicy;
  readonly baseBranch: string;
  readonly headBranch: string;
  readonly baseCommit: string;
  readonly headSha: string;
  readonly changedFiles: readonly string[];
  readonly changedLines: number;
  readonly verifyPassed: boolean;
}): Promise<MergeGateEvaluationResult> {
  const forge: ForgeType = "github";
  const fakeAdapter: ForgeAdapter = {
    forge,
    async pushBranch() {
      return { pushed: false, commitSha: params.headSha };
    },
    async openOrUpdatePullRequest() {
      throw new Error("openOrUpdatePullRequest is unused during local evaluation");
    },
    async getPullRequest(_repo, prNumber) {
      return {
        id: prNumber,
        number: prNumber,
        url: "local://handoff",
        title: `Local handoff ${params.headBranch}`,
        state: "open",
        headBranch: params.headBranch,
        baseBranch: params.baseBranch,
        headSha: params.headSha,
        mergeable: true,
        checksStatus: params.verifyPassed ? "passing" : "failing",
      };
    },
    async getBranchHealth(_repo, branch) {
      return { branch, headSha: params.baseCommit, status: "passing" };
    },
    async mergePullRequest() {
      return { merged: false };
    },
    async postComment() {
      return { commentId: "local" };
    },
  };

  const registry = createForgeRegistry({
    adapters: [fakeAdapter],
  });
  const evaluator = createMergeGateEvaluator({
    forgeRegistry: registry,
    diffProvider: async () => ({
      changedFiles: params.changedFiles,
      changedLines: params.changedLines,
    }),
  });

  return evaluator.evaluateAndMaybeMerge({
    policy: params.policy,
    repo: {
      forge,
      owner: "local",
      repo: "swarm",
    },
    prNumber: 1,
    executeMerge: false,
  });
}

function validateStageOutputs(params: {
  readonly outputFields: readonly CompiledOutputField[] | undefined;
  readonly outputs: Readonly<Record<string, unknown>> | undefined;
}): readonly string[] {
  const fields = params.outputFields;
  if (fields === undefined || fields.length === 0) {
    return [];
  }
  const errors: string[] = [];
  const outputs = params.outputs;

  for (const field of fields) {
    const rawValue =
      outputs !== undefined && Object.prototype.hasOwnProperty.call(outputs, field.name)
        ? outputs[field.name]
        : undefined;
    const isPresent =
      rawValue !== undefined &&
      rawValue !== null &&
      (typeof rawValue !== "string" || rawValue.trim().length > 0);

    if (field.required && !isPresent) {
      errors.push(`Missing required output field "${field.name}"`);
      continue;
    }

    if (
      isPresent &&
      field.allowedValues !== undefined &&
      field.allowedValues.length > 0
    ) {
      const stringValue =
        typeof rawValue === "string"
          ? rawValue.trim()
          : typeof rawValue === "boolean" || typeof rawValue === "number"
            ? String(rawValue)
            : undefined;
      if (
        stringValue === undefined ||
        !field.allowedValues.includes(stringValue)
      ) {
        errors.push(
          `Output field "${field.name}" value ${JSON.stringify(rawValue)} is not in allowed values [${field.allowedValues.join(", ")}]`,
        );
      }
    }
  }
  return errors;
}

async function updateScratchStatus(
  taskPath: string,
  nextStatus: "handed-off" | "ready-for-human",
): Promise<boolean> {
  if (!existsSync(taskPath)) {
    return false;
  }
  const raw = await readFile(taskPath, "utf8");
  const replaced = /^\*\*Status:\*\*.*$/im.test(raw)
    ? raw.replace(/^\*\*Status:\*\*.*$/im, `**Status:** ${nextStatus}`)
    : `${raw.trimEnd()}\n\n**Status:** ${nextStatus}\n`;
  await writeTextAtomic(taskPath, replaced);
  return true;
}

function buildPreparedReposForWorktree(
  factory: CompiledFactory,
  worktreeDir: string,
): readonly ResolvedRepoCheckout[] {
  const checkouts: ResolvedRepoCheckout[] = [];
  for (const repo of factory.repositories) {
    if (repo.deferred) {
      continue;
    }
    const hasHooks = factory.hooks.some(
      (h) =>
        h.repository !== undefined &&
        h.repository.owner === repo.owner &&
        h.repository.name === repo.name &&
        existsSync(join(worktreeDir, h.path)),
    );
    const checkoutPath =
      hasHooks || repo.localPath === undefined ? worktreeDir : repo.localPath;
    checkouts.push({
      attachment: repo,
      checkoutPath,
      branch: repo.defaultBranch ?? "main",
      commitSha: "0".repeat(40),
    });
  }
  return checkouts;
}

function resolveSwarmWorker(
  factory: CompiledFactory,
  requestedWorker?: string,
): CompiledWorker {
  const candidates = [
    requestedWorker,
    "task-worker",
    factory.blueprint?.worker,
    factory.foremanWorker,
  ];
  for (const name of candidates) {
    if (name !== undefined && factory.workers[name] !== undefined) {
      return factory.workers[name]!;
    }
  }
  if (requestedWorker !== undefined) {
    throw new Error(
      `Worker "${requestedWorker}" not found in factory "${factory.name}".`,
    );
  }
  throw new Error(`No suitable worker found in factory "${factory.name}".`);
}

/**
 * Formats usage text for `turbo swarm` and its subcommands.
 */
export function buildSwarmHelpText(
  binName: "turbo" | "factory",
  subcommand?: string,
): string {
  if (subcommand === "prepare") {
    return [
      `Usage: ${binName} swarm prepare [<factoryDir>] [options]`,
      "",
      "Options:",
      "  --prompt <text>       Blueprint Prompt Mode: create a WorkItem and plan from factory Blueprint",
      "  --title <text>        Optional title override for WorkItem and plan.json goal",
      "  --entry-stage <name>  Entry stage for Blueprint Prompt Mode",
      "  --target-repo <dir>   Target git repository directory (default: <factoryDir>)",
      "  --plan-out <path>     Write Swarm UI plan.json atomically to <path>",
      "  --state-dir <dir>     Runtime state directory (default: <factoryDir>/.factory-state)",
      "  --factory <dir>       Factory root directory (default: .)",
      "  --json                Emit machine-readable JSON",
    ].join("\n");
  }
  if (subcommand === "stage-hooks") {
    return [
      `Usage: ${binName} swarm stage-hooks --worktree <dir> [options]`,
      "",
      "Options:",
      "  --worktree <dir>      Target worktree directory to stage .agents/hooks.json into",
      "  --manifest <path>     Optional swarm manifest.json path",
      "  --task <taskId>       Optional batch taskId inside manifest",
      "  --work-item <id>      Optional work item ID",
      "  --worker <name>       Worker whose hooks/MCP policy should be staged",
      "  --factory <dir>       Factory root directory (default: .)",
      "  --state-dir <dir>     Runtime state directory",
      "  --json                Emit machine-readable JSON",
    ].join("\n");
  }
  if (subcommand === "check-stage") {
    return [
      `Usage: ${binName} swarm check-stage --stage <stagePath> [options]`,
      "",
      "Options:",
      "  --stage <stagePath>   Stage name or dotted path (e.g. triage, work.implement)",
      "  --outputs <json>      JSON object of stage outputs",
      "  --outputs-file <path> Path to JSON file of stage outputs",
      "  --next-stage <target> Next transition target stage (or end)",
      "  --worktree <dir>      Worktree cwd for --verify-cmd",
      "  --work-item <id>      Optional work item ID to append stage_checked event",
      "  --verify-cmd <cmd>    Optional verification command to run inside --worktree",
      "  --factory <dir>       Factory root directory (default: .)",
      "  --state-dir <dir>     Runtime state directory",
      "  --json                Emit machine-readable JSON",
    ].join("\n");
  }
  if (subcommand === "handoff") {
    return [
      `Usage: ${binName} swarm handoff --worktree <dir> [options]`,
      "",
      "Options:",
      "  --worktree <dir>      Implementer worktree directory",
      "  --manifest <path>     Optional swarm manifest.json path",
      "  --task <taskId>       Optional batch taskId inside manifest",
      "  --work-item <id>      Optional work item ID",
      "  --branch <name>       Target local handoff branch name",
      "  --base-commit <sha>   40-char base commit SHA",
      "  --review-file <path>  Path to review artifact containing <review-findings> JSON",
      "  --fix-rounds <n>      Number of warm fix rounds performed (default: 0)",
      "  --verify-cmd <cmd>    Optional verification command to run inside --worktree",
      "  --target-repo <dir>   Target git repository directory",
      "  --factory <dir>       Factory root directory (default: .)",
      "  --state-dir <dir>     Runtime state directory",
      "  --json                Emit machine-readable JSON",
    ].join("\n");
  }
  return [
    `Usage: ${binName} swarm <subcommand> [options]`,
    "",
    "Subcommands:",
    "  prepare [<factoryDir>]  Prepare a Blueprint or .scratch batch run and optional Swarm UI plan.json",
    "  stage-hooks             Stage fail-closed .agents/hooks.json into an isolated worktree",
    "  check-stage             Validate Blueprint stage outputs, transitions, and optional verify command",
    "  handoff                 Unstage hooks, verify clean commits/review/diff, and sync local handoff branch",
  ].join("\n");
}

/**
 * Executes `turbo swarm <prepare|stage-hooks|check-stage|handoff>` subcommands.
 */
export async function runSwarmCli(
  ctx: SwarmSubcommandContext,
): Promise<SwarmSubcommandResult> {
  const subcommand = ctx.positionals[0];

  if (ctx.booleans.has("help") || subcommand === undefined) {
    ctx.emitStdout(buildSwarmHelpText(ctx.binName, subcommand));
    return {
      exitCode: subcommand === undefined && !ctx.booleans.has("help") ? 1 : 0,
    };
  }

  switch (subcommand) {
    case "prepare": {
      assertAllowedSwarmFlags(
        "prepare",
        ctx.flags,
        ctx.booleans,
        ["prompt", "title", "entry-stage", "target-repo", "plan-out"],
      );
      if (ctx.positionals.length > 2) {
        throw new Error(
          `Unexpected positional arguments for "swarm prepare": ${ctx.positionals.slice(2).join(" ")}`,
        );
      }

      const factory = await ctx.compileFactory();
      const rawTargetRepo = getFlag(ctx.flags, "target-repo");
      const targetRepo = resolve(
        ctx.cwd,
        rawTargetRepo ?? ctx.factoryDir,
      );
      const { baseBranch, baseCommit } = await resolveGitRepoInfo(targetRepo);
      const prompt = getFlag(ctx.flags, "prompt");
      const titleInput = getFlag(ctx.flags, "title");
      const entryStageFlag = getFlag(ctx.flags, "entry-stage");
      const planOutRaw = getFlag(ctx.flags, "plan-out");
      const planOutPath =
        planOutRaw !== undefined ? resolve(ctx.cwd, planOutRaw) : undefined;
      const preparedAt = new Date().toISOString();

      const workersSummary: Record<
        string,
        {
          readonly name: string;
          readonly workerRole: string;
          readonly model?: string;
          readonly harnessType?: string;
          readonly runner?: string;
          readonly skillPaths: readonly string[];
        }
      > = {};
      for (const [name, w] of Object.entries(factory.workers)) {
        const effectiveModel = w.harness?.model ?? w.model;
        workersSummary[name] = {
          name: w.name,
          workerRole: w.workerRole,
          ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
          ...(w.harness?.type !== undefined ? { harnessType: w.harness.type } : {}),
          ...(w.runner !== undefined ? { runner: w.runner } : {}),
          skillPaths: w.skillPaths,
        };
      }

      if (prompt !== undefined) {
        const trimmedPrompt = prompt.trim();
        if (trimmedPrompt.length === 0) {
          throw new Error('Option "--prompt" must not be empty.');
        }

        let resolvedEntryPath: string | undefined;
        let entryWorkerName = factory.foremanWorker;
        if (entryStageFlag !== undefined) {
          const located = locateStageByPath(factory.blueprint, entryStageFlag);
          if (located === undefined) {
            throw new Error(
              `Entry stage "${entryStageFlag}" not found in factory "${factory.name}" blueprint.`,
            );
          }
          resolvedEntryPath = located.path;
          entryWorkerName = located.stage.worker;
        }

        const workItemId = randomUUID();
        const workItemTitle =
          titleInput?.trim() && titleInput.trim().length > 0
            ? titleInput.trim()
            : trimmedPrompt.slice(0, 80);

        await ctx.store.createWorkItem({
          id: workItemId,
          factoryName: factory.name,
          title: workItemTitle,
          prompt: trimmedPrompt,
          status: "running",
          entryType: resolvedEntryPath !== undefined ? "stage" : "foreman",
          entryTarget: resolvedEntryPath ?? factory.foremanWorker,
          ...(resolvedEntryPath !== undefined
            ? { currentStage: resolvedEntryPath }
            : {}),
          activeWorker: entryWorkerName,
          context: {
            mode: "swarm-blueprint",
            targetRepo,
            baseBranch,
            baseCommit,
            ...(resolvedEntryPath !== undefined
              ? { entryStage: resolvedEntryPath }
              : {}),
          },
          artifacts: [],
        });

        const blueprintGraph = buildBlueprintGraph(factory);
        const stages = flattenBlueprintStages(factory);
        const planJson = buildBlueprintPlanJson({
          titleInput: titleInput ?? trimmedPrompt,
          prompt: trimmedPrompt,
          factory,
          stages,
          entryStage: resolvedEntryPath,
        });
        const manifestPath = join(ctx.stateDir, "swarm", workItemId, "manifest.json");

        const manifest: SwarmManifest = {
          schemaVersion: "0.2.0",
          mode: "blueprint",
          runId: workItemId,
          workItemId,
          manifestPath,
          factoryDir: ctx.factoryDir,
          factoryName: factory.name,
          targetRepo,
          repoRoot: targetRepo,
          baseBranch,
          baseCommit,
          preparedAt,
          ...(resolvedEntryPath !== undefined
            ? { entryStage: resolvedEntryPath }
            : {}),
          blueprintGraph,
          stages,
          workers: workersSummary,
          stale: [],
          tasks: [],
          planJson,
        };

        await writeJsonAtomic(manifestPath, manifest);
        if (planOutPath !== undefined) {
          await writeJsonAtomic(planOutPath, planJson);
        }

        if (ctx.jsonMode) {
          ctx.emitStdout(JSON.stringify(manifest, null, 2));
        } else {
          ctx.emitStdout(
            [
              `Prepared Blueprint swarm run ${workItemId} (${factory.name})`,
              `Manifest: ${manifestPath}`,
              `Stages: ${String(stages.length)} Base: ${baseBranch}@${baseCommit.slice(0, 8)}`,
              ...(planOutPath !== undefined ? [`Plan: ${planOutPath}`] : []),
            ].join("\n"),
          );
        }
        return { exitCode: 0 };
      }

      const issueFiles = collectScratchIssueFiles(targetRepo);
      const parsedIssues: ParsedIssueFile[] = [];
      for (const filePath of issueFiles) {
        const rawText = await readFile(filePath, "utf8");
        parsedIssues.push(parseIssueFile(targetRepo, filePath, rawText));
      }

      const issueByRef = new Map<string, ParsedIssueFile>();
      for (const issue of parsedIssues) {
        issueByRef.set(issue.taskId, issue);
        issueByRef.set(issue.relPath, issue);
        issueByRef.set(issue.slug, issue);
        const fileName = issue.relPath.split("/").pop();
        if (fileName !== undefined) {
          issueByRef.set(fileName, issue);
          issueByRef.set(fileName.replace(/\.md$/i, ""), issue);
        }
      }

      const stale: SwarmStaleTaskEntry[] = [];
      const blocked: Array<{
        readonly taskId: string;
        readonly relPath: string;
        readonly blockedBy: readonly string[];
        readonly unresolvedBlockers: readonly string[];
      }> = [];
      const readyParsed: Array<{
        readonly issue: ParsedIssueFile;
        readonly resolvedBlockers: readonly string[];
      }> = [];

      for (const issue of parsedIssues) {
        if (issue.status === "in-progress") {
          stale.push({
            taskId: issue.taskId,
            relPath: issue.relPath,
            taskPath: issue.taskPath,
            title: issue.title,
            branch: issue.branch,
          });
          continue;
        }
        if (issue.status !== "ready-for-agent") {
          continue;
        }
        const unresolved: string[] = [];
        const resolvedBlockers: string[] = [];
        for (const blockerRef of issue.blockedBy) {
          const target = issueByRef.get(blockerRef);
          if (target !== undefined && COMPLETED_TASK_STATUSES.has(target.status)) {
            resolvedBlockers.push(target.taskId);
          } else {
            unresolved.push(target?.taskId ?? blockerRef);
          }
        }
        if (unresolved.length > 0) {
          blocked.push({
            taskId: issue.taskId,
            relPath: issue.relPath,
            blockedBy: issue.blockedBy,
            unresolvedBlockers: unresolved,
          });
          continue;
        }
        readyParsed.push({ issue, resolvedBlockers });
      }

      if (readyParsed.length === 0) {
        const emptyManifest: SwarmManifest = {
          schemaVersion: "0.2.0",
          mode: "batch",
          runId: null,
          factoryDir: ctx.factoryDir,
          factoryName: factory.name,
          targetRepo,
          repoRoot: targetRepo,
          baseBranch,
          baseCommit,
          preparedAt,
          stale,
          ...(blocked.length > 0 ? { blocked } : {}),
          tasks: [],
        };
        if (ctx.jsonMode) {
          ctx.emitStdout(JSON.stringify(emptyManifest, null, 2));
        } else {
          ctx.emitStdout(
            `No ready tasks found in ${targetRepo} (stale=${String(stale.length)}, blocked=${String(blocked.length)}).`,
          );
        }
        return { exitCode: 0 };
      }

      const runId = randomUUID();
      const defaultWorker = resolveSwarmWorker(factory, undefined);
      const tasks: SwarmBatchTaskEntry[] = [];

      for (const item of readyParsed) {
        const workItemId = randomUUID();
        await ctx.store.createWorkItem({
          id: workItemId,
          factoryName: factory.name,
          title: item.issue.title,
          prompt: item.issue.body,
          status: "running",
          entryType: "worker",
          entryTarget: defaultWorker.name,
          activeWorker: defaultWorker.name,
          context: {
            mode: "swarm-batch",
            swarmRunId: runId,
            taskId: item.issue.taskId,
            taskPath: item.issue.taskPath,
            relPath: item.issue.relPath,
            branch: item.issue.branch,
            targetRepo,
            baseBranch,
            baseCommit,
          },
          artifacts: [],
        });

        tasks.push({
          taskId: item.issue.taskId,
          slug: item.issue.slug,
          title: item.issue.title,
          taskPath: item.issue.taskPath,
          relPath: item.issue.relPath,
          status: item.issue.status,
          branch: item.issue.branch,
          blockedBy: item.issue.blockedBy,
          resolvedBlockers: item.resolvedBlockers,
          worker: defaultWorker.name,
          workItemId,
        });
      }

      const planJson = buildBatchPlanJson({
        ...(titleInput !== undefined ? { titleInput } : {}),
        tasks,
      });
      const manifestPath = join(ctx.stateDir, "swarm", runId, "manifest.json");
      const manifest: SwarmManifest = {
        schemaVersion: "0.2.0",
        mode: "batch",
        runId,
        manifestPath,
        factoryDir: ctx.factoryDir,
        factoryName: factory.name,
        targetRepo,
        repoRoot: targetRepo,
        baseBranch,
        baseCommit,
        preparedAt,
        workers: workersSummary,
        stale,
        ...(blocked.length > 0 ? { blocked } : {}),
        tasks,
        planJson,
      };

      await writeJsonAtomic(manifestPath, manifest);
      if (planOutPath !== undefined) {
        await writeJsonAtomic(planOutPath, planJson);
      }

      if (ctx.jsonMode) {
        ctx.emitStdout(JSON.stringify(manifest, null, 2));
      } else {
        ctx.emitStdout(
          [
            `Prepared batch swarm run ${runId} (${String(tasks.length)} ready task(s), ${String(stale.length)} stale)`,
            `Manifest: ${manifestPath}`,
            ...(planOutPath !== undefined ? [`Plan: ${planOutPath}`] : []),
          ].join("\n"),
        );
      }
      return { exitCode: 0 };
    }

    case "stage-hooks": {
      assertAllowedSwarmFlags(
        "stage-hooks",
        ctx.flags,
        ctx.booleans,
        ["worktree", "manifest", "task", "work-item", "worker"],
      );
      const worktreeDir = resolve(ctx.cwd, requireFlag(ctx.flags, "worktree"));
      if (!existsSync(worktreeDir) || !statSync(worktreeDir).isDirectory()) {
        throw new Error(`Worktree directory does not exist: ${worktreeDir}`);
      }

      const factory = await ctx.compileFactory();
      const manifestFlag = getFlag(ctx.flags, "manifest");
      const taskIdFlag = getFlag(ctx.flags, "task");
      let manifest: SwarmManifest | undefined;
      if (manifestFlag !== undefined) {
        const manifestPath = resolve(ctx.cwd, manifestFlag);
        if (!existsSync(manifestPath)) {
          throw new Error(`Manifest file not found: ${manifestPath}`);
        }
        manifest = JSON.parse(await readFile(manifestPath, "utf8")) as SwarmManifest;
      }

      let matchedTask: SwarmBatchTaskEntry | undefined;
      if (taskIdFlag !== undefined && manifest !== undefined) {
        matchedTask = manifest.tasks.find((t) => t.taskId === taskIdFlag);
        if (matchedTask === undefined) {
          throw new Error(
            `Task "${taskIdFlag}" not found in manifest "${manifestFlag ?? ""}".`,
          );
        }
      }

      const workItemId =
        getFlag(ctx.flags, "work-item") ??
        matchedTask?.workItemId ??
        manifest?.workItemId ??
        `swarm-${randomUUID()}`;
      const requestedWorker = getFlag(ctx.flags, "worker") ?? matchedTask?.worker;
      const worker = resolveSwarmWorker(factory, requestedWorker);

      const sessionId = `swarm-${createHash("sha256")
        .update(`${workItemId}:${worktreeDir}`)
        .digest("hex")
        .slice(0, 12)}`;
      const worktreeHash = createHash("sha256")
        .update(worktreeDir)
        .digest("hex")
        .slice(0, 16);
      const hooksMetaRoot = join(ctx.stateDir, "swarm-hooks");
      const shimDir = join(hooksMetaRoot, worktreeHash);
      const metaPath = join(hooksMetaRoot, `${worktreeHash}.meta.json`);
      const preparedRepos = buildPreparedReposForWorktree(factory, worktreeDir);

      const handle = await stageAgyWorkspaceHooks({
        factory,
        worker,
        workspaceDir: worktreeDir,
        workItemId,
        sessionId,
        preparedRepos,
        stateDir: shimDir,
      });

      const meta: StagedHookMeta = {
        worktreeDir,
        hooksPath: handle.hooksPath,
        shimDir,
        shimScriptPath: handle.shimScriptPath,
        shimConfigPath: handle.shimConfigPath,
        ...(handle.excludePath !== undefined ? { excludePath: handle.excludePath } : {}),
        workItemId,
        workerName: worker.name,
        sessionId,
        stagedAt: new Date().toISOString(),
      };
      await writeJsonAtomic(metaPath, meta);

      const resultPayload = {
        staged: true,
        worktreeDir,
        hooksPath: handle.hooksPath,
        shimConfigPath: handle.shimConfigPath,
        shimScriptPath: handle.shimScriptPath,
        ...(handle.excludePath !== undefined ? { excludePath: handle.excludePath } : {}),
        metaPath,
        workItemId,
        worker: worker.name,
        sessionId,
      };
      if (ctx.jsonMode) {
        ctx.emitStdout(JSON.stringify(resultPayload, null, 2));
      } else {
        ctx.emitStdout(
          `Staged "${AGY_HOOK_ENTRY_KEY}" in ${handle.hooksPath} for worker "${worker.name}"`,
        );
      }
      return { exitCode: 0 };
    }

    case "check-stage": {
      assertAllowedSwarmFlags(
        "check-stage",
        ctx.flags,
        ctx.booleans,
        [
          "stage",
          "outputs",
          "outputs-file",
          "next-stage",
          "worktree",
          "work-item",
          "verify-cmd",
        ],
      );
      const stagePath = requireFlag(ctx.flags, "stage");
      const outputsRaw = getFlag(ctx.flags, "outputs");
      const outputsFileFlag = getFlag(ctx.flags, "outputs-file");
      const nextStage = getFlag(ctx.flags, "next-stage");
      const worktreeFlag = getFlag(ctx.flags, "worktree");
      const workItemId = getFlag(ctx.flags, "work-item");
      const verifyCmd = getFlag(ctx.flags, "verify-cmd");

      if (outputsRaw !== undefined && outputsFileFlag !== undefined) {
        throw new Error('Specify at most one of "--outputs" or "--outputs-file".');
      }

      const factory = await ctx.compileFactory();
      const located = locateStageByPath(factory.blueprint, stagePath);
      if (located === undefined) {
        throw new Error(
          `Stage "${stagePath}" not found in factory "${factory.name}" blueprint.`,
        );
      }

      let outputs: Record<string, unknown> | undefined;
      if (outputsRaw !== undefined || outputsFileFlag !== undefined) {
        const rawJson =
          outputsRaw !== undefined
            ? outputsRaw
            : await readFile(resolve(ctx.cwd, outputsFileFlag!), "utf8");
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawJson);
        } catch (error) {
          throw new Error(
            `Stage outputs must be valid JSON: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        if (!isPlainObject(parsed)) {
          throw new Error("Stage outputs must be a JSON object.");
        }
        outputs = parsed;
      }

      const errors: string[] = [
        ...validateStageOutputs({
          outputFields: located.stage.outputFields,
          outputs,
        }),
      ];

      if (nextStage !== undefined) {
        const legalTargets = located.stage.to.map((edge) => edge.stage);
        if (!legalTargets.includes(nextStage)) {
          errors.push(
            `Illegal next-stage "${nextStage}" from "${located.path}" (legal targets: ${legalTargets.join(", ")})`,
          );
        }
      }

      let verifyResult:
        | { readonly command: string; readonly exitCode: number }
        | undefined;
      if (errors.length === 0 && verifyCmd !== undefined) {
        const execCwd =
          worktreeFlag !== undefined ? resolve(ctx.cwd, worktreeFlag) : ctx.cwd;
        if (!existsSync(execCwd) || !statSync(execCwd).isDirectory()) {
          throw new Error(`Worktree directory does not exist: ${execCwd}`);
        }
        const cmdRes = await runShellCommand(verifyCmd, execCwd);
        verifyResult = { command: verifyCmd, exitCode: cmdRes.exitCode };
        if (cmdRes.exitCode !== 0) {
          errors.push(
            `Verify command failed (exit ${String(cmdRes.exitCode)}): ${(cmdRes.stderr || cmdRes.stdout).trim()}`,
          );
        }
      }

      if (errors.length > 0) {
        if (ctx.jsonMode) {
          ctx.emitStdout(
            JSON.stringify(
              {
                valid: false,
                stagePath: located.path,
                stageName: located.stage.name,
                errors,
                ...(verifyResult !== undefined ? { verify: verifyResult } : {}),
              },
              null,
              2,
            ),
          );
        } else {
          ctx.emitStderr(
            `check-stage: FAIL (${located.path}): ${errors.join("; ")}`,
          );
        }
        return { exitCode: 1 };
      }

      if (workItemId !== undefined) {
        const item = await ctx.store.getWorkItem(workItemId);
        if (item === undefined) {
          throw new Error(`Work item "${workItemId}" not found.`);
        }
        await ctx.store.appendEvent({
          id: randomUUID(),
          workItemId,
          timestamp: new Date().toISOString(),
          type: "stage_checked",
          stageName: located.stage.name,
          workerName: located.stage.worker,
          payload: {
            stagePath: located.path,
            ...(outputs !== undefined ? { outputs } : {}),
            ...(nextStage !== undefined ? { nextStage } : {}),
            ...(verifyResult !== undefined ? { verify: verifyResult } : {}),
          },
        });
      }

      const passPayload = {
        valid: true,
        stagePath: located.path,
        stageName: located.stage.name,
        worker: located.stage.worker,
        ...(outputs !== undefined ? { outputs } : {}),
        ...(nextStage !== undefined ? { nextStage } : {}),
        ...(verifyResult !== undefined ? { verify: verifyResult } : {}),
      };
      if (ctx.jsonMode) {
        ctx.emitStdout(JSON.stringify(passPayload, null, 2));
      } else {
        ctx.emitStdout(
          `check-stage: PASS (${located.path}${nextStage !== undefined ? ` -> ${nextStage}` : ""})`,
        );
      }
      return { exitCode: 0 };
    }

    case "handoff": {
      assertAllowedSwarmFlags(
        "handoff",
        ctx.flags,
        ctx.booleans,
        [
          "worktree",
          "manifest",
          "task",
          "work-item",
          "branch",
          "base-commit",
          "review-file",
          "fix-rounds",
          "verify-cmd",
          "target-repo",
        ],
      );
      const worktreeDir = resolve(ctx.cwd, requireFlag(ctx.flags, "worktree"));
      if (!existsSync(worktreeDir) || !statSync(worktreeDir).isDirectory()) {
        throw new Error(`Worktree directory does not exist: ${worktreeDir}`);
      }

      const factory = await ctx.compileFactory();
      const manifestFlag = getFlag(ctx.flags, "manifest");
      const taskIdFlag = getFlag(ctx.flags, "task");
      let manifest: SwarmManifest | undefined;
      if (manifestFlag !== undefined) {
        const manifestPath = resolve(ctx.cwd, manifestFlag);
        if (!existsSync(manifestPath)) {
          throw new Error(`Manifest file not found: ${manifestPath}`);
        }
        manifest = JSON.parse(await readFile(manifestPath, "utf8")) as SwarmManifest;
      }

      let matchedTask: SwarmBatchTaskEntry | undefined;
      if (taskIdFlag !== undefined && manifest !== undefined) {
        matchedTask = manifest.tasks.find((t) => t.taskId === taskIdFlag);
        if (matchedTask === undefined) {
          throw new Error(
            `Task "${taskIdFlag}" not found in manifest "${manifestFlag ?? ""}".`,
          );
        }
      }

      const fixRoundsRaw = getFlag(ctx.flags, "fix-rounds") ?? "0";
      const fixRounds = Number(fixRoundsRaw);
      if (!Number.isInteger(fixRounds) || fixRounds < 0) {
        throw new Error(
          `Invalid "--fix-rounds" value "${fixRoundsRaw}". Expected a non-negative integer.`,
        );
      }

      const targetRepo = resolve(
        ctx.cwd,
        getFlag(ctx.flags, "target-repo") ??
          manifest?.targetRepo ??
          ctx.factoryDir,
      );
      const targetRepoInfo = await resolveGitRepoInfo(targetRepo);

      const baseCommit =
        getFlag(ctx.flags, "base-commit") ??
        manifest?.baseCommit ??
        targetRepoInfo.baseCommit;
      if (!FULL_SHA_RE.test(baseCommit)) {
        throw new Error(
          `Invalid base commit SHA "${baseCommit}". Expected a 40-character hex SHA.`,
        );
      }

      const explicitWorkItemId = getFlag(ctx.flags, "work-item");
      let workItemId =
        explicitWorkItemId ?? matchedTask?.workItemId ?? manifest?.workItemId;
      let workItem: WorkItemRecord | undefined;
      if (workItemId !== undefined) {
        workItem = await ctx.store.getWorkItem(workItemId);
        if (workItem === undefined && explicitWorkItemId !== undefined) {
          throw new Error(`Work item "${explicitWorkItemId}" not found.`);
        }
      }

      const worker = resolveSwarmWorker(factory, matchedTask?.worker);

      const unstageInfo = await unstageSwarmWorktreeHooks(
        worktreeDir,
        ctx.stateDir,
      );

      const statusRes = await runGit(worktreeDir, ["status", "--porcelain"]);
      if (statusRes.exitCode !== 0) {
        throw new Error(
          `Failed to inspect git status in "${worktreeDir}": ${statusRes.stderr.trim()}`,
        );
      }
      if (statusRes.stdout.trim().length > 0) {
        throw new Error(
          `Worktree "${worktreeDir}" has uncommitted changes:\n${statusRes.stdout.trim()}`,
        );
      }

      const ancestorRes = await runGit(worktreeDir, [
        "merge-base",
        "--is-ancestor",
        baseCommit,
        "HEAD",
      ]);
      if (ancestorRes.exitCode !== 0) {
        throw new Error(
          `Base commit ${baseCommit} is not an ancestor of worktree HEAD.`,
        );
      }

      const countRes = await runGit(worktreeDir, [
        "rev-list",
        "--count",
        `${baseCommit}..HEAD`,
      ]);
      const commitCount = Number.parseInt(countRes.stdout.trim(), 10);
      if (countRes.exitCode !== 0 || !Number.isFinite(commitCount) || commitCount < 1) {
        throw new Error(
          `Worktree HEAD has no commits ahead of base commit ${baseCommit}.`,
        );
      }

      const headShaRes = await runGit(worktreeDir, ["rev-parse", "HEAD"]);
      const headSha = headShaRes.stdout.trim();
      if (headShaRes.exitCode !== 0 || !FULL_SHA_RE.test(headSha)) {
        throw new Error(`Failed to resolve worktree HEAD SHA in "${worktreeDir}".`);
      }

      const wtBranchRes = await runGit(worktreeDir, [
        "rev-parse",
        "--abbrev-ref",
        "HEAD",
      ]);
      const wtBranch = wtBranchRes.exitCode === 0 ? wtBranchRes.stdout.trim() : "";

      if (workItem === undefined) {
        workItemId = workItemId ?? randomUUID();
        workItem = await ctx.store.createWorkItem({
          id: workItemId,
          factoryName: factory.name,
          title: matchedTask?.title ?? `Swarm handoff (${worktreeDir})`,
          prompt: `Swarm handoff from ${worktreeDir}`,
          status: "running",
          entryType: "worker",
          entryTarget: worker.name,
          activeWorker: worker.name,
          context: {
            mode: "swarm-handoff",
            targetRepo,
            baseCommit,
          },
          artifacts: [],
        });
      } else {
        workItemId = workItem.id;
      }

      const branch =
        getFlag(ctx.flags, "branch") ??
        matchedTask?.branch ??
        (wtBranch.length > 0 && wtBranch !== "HEAD"
          ? wtBranch
          : `swarm/handoff-${workItemId.slice(0, 8)}`);

      const diffRes = await runGit(worktreeDir, [
        "diff",
        `${baseCommit}..HEAD`,
      ]);
      if (diffRes.exitCode !== 0) {
        throw new Error(
          `Failed to capture git diff ${baseCommit}..HEAD: ${diffRes.stderr.trim()}`,
        );
      }
      const numstatRes = await runGit(worktreeDir, [
        "diff",
        "--numstat",
        `${baseCommit}..HEAD`,
      ]);
      const numstat = parseNumstatSummary(numstatRes.stdout);

      const now = new Date().toISOString();
      const runId = randomUUID();
      const runRecord: WorkerRunRecord = {
        runId,
        workItemId,
        workerName: worker.name,
        driver: worker.harness?.type ?? "agy",
        model: worker.harness?.model ?? worker.model ?? "native-swarm",
        sessionId: `swarm-handoff-${runId}`,
        status: "completed",
        startedAt: now,
        finishedAt: now,
      };
      await ctx.store.recordWorkerRun(runRecord);
      let diffPath: string | undefined;
      if (ctx.store.saveRunDiff !== undefined) {
        diffPath = await ctx.store.saveRunDiff(workItemId, runId, diffRes.stdout);
        await ctx.store.addArtifact(workItemId, {
          id: `diff-${runId}`,
          kind: "DIFF",
          title: `Swarm Handoff Diff (${branch})`,
          path: diffPath,
          mimeType: "text/x-diff",
          metadata: {
            runId,
            branch,
            baseCommit,
            headSha,
          },
          createdAt: now,
        });
      }

      const failureReasons: string[] = [];
      let reviewFindings: readonly ParsedReviewFinding[] | undefined;
      let unfixedImportantCount = 0;

      const reviewFileFlag = getFlag(ctx.flags, "review-file");
      if (reviewFileFlag !== undefined) {
        const reviewFilePath = resolve(ctx.cwd, reviewFileFlag);
        if (!existsSync(reviewFilePath)) {
          throw new Error(`Review file not found: ${reviewFilePath}`);
        }
        const rawReview = await readFile(reviewFilePath, "utf8");
        const parsedReview = parseReviewFindingsFile(rawReview);
        reviewFindings = parsedReview.findings;
        unfixedImportantCount = parsedReview.unfixedImportant.length;
        if (unfixedImportantCount > 0) {
          for (const finding of parsedReview.unfixedImportant) {
            const loc =
              finding.path !== undefined
                ? `${finding.path}${finding.line !== undefined ? `:${String(finding.line)}` : ""}: `
                : "";
            failureReasons.push(`Unfixed important finding: ${loc}${finding.message}`);
          }
        }
      }

      const verifyCmd = getFlag(ctx.flags, "verify-cmd");
      let verifyPassed = true;
      let verifyExitCode: number | undefined;
      if (verifyCmd !== undefined) {
        const cmdRes = await runShellCommand(verifyCmd, worktreeDir);
        verifyExitCode = cmdRes.exitCode;
        if (cmdRes.exitCode !== 0) {
          verifyPassed = false;
          failureReasons.push(
            `Verify command failed (exit ${String(cmdRes.exitCode)}): ${(cmdRes.stderr || cmdRes.stdout).trim()}`,
          );
        }
      }

      let mergeGateEvaluation: MergeGateEvaluationResult | undefined;
      let requiresHumanApproval = false;
      if (factory.mergeGate !== undefined) {
        mergeGateEvaluation = await evaluateLocalMergeGate({
          policy: factory.mergeGate,
          baseBranch: targetRepoInfo.baseBranch,
          headBranch: branch,
          baseCommit,
          headSha,
          changedFiles: numstat.changedFiles,
          changedLines: numstat.changedLines,
          verifyPassed,
        });
        if (
          mergeGateEvaluation.sensitiveMatches.length > 0 ||
          mergeGateEvaluation.decision === "require_human_review"
        ) {
          requiresHumanApproval = true;
        }
      }

      const targetSymRes = await runGit(targetRepo, [
        "symbolic-ref",
        "-q",
        "HEAD",
      ]);
      const targetCheckedOutRef =
        targetSymRes.exitCode === 0 ? targetSymRes.stdout.trim() : undefined;
      if (
        targetCheckedOutRef === `refs/heads/${branch}` &&
        targetRepoInfo.baseCommit !== headSha
      ) {
        throw new Error(
          `Target repository "${targetRepo}" currently has branch "${branch}" checked out; refusing to overwrite active checkout.`,
        );
      }

      if (targetCheckedOutRef !== `refs/heads/${branch}`) {
        const fetchRes = await runGit(targetRepo, [
          "fetch",
          "--no-tags",
          worktreeDir,
          `+HEAD:refs/heads/${branch}`,
        ]);
        if (fetchRes.exitCode !== 0) {
          throw new Error(
            `Failed to sync worktree HEAD to refs/heads/${branch} in "${targetRepo}": ${fetchRes.stderr.trim() || fetchRes.stdout.trim()}`,
          );
        }
      }

      const gateFailed = failureReasons.length > 0;
      const outcome: "handed-off" | "ready-for-human" = gateFailed
        ? "ready-for-human"
        : "handed-off";
      const exitCode = gateFailed ? 2 : 0;

      let gateId: string | undefined;
      if (gateFailed) {
        gateId = randomUUID();
        const gateCheckpoint: GateCheckpoint = {
          id: gateId,
          workItemId,
          stageName: "handoff",
          gateName: "handoff",
          prompt: `Swarm handoff blocked for "${branch}": ${failureReasons.join("; ")}`,
          expectedOutputs:
            "merged, closed without merge, or more work needed with exact feedback.",
          status: "open",
          openedAt: now,
        };
        await ctx.store.saveGateCheckpoint(gateCheckpoint);
        await ctx.store.updateWorkerRun(runId, {
          status: "waiting_human",
        });
        await ctx.store.updateWorkItem(workItemId, {
          status: "waiting_human",
          currentStage: "handoff",
          openGateId: gateId,
          foremanSummary: failureReasons.join("; "),
        });
      } else {
        await ctx.store.updateWorkItem(workItemId, {
          status: "completed",
          openGateId: undefined,
          completedAt: now,
          foremanSummary: `Handed off ${branch} (${headSha.slice(0, 8)})${requiresHumanApproval ? " [requires human approval: sensitive paths]" : ""}`,
        });
      }

      await ctx.store.appendEvent({
        id: randomUUID(),
        workItemId,
        runId,
        timestamp: now,
        type: "swarm_handoff",
        stageName: "handoff",
        workerName: worker.name,
        payload: {
          outcome,
          branch,
          baseCommit,
          headSha,
          fixRounds,
          requiresHumanApproval,
          unfixedImportantCount,
          ...(verifyExitCode !== undefined ? { verifyExitCode } : {}),
          ...(gateId !== undefined ? { gateId } : {}),
          ...(diffPath !== undefined ? { diffPath } : {}),
          ...(mergeGateEvaluation !== undefined
            ? {
                mergeGateDecision: mergeGateEvaluation.decision,
                sensitiveMatches: mergeGateEvaluation.sensitiveMatches,
              }
            : {}),
        },
      });

      const taskPathFromContext =
        typeof workItem.context["taskPath"] === "string"
          ? workItem.context["taskPath"]
          : undefined;
      const scratchTaskPath = matchedTask?.taskPath ?? taskPathFromContext;
      let scratchUpdated = false;
      if (scratchTaskPath !== undefined) {
        scratchUpdated = await updateScratchStatus(scratchTaskPath, outcome);
      }

      const payload = {
        schemaVersion: "0.2.0",
        outcome,
        exitCode,
        workItemId,
        runId,
        branch,
        baseCommit,
        headSha,
        commitCount,
        fixRounds,
        requiresHumanApproval,
        unstageInfo,
        changedFiles: numstat.changedFiles,
        changedLines: numstat.changedLines,
        ...(diffPath !== undefined ? { diffPath } : {}),
        ...(gateId !== undefined ? { openGateId: gateId } : {}),
        ...(reviewFindings !== undefined
          ? {
              reviewFindingsCount: reviewFindings.length,
              unfixedImportantCount,
            }
          : {}),
        ...(verifyExitCode !== undefined ? { verifyExitCode } : {}),
        ...(mergeGateEvaluation !== undefined
          ? { mergeGateEvaluation }
          : {}),
        ...(failureReasons.length > 0 ? { reasons: failureReasons } : {}),
        ...(scratchUpdated ? { scratchUpdated, taskPath: scratchTaskPath } : {}),
      };

      if (ctx.jsonMode) {
        ctx.emitStdout(JSON.stringify(payload, null, 2));
      } else {
        ctx.emitStdout(
          [
            `Handoff ${outcome}: branch=${branch} sha=${headSha.slice(0, 8)} workItem=${workItemId}`,
            ...(requiresHumanApproval
              ? [
                  `Requires human approval (sensitive paths: ${mergeGateEvaluation?.sensitiveMatches.join(", ") ?? ""})`,
                ]
              : []),
            ...(failureReasons.length > 0
              ? [`Gate reasons: ${failureReasons.join("; ")}`]
              : []),
          ].join("\n"),
        );
      }
      return { exitCode };
    }

    default:
      throw new Error(
        `Unknown swarm subcommand "${subcommand}". Expected "prepare", "stage-hooks", "check-stage", or "handoff".`,
      );
  }
}
