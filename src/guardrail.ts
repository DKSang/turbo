import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { cachedBaselineLayer, computePolicyHash, defaultBaselineCacheDir, readEngineVersion, type BaselineCacheKey } from "./baseline-cache.js";
import { git } from "./git.js";

function execFileWithInput(
  file: string,
  args: string[],
  options: { encoding: "utf8"; maxBuffer: number; env: NodeJS.ProcessEnv },
  stdin?: string,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, options, (err, stdout, stderr) => {
      if (err) {
        const rich = err as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
        rich.stdout = stdout;
        rich.stderr = stderr;
        reject(rich);
        return;
      }
      resolve({ stdout, stderr });
    });
    if (stdin !== undefined) {
      child.stdin?.on("error", () => {});
      child.stdin?.end(stdin, "utf8");
    }
  });
}

export interface Finding {
  rule_id: string;
  severity: string;
  path?: string;
  line?: number;
  message: string;
  fix_hint: string;
  waived_by?: string | null;
  [key: string]: unknown;
}

/** The two layers of the guardrail: Turbo's own, then the target repo's. */
export type GuardrailLayer = "turbo" | "repo";

export interface GuardrailResult {
  layer: GuardrailLayer;
  status: "pass" | "fail" | "error";
  exit_code: number;
  summary?: { errors: number; warnings: number; info: number; waived: number; checks_run: number; checks_skipped: number };
  findings: Finding[];
  /** Set when the engine itself failed (exit 2, no JSON), for example when the repo's configuration was rejected. */
  error?: string;
}

/** Turbo's package root: the nearest ancestor of this file that holds `harness/cli.py`. */
export function turboRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (!existsSync(path.join(dir, "harness", "cli.py"))) {
    const up = path.dirname(dir);
    if (up === dir) throw new Error("Cannot find Turbo's guardrail engine (harness/cli.py)");
    dir = up;
  }
  return dir;
}

/** Base-relative diff summary distinguishing added files, modified pre-existing files, and deleted files. */
export interface ChangeSummary {
  files: string[];
  modifiedExisting: string[];
  deleted: string[];
}

export interface GuardrailOptions {
  /** Python executable; defaults to `$TURBO_PYTHON` or `python`. */
  python?: string;
  /**
   * The target repo's main checkout. Its guardrail configuration and declared exceptions are read from here, never
   * from the task worktree (which the agent can edit). Without it only the Turbo layer runs, with no repo exceptions.
   */
  repoRoot?: string;
  /**
   * Repo-relative POSIX paths to scope file-scoped checks to; repo-wide checks still scan the whole worktree.
   * Omit to run every check over the whole worktree.
   */
  files?: readonly string[];
  /**
   * Base-relative diff summary used to scope file-scoped checks and skip provably unaffected repo-wide checks
   * without losing differential parity with a full scan.
   */
  changeSummary?: ChangeSummary;
}

/** The Python executable that runs the engine and the hooks: the given one, else `$TURBO_PYTHON`, else `python`. */
export const pythonExe = (explicit?: string): string => explicit ?? process.env.TURBO_PYTHON ?? "python";

/** The target repo's own guardrail configuration file in its main checkout, if it has one. */
export function repoGuardrailConfig(repoRoot: string): string | undefined {
  return ["harness.yaml", "harness.yml", "harness.json"].map((n) => path.join(repoRoot, n)).find((p) => existsSync(p));
}

function scopeInputArgs(options: GuardrailOptions): { scopeArgs: string[]; stdin?: string } {
  if (options.changeSummary !== undefined) {
    return {
      scopeArgs: ["--diff-from", "-"],
      stdin: JSON.stringify({
        files: options.changeSummary.files,
        modified_existing: options.changeSummary.modifiedExisting,
        deleted: options.changeSummary.deleted,
      }),
    };
  }
  if (options.files !== undefined) {
    return { scopeArgs: ["--files-from", "-"], stdin: options.files.join("\n") };
  }
  return { scopeArgs: [] };
}

async function runEngine(layer: GuardrailLayer, worktreePath: string, extraArgs: string[], options: GuardrailOptions): Promise<GuardrailResult> {
  const root = turboRoot();
  const python = pythonExe(options.python);
  const { scopeArgs, stdin } = scopeInputArgs(options);
  const args = [path.join(root, "harness", "cli.py"), "--repo-root", worktreePath, "check", "--fast", "--format", "json", ...scopeArgs, ...extraArgs];
  let stdout = "";
  let stderr = "";
  let exitCode = 0;
  try {
    ({ stdout } = await execFileWithInput(
      python,
      args,
      { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: { ...process.env, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" } },
      stdin,
    ));
  } catch (e) {
    const err = e as { code?: unknown; stdout?: string; stderr?: string; message: string };
    if (typeof err.code !== "number") return { layer, status: "error", exit_code: -1, findings: [], error: err.message };
    ({ stdout = "", stderr = "" } = err);
    exitCode = err.code;
  }
  try {
    const json = JSON.parse(stdout) as { status: "pass" | "fail"; exit_code: number; summary: GuardrailResult["summary"]; findings: Finding[] };
    return { layer, status: json.status, exit_code: json.exit_code, summary: json.summary, findings: json.findings };
  } catch {
    return { layer, status: "error", exit_code: exitCode, findings: [], error: stderr.trim() || "guardrail engine produced no JSON" };
  }
}

/**
 * Run Turbo's guardrail layer against a worktree. Its configuration is Turbo's own and its files resolve against
 * Turbo, so nothing in the worktree can waive a finding. When `repoRoot` has a guardrail configuration, the
 * exceptions it declares also apply here (a repo can waive specific rules, never switch the layer off).
 */
export async function runGuardrail(worktreePath: string, options: GuardrailOptions = {}): Promise<GuardrailResult> {
  const root = turboRoot();
  const repoConfig = options.repoRoot ? repoGuardrailConfig(options.repoRoot) : undefined;
  return runEngine(
    "turbo",
    worktreePath,
    ["--config", path.join(root, "guardrail", "turbo-layer.yaml"), "--config-root", root, ...(repoConfig ? ["--repo-config", repoConfig] : [])],
    options,
  );
}

/** Run the target repo's own guardrail layer on the same engine; undefined when the repo has no guardrail configuration. */
export async function runRepoGuardrail(worktreePath: string, repoRoot: string, options: GuardrailOptions = {}): Promise<GuardrailResult | undefined> {
  const config = repoGuardrailConfig(repoRoot);
  if (!config) return undefined;
  return runEngine("repo", worktreePath, ["--config", config, "--config-root", repoRoot, "--repo-config", config], options);
}

/** Both layers, in order: `[turbo]` when there is no `repoRoot` or the repo has no guardrail configuration of its own, else `[turbo, repo]`. All must pass. */
export async function runGuardrails(worktreePath: string, options: GuardrailOptions = {}): Promise<GuardrailResult[]> {
  const [turbo, repo] = await Promise.all([runGuardrail(worktreePath, options), options.repoRoot ? runRepoGuardrail(worktreePath, options.repoRoot, options) : undefined]);
  return repo ? [turbo, repo] : [turbo];
}

/** One layer's result from a combined multi-layer engine pass along with its engine-measured duration. */
export interface TimedGuardrailResult {
  layer: GuardrailLayer;
  ms: number;
  result: GuardrailResult;
}

/** Run both layers in a single engine invocation so rules with identical effective config execute once, returning each layer's result and duration. */
export async function runGuardrailsOnceTimed(worktreePath: string, options: GuardrailOptions = {}): Promise<TimedGuardrailResult[]> {
  const root = turboRoot();
  const python = pythonExe(options.python);
  const repoConfig = options.repoRoot ? repoGuardrailConfig(options.repoRoot) : undefined;
  const expectedLayers: GuardrailLayer[] = repoConfig ? ["turbo", "repo"] : ["turbo"];
  const { scopeArgs, stdin } = scopeInputArgs(options);
  const args = [
    path.join(root, "harness", "cli.py"),
    "--repo-root",
    worktreePath,
    "check-layers",
    "--fast",
    "--format",
    "json",
    ...scopeArgs,
    "--config",
    path.join(root, "guardrail", "turbo-layer.yaml"),
    "--config-root",
    root,
    ...(repoConfig ? ["--repo-config", repoConfig] : []),
  ];
  const started = performance.now();
  let stdout = "";
  let stderr = "";
  let exitCode = 0;
  try {
    ({ stdout } = await execFileWithInput(
      python,
      args,
      { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: { ...process.env, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" } },
      stdin,
    ));
  } catch (e) {
    const err = e as { code?: unknown; stdout?: string; stderr?: string; message: string };
    const elapsed = performance.now() - started;
    if (typeof err.code !== "number") {
      return expectedLayers.map((layer) => ({ layer, ms: elapsed, result: { layer, status: "error", exit_code: -1, findings: [], error: err.message } }));
    }
    ({ stdout = "", stderr = "" } = err);
    exitCode = err.code;
  }
  const elapsed = performance.now() - started;
  try {
    const json = JSON.parse(stdout) as {
      layers: {
        layer: GuardrailLayer;
        status: "pass" | "fail";
        exit_code: number;
        duration_ms?: number;
        summary?: GuardrailResult["summary"];
        findings: Finding[];
      }[];
    };
    if (!Array.isArray(json.layers) || json.layers.length === 0) throw new Error("missing layers");
    return json.layers.map((item) => ({
      layer: item.layer,
      ms: typeof item.duration_ms === "number" ? item.duration_ms : elapsed,
      result: {
        layer: item.layer,
        status: item.status,
        exit_code: item.exit_code,
        summary: item.summary,
        findings: item.findings,
      },
    }));
  } catch {
    const message = stderr.trim() || "guardrail engine produced no JSON";
    return expectedLayers.map((layer) => ({ layer, ms: elapsed, result: { layer, status: "error", exit_code: exitCode, findings: [], error: message } }));
  }
}

/** Like {@link runGuardrails}, but runs both layers in a single engine invocation so shared base rules execute once. */
export async function runGuardrailsOnce(worktreePath: string, options: GuardrailOptions = {}): Promise<GuardrailResult[]> {
  return (await runGuardrailsOnceTimed(worktreePath, options)).map((item) => item.result);
}

const unwaivedErrors = (g: GuardrailResult): Finding[] => g.findings.filter((f) => f.severity === "error" && !f.waived_by);

const findingKey = (f: Finding): string => JSON.stringify([f.rule_id, f.path ?? "", f.message]);

function newErrors(result: GuardrailResult, baseline?: GuardrailResult): Finding[] {
  const left = new Map<string, number>();
  for (const f of baseline ? unwaivedErrors(baseline) : []) left.set(findingKey(f), (left.get(findingKey(f)) ?? 0) + 1);
  return unwaivedErrors(result).filter((f) => {
    const n = left.get(findingKey(f)) ?? 0;
    if (n > 0) left.set(findingKey(f), n - 1);
    return n === 0;
  });
}

/** A layer's run on the base commit, kept to compare the later runs against. `ran_at` is an ISO timestamp. */
export interface GuardrailBaseline {
  result: GuardrailResult;
  ran_at: string;
}

/** What the evidence record keeps of a baseline: counts and when it ran, not its findings. */
export const baselineRecord = (b: GuardrailBaseline) => ({
  layer: b.result.layer,
  status: b.result.status,
  errors: unwaivedErrors(b.result).length,
  ran_at: b.ran_at,
  ...(b.result.error ? { error: b.result.error } : {}),
});

/** Run both layers on a worktree at its base commit, before the Implementer starts. */
export async function runBaseline(worktreePath: string, options: GuardrailOptions = {}): Promise<GuardrailBaseline[]> {
  const ran_at = new Date().toISOString();
  return (await runGuardrails(worktreePath, options)).map((result) => ({ result, ran_at }));
}

export interface CachedBaselineOptions extends GuardrailOptions {
  /** Base commit SHA for the cache key; resolved from `worktreePath`'s HEAD when omitted. */
  baseCommit?: string;
  /** Directory holding cached baseline files; defaults to `<repoRoot>/.turbo/cache/baseline`. */
  cacheDir?: string;
  /** Override the engine version token in the cache key (defaults to hashing `harness/VERSION`). */
  engineVersion?: string;
  /** Override the UTC date (`YYYY-MM-DD`) included when active exceptions exist. */
  today?: string;
}

interface ResolvedCacheContext {
  cacheDir?: string;
  keyFor(layer: GuardrailLayer): BaselineCacheKey | undefined;
}

async function resolveBaseCommit(worktreePath: string, explicit?: string): Promise<string | undefined> {
  if (explicit) return explicit;
  try {
    const rev = await git(worktreePath, "rev-parse", "--verify", "-q", "HEAD");
    const sha = rev.stdout.trim();
    return rev.exitCode === 0 && sha ? sha : undefined;
  } catch {
    return undefined;
  }
}

async function resolveCacheContext(worktreePath: string, options: CachedBaselineOptions): Promise<ResolvedCacheContext> {
  const cacheDir = options.cacheDir ?? (options.repoRoot ? defaultBaselineCacheDir(options.repoRoot) : undefined);
  if (!cacheDir) return { keyFor: () => undefined };
  const root = turboRoot();
  const baseCommit = await resolveBaseCommit(worktreePath, options.baseCommit);
  const engineVersion = options.engineVersion ?? readEngineVersion(root);
  if (!baseCommit || !engineVersion) return { cacheDir, keyFor: () => undefined };
  const repoConfig = options.repoRoot ? repoGuardrailConfig(options.repoRoot) : undefined;
  const policyHash = computePolicyHash({ turboRoot: root, repoRoot: options.repoRoot, repoConfig, today: options.today });
  return {
    cacheDir,
    keyFor: (layer) => ({ layer, baseCommit, engineVersion, policyHash }),
  };
}

async function runCachedLayerWithContext(
  layer: GuardrailLayer,
  worktreePath: string,
  options: CachedBaselineOptions,
  context: ResolvedCacheContext,
): Promise<GuardrailBaseline | undefined> {
  if (layer === "repo") {
    if (!options.repoRoot || !repoGuardrailConfig(options.repoRoot)) return undefined;
    const repoRoot = options.repoRoot;
    const { baseline } = await cachedBaselineLayer(context.cacheDir, context.keyFor("repo"), async () => (await runRepoGuardrail(worktreePath, repoRoot, options))!);
    return baseline;
  }
  const { baseline } = await cachedBaselineLayer(context.cacheDir, context.keyFor("turbo"), () => runGuardrail(worktreePath, options));
  return baseline;
}

/** Run one guardrail layer on a base worktree using the on-disk baseline cache; undefined for `repo` when the repo has no guardrail config. */
export async function runCachedLayerBaseline(
  layer: GuardrailLayer,
  worktreePath: string,
  options: CachedBaselineOptions = {},
): Promise<GuardrailBaseline | undefined> {
  if (layer === "repo" && (!options.repoRoot || !repoGuardrailConfig(options.repoRoot))) return undefined;
  const context = await resolveCacheContext(worktreePath, options);
  return runCachedLayerWithContext(layer, worktreePath, options, context);
}

/** Like {@link runBaseline}, but reads and writes each layer's findings in the on-disk baseline cache. */
export async function runCachedBaseline(worktreePath: string, options: CachedBaselineOptions = {}): Promise<GuardrailBaseline[]> {
  const context = await resolveCacheContext(worktreePath, options);
  const [turbo, repo] = await Promise.all([
    runCachedLayerWithContext("turbo", worktreePath, options, context),
    runCachedLayerWithContext("repo", worktreePath, options, context),
  ]);
  return repo ? [turbo!, repo] : [turbo!];
}

/** A layer run with its comparison to the base: engine errors stay errors; otherwise it passes when it has no new error. */
export interface GatedRun extends GuardrailResult {
  new_errors: number;
  new_findings: Finding[];
}

export function gateAgainstBaseline(results: GuardrailResult[], baselines: GuardrailBaseline[]): GatedRun[] {
  return results.map((r) => {
    const fresh = newErrors(r, baselines.find((b) => b.result.layer === r.layer)?.result);
    return { ...r, new_errors: fresh.length, new_findings: fresh };
  });
}

/** Every layer ran without an engine error and has no unwaived error finding beyond its baseline (with no baselines: none at all). */
export const guardrailsPassed = (results: GuardrailResult[], baselines: GuardrailBaseline[] = []): boolean =>
  gateAgainstBaseline(results, baselines).every((r) => r.status !== "error" && r.new_errors === 0);

interface GateCheckout {
  commit: string;
  worktree: string;
}

/** What a gate is given: the target repo's main checkout (its guardrail configuration) and the base and head commits to compare. */
export interface GateInput {
  repoRoot: string;
  base: GateCheckout;
  head: GateCheckout;
}

/** A way to decide a task's gate: the head's layer runs with their new findings against the base. Faster gates must return the same new findings as {@link fullGate}. */
export type Gate = (input: GateInput) => Promise<GatedRun[]>;

/** The reference gate: both layers on the whole base and the whole head. */
export const fullGate: Gate = async ({ repoRoot, base, head }) => {
  const baselines = await runBaseline(base.worktree, { repoRoot });
  return gateAgainstBaseline(await runGuardrails(head.worktree, { repoRoot }), baselines);
};

/** Like {@link fullGate}, but caches each layer's baseline per base commit, engine version and policy hash. */
export const cachedBaselineGate: Gate = async ({ repoRoot, base, head }) => {
  const baselines = await runCachedBaseline(base.worktree, { repoRoot, baseCommit: base.commit });
  return gateAgainstBaseline(await runGuardrails(head.worktree, { repoRoot }), baselines);
};

/** Repo-relative POSIX paths added, modified, copied, renamed-to, or type-changed between `baseCommit` and `headCommit`. */
export async function changedFilesBetween(repoRoot: string, baseCommit: string, headCommit: string): Promise<string[] | undefined> {
  const diff = await git(
    repoRoot,
    "-c",
    "core.quotepath=false",
    "diff",
    "--name-only",
    "--no-renames",
    "--diff-filter=d",
    "-z",
    baseCommit,
    headCommit,
  );
  if (diff.exitCode !== 0) return undefined;
  return diff.stdout.split("\0").filter((p) => p.length > 0);
}

/** Base-relative diff summary between `baseCommit` and `headCommit` separating added, modified existing, and deleted paths. */
export async function changeSummaryBetween(repoRoot: string, baseCommit: string, headCommit: string): Promise<ChangeSummary | undefined> {
  const diff = await git(repoRoot, "-c", "core.quotepath=false", "diff", "--name-status", "--no-renames", "-z", baseCommit, headCommit);
  if (diff.exitCode !== 0) return undefined;
  const files = new Set<string>();
  const modifiedExisting = new Set<string>();
  const deleted = new Set<string>();
  const tokens = diff.stdout.split("\0");
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const status = tokens[i]!;
    const filePath = tokens[i + 1]!.replaceAll("\\", "/");
    if (!status || !filePath) continue;
    if (status === "D") {
      deleted.add(filePath);
    } else if (status === "A") {
      files.add(filePath);
    } else {
      files.add(filePath);
      modifiedExisting.add(filePath);
    }
  }
  return {
    files: [...files].sort(),
    modifiedExisting: [...modifiedExisting].sort(),
    deleted: [...deleted].sort(),
  };
}

/**
 * Base-relative diff summary including committed, staged, unstaged, and untracked non-ignored working-tree changes.
 * Matches {@link changeSummaryBetween} on a clean tree.
 */
export async function changeSummaryInWorkingTree(worktreePath: string, baseCommit?: string): Promise<ChangeSummary | undefined> {
  const files = new Set<string>();
  const modifiedExisting = new Set<string>();
  const deleted = new Set<string>();
  const addedSinceBase = new Set<string>();
  if (baseCommit) {
    const committed = await changeSummaryBetween(worktreePath, baseCommit, "HEAD");
    if (committed === undefined) return undefined;
    for (const file of committed.files) files.add(file);
    for (const file of committed.modifiedExisting) modifiedExisting.add(file);
    for (const file of committed.deleted) deleted.add(file);
    for (const file of committed.files) {
      if (!modifiedExisting.has(file)) addedSinceBase.add(file);
    }
  }
  const status = await git(worktreePath, "-c", "core.quotepath=false", "status", "--porcelain=v1", "-z", "-uall");
  if (status.exitCode !== 0) return undefined;
  const entries = status.stdout.split("\0");
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.length < 4) continue;
    const x = entry[0]!;
    const y = entry[1]!;
    const filePath = entry.slice(3).replaceAll("\\", "/");
    if (x === "R" || x === "C") {
      const origPath = entries[++i]?.replaceAll("\\", "/");
      if (origPath) {
        files.delete(origPath);
        modifiedExisting.delete(origPath);
        if (!addedSinceBase.delete(origPath)) deleted.add(origPath);
      }
      if (filePath) {
        files.add(filePath);
        if (deleted.delete(filePath)) modifiedExisting.add(filePath);
        else addedSinceBase.add(filePath);
      }
      continue;
    }
    if (!filePath) continue;
    if (y === "D" || (x === "D" && y === " ")) {
      files.delete(filePath);
      modifiedExisting.delete(filePath);
      if (!addedSinceBase.delete(filePath) || !baseCommit) deleted.add(filePath);
      continue;
    }
    if (x === "?" && y === "?") {
      files.add(filePath);
      if (deleted.delete(filePath)) modifiedExisting.add(filePath);
      else addedSinceBase.add(filePath);
      continue;
    }
    if (x === "A") {
      files.add(filePath);
      if (deleted.delete(filePath)) modifiedExisting.add(filePath);
      else addedSinceBase.add(filePath);
      continue;
    }
    files.add(filePath);
    if (!addedSinceBase.has(filePath)) modifiedExisting.add(filePath);
  }
  return {
    files: [...files].sort(),
    modifiedExisting: [...modifiedExisting].sort(),
    deleted: [...deleted].sort(),
  };
}

/** Like {@link fullGate}, but scopes file-scoped checks and unaffected repo-wide checks to changes since `base.commit`. */
export const changedFilesGate: Gate = async ({ repoRoot, base, head }) => {
  const baselines = await runBaseline(base.worktree, { repoRoot });
  const changeSummary = await changeSummaryBetween(repoRoot, base.commit, head.commit);
  return gateAgainstBaseline(await runGuardrails(head.worktree, { repoRoot, changeSummary }), baselines);
};

/** Like {@link fullGate}, but runs both layers in one engine invocation so shared base rules execute once. */
export const baseRulesOnceGate: Gate = async ({ repoRoot, base, head }) => {
  const ran_at = new Date().toISOString();
  const baselines = (await runGuardrailsOnce(base.worktree, { repoRoot })).map((result) => ({ result, ran_at }));
  return gateAgainstBaseline(await runGuardrailsOnce(head.worktree, { repoRoot }), baselines);
};
