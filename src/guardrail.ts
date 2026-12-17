import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { fileSafe } from "./evidence.js";
import { git } from "./git.js";

const CACHE_SCHEMA_VERSION = 1;
const RETRYABLE_RENAME_CODES = new Set(["EACCES", "EBUSY", "EPERM"]);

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

/** A layer's run on the base commit, kept to compare the later runs against. `ran_at` is an ISO timestamp. */
export interface GuardrailBaseline {
  result: GuardrailResult;
  ran_at: string;
}

/** A layer run with its comparison to the base: engine errors stay errors; otherwise it passes when it has no new error. */
export interface GatedRun extends GuardrailResult {
  new_errors: number;
  new_findings: Finding[];
}

/** One layer's result from an engine pass along with its measured duration. */
export interface TimedGuardrailResult {
  layer: GuardrailLayer;
  ms: number;
  result: GuardrailResult;
}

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

/** A way to decide a task's gate: the head's layer runs with their new findings against the base. */
export type Gate = (input: GateInput) => Promise<GatedRun[]>;

interface ChangeSummary {
  files: string[];
  modifiedExisting: string[];
  deleted: string[];
}

interface BaselineCacheKey {
  layer: GuardrailLayer;
  baseCommit: string;
  engineVersion: string;
  policyHash: string;
}

interface CachedBaselineEntry {
  schema_version: 1;
  layer: GuardrailLayer;
  base_commit: string;
  engine_version: string;
  policy_hash: string;
  ran_at: string;
  result: GuardrailResult;
}

interface SelfCheckSpec {
  schema_version: 1;
  repoRoot: string;
  worktreePath: string;
  baseCommit?: string;
  baselines: GuardrailBaseline[];
  python?: string;
}

interface GuardrailGateOptions {
  repoRoot?: string;
  python?: string;
  cacheDir?: string;
  engineVersion?: string;
  today?: string;
}

interface BaselineOptions {
  baseCommit?: string;
  cache?: boolean;
  separateLayers?: boolean;
}

interface EvaluateOptions {
  baselines?: GuardrailBaseline[];
  baseCommit?: string;
  diffAware?: boolean;
  includeWorkingTree?: boolean;
  separateLayers?: boolean;
}

interface BaselineOutcome {
  baselines: GuardrailBaseline[];
  timed: TimedGuardrailResult[];
  cached: boolean;
}

interface EvaluateOutcome {
  passed: boolean;
  results: GatedRun[];
  timed: TimedGuardrailResult[];
}

interface SelfCheckOutcome {
  exitCode: number;
  results: GatedRun[];
}

/** Deep guardrail gate interface shared by the Build loop, `self-check`, differential tests, and benchmarks. */
export interface GuardrailGate {
  prepareBaseline(worktreePath: string, options?: BaselineOptions): Promise<BaselineOutcome>;
  evaluate(worktreePath: string, options?: EvaluateOptions): Promise<EvaluateOutcome>;
  stageSelfCheck(
    runDir: string,
    taskId: string,
    params: { worktreePath: string; baseCommit?: string; baselines: GuardrailBaseline[] },
  ): { specPath: string; command: string };
}

const inFlightBaselines = new Map<string, Promise<BaselineOutcome>>();

const sha256Text = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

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

function findRepoVenvPython(repoRoot: string): string | undefined {
  const candidates =
    process.platform === "win32"
      ? [path.join(repoRoot, ".venv", "Scripts", "python.exe"), path.join(repoRoot, ".venv", "bin", "python")]
      : [path.join(repoRoot, ".venv", "bin", "python"), path.join(repoRoot, ".venv", "Scripts", "python.exe")];
  for (const candidate of candidates) {
    try {
      const st = statSync(candidate);
      if (st.isFile() && st.size > 0) return candidate;
    } catch {}
  }
  return undefined;
}

/** The Python executable that runs the engine and the hooks: the given one, else `$TURBO_PYTHON`, else target `.venv` Python, else `python`. */
export function pythonExe(explicit?: string, repoRoot?: string): string {
  const direct = explicit?.trim();
  if (direct) return direct;
  const envPython = process.env.TURBO_PYTHON?.trim();
  if (envPython) return envPython;
  const trimmedRoot = repoRoot?.trim();
  if (trimmedRoot) {
    const venvPython = findRepoVenvPython(trimmedRoot);
    if (venvPython) return venvPython;
  }
  return "python";
}

/** The target repo's own guardrail configuration file in its main checkout, if it has one. */
export function repoGuardrailConfig(repoRoot: string): string | undefined {
  return ["harness.yaml", "harness.yml", "harness.json"].map((n) => path.join(repoRoot, n)).find((p) => existsSync(p));
}

/** Default directory under the target repo holding cached baseline entries. */
export const defaultBaselineCacheDir = (repoRoot: string): string => path.join(repoRoot, ".turbo", "cache", "baseline");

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

function readEngineVersion(engineRoot: string): string | undefined {
  const versionFile = path.join(engineRoot, "harness", "VERSION");
  try {
    const raw = readFileSync(versionFile, "utf8").replace(/\r\n/g, "\n");
    return sha256Text(raw);
  } catch {
    return undefined;
  }
}

function baselineCacheFile(cacheDir: string, key: BaselineCacheKey): string {
  const digest = sha256Text(
    JSON.stringify({
      schema_version: CACHE_SCHEMA_VERSION,
      layer: key.layer,
      base_commit: key.baseCommit,
      engine_version: key.engineVersion,
      policy_hash: key.policyHash,
    }),
  );
  const shortCommit = key.baseCommit.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 12) || "commit";
  return path.join(cacheDir, `${key.layer}-${shortCommit}-${digest.slice(0, 16)}.json`);
}

function isValidSummary(value: unknown): boolean {
  if (!isRecord(value)) return false;
  for (const field of ["errors", "warnings", "info", "waived", "checks_run", "checks_skipped"]) {
    const n = value[field];
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0) return false;
  }
  return true;
}

function isValidFinding(value: unknown): value is Finding {
  if (!isRecord(value)) return false;
  if (typeof value.rule_id !== "string" || value.rule_id.length === 0) return false;
  if (typeof value.severity !== "string" || value.severity.length === 0) return false;
  if (typeof value.message !== "string") return false;
  if (typeof value.fix_hint !== "string") return false;
  if (value.path !== undefined && typeof value.path !== "string") return false;
  if (value.line !== undefined && value.line !== null && (typeof value.line !== "number" || !Number.isInteger(value.line))) return false;
  if (value.waived_by !== undefined && value.waived_by !== null && typeof value.waived_by !== "string") return false;
  return true;
}

function isValidResult(value: unknown, expectedLayer: GuardrailLayer): value is GuardrailResult {
  if (!isRecord(value)) return false;
  if (value.layer !== expectedLayer) return false;
  if (value.status !== "pass" && value.status !== "fail") return false;
  if (typeof value.exit_code !== "number" || !Number.isInteger(value.exit_code)) return false;
  if (value.summary !== undefined && !isValidSummary(value.summary)) return false;
  if (!Array.isArray(value.findings) || !value.findings.every(isValidFinding)) return false;
  if (value.error !== undefined && typeof value.error !== "string") return false;
  return true;
}

function readCachedBaseline(cacheDir: string, key: BaselineCacheKey): GuardrailBaseline | undefined {
  const filePath = baselineCacheFile(cacheDir, key);
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  if (parsed.schema_version !== CACHE_SCHEMA_VERSION) return undefined;
  if (parsed.layer !== key.layer) return undefined;
  if (parsed.base_commit !== key.baseCommit) return undefined;
  if (parsed.engine_version !== key.engineVersion) return undefined;
  if (parsed.policy_hash !== key.policyHash) return undefined;
  if (typeof parsed.ran_at !== "string" || Number.isNaN(Date.parse(parsed.ran_at))) return undefined;
  if (!isValidResult(parsed.result, key.layer)) return undefined;
  return { result: parsed.result, ran_at: parsed.ran_at };
}

function atomicWriteFile(target: string, contents: string): void {
  const dir = path.dirname(target);
  mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(target)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, contents, "utf8");
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        renameSync(tmp, target);
        return;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (!code || !RETRYABLE_RENAME_CODES.has(code) || attempt === 2) throw e;
      }
    }
  } catch {
    if (existsSync(tmp)) {
      try {
        rmSync(tmp, { force: true });
      } catch {}
    }
  }
}

function writeCachedBaseline(cacheDir: string, key: BaselineCacheKey, baseline: GuardrailBaseline): void {
  if (baseline.result.status === "error") return;
  const entry: CachedBaselineEntry = {
    schema_version: CACHE_SCHEMA_VERSION,
    layer: key.layer,
    base_commit: key.baseCommit,
    engine_version: key.engineVersion,
    policy_hash: key.policyHash,
    ran_at: baseline.ran_at,
    result: baseline.result,
  };
  try {
    atomicWriteFile(baselineCacheFile(cacheDir, key), JSON.stringify(entry) + "\n");
  } catch {}
}

type PolicyHashOutcome =
  | { ok: true; hash: string }
  | { ok: false; exitCode: number; error: string; ms: number };

interface MemoizedPolicyHash {
  hash: string;
  hasExceptions: boolean;
  today: string;
  watchedFiles: string[];
  fingerprint: string;
}

const policyHashMemo = new Map<string, MemoizedPolicyHash>();

function fingerprintWatchedFiles(files: readonly string[]): string {
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(file);
    hash.update("\0");
    try {
      hash.update("F");
      hash.update(readFileSync(file));
    } catch {
      hash.update("M");
    }
    hash.update("\0");
  }
  return hash.digest("hex");
}

async function resolvePolicyHash(
  root: string,
  repoConfig: string | undefined,
  options: { repoRoot?: string; python?: string; today?: string },
): Promise<PolicyHashOutcome> {
  const python = pythonExe(options.python, options.repoRoot);
  const effectiveToday = options.today ?? new Date().toISOString().slice(0, 10);
  const memoKey = JSON.stringify([root, repoConfig ?? "", python]);
  const validTodayFormat = /^\d{4}-\d{2}-\d{2}$/.test(effectiveToday);
  const cached = validTodayFormat ? policyHashMemo.get(memoKey) : undefined;
  if (
    cached &&
    (!cached.hasExceptions || cached.today === effectiveToday) &&
    fingerprintWatchedFiles(cached.watchedFiles) === cached.fingerprint
  ) {
    return { ok: true, hash: cached.hash };
  }
  const args = [
    path.join(root, "harness", "cli.py"),
    "policy-hash",
    "--config",
    path.join(root, "guardrail", "turbo-layer.yaml"),
    "--config-root",
    root,
    ...(repoConfig ? ["--repo-config", repoConfig] : []),
    ...(options.today ? ["--today", options.today] : []),
  ];
  const started = performance.now();
  let stdout = "";
  let stderr = "";
  let exitCode = 0;
  try {
    ({ stdout } = await execFileWithInput(python, args, {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" },
    }));
  } catch (e) {
    const err = e as { code?: unknown; stdout?: string; stderr?: string; message: string };
    const ms = performance.now() - started;
    if (typeof err.code !== "number") return { ok: false, exitCode: -1, error: err.message, ms };
    ({ stdout = "", stderr = "" } = err);
    exitCode = err.code;
  }
  const ms = performance.now() - started;
  if (exitCode !== 0) {
    return { ok: false, exitCode, error: stderr.trim() || "guardrail engine failed to compute policy hash", ms };
  }
  try {
    const json = JSON.parse(stdout) as { policy_hash?: unknown; has_exceptions?: unknown; watched_files?: unknown };
    if (typeof json.policy_hash !== "string" || !json.policy_hash) throw new Error("missing policy_hash");
    if (Array.isArray(json.watched_files) && json.watched_files.every((f): f is string => typeof f === "string") && json.watched_files.length > 0) {
      policyHashMemo.set(memoKey, {
        hash: json.policy_hash,
        hasExceptions: Boolean(json.has_exceptions),
        today: effectiveToday,
        watchedFiles: json.watched_files,
        fingerprint: fingerprintWatchedFiles(json.watched_files),
      });
    }
    return { ok: true, hash: json.policy_hash };
  } catch {
    return { ok: false, exitCode: 2, error: stderr.trim() || "guardrail engine produced invalid policy hash JSON", ms };
  }
}

function scopeInputArgs(changeSummary?: ChangeSummary): { scopeArgs: string[]; stdin?: string } {
  if (changeSummary === undefined) return { scopeArgs: [] };
  return {
    scopeArgs: ["--diff-from", "-"],
    stdin: JSON.stringify({
      files: changeSummary.files,
      modified_existing: changeSummary.modifiedExisting,
      deleted: changeSummary.deleted,
    }),
  };
}

async function runSingleLayerTimed(
  layer: GuardrailLayer,
  worktreePath: string,
  extraArgs: string[],
  options: { repoRoot?: string; python?: string; changeSummary?: ChangeSummary },
): Promise<TimedGuardrailResult> {
  const root = turboRoot();
  const python = pythonExe(options.python, options.repoRoot ?? worktreePath);
  const { scopeArgs, stdin } = scopeInputArgs(options.changeSummary);
  const args = [path.join(root, "harness", "cli.py"), "--repo-root", worktreePath, "check", "--fast", "--format", "json", ...scopeArgs, ...extraArgs];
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
    if (typeof err.code !== "number") return { layer, ms: elapsed, result: { layer, status: "error", exit_code: -1, findings: [], error: err.message } };
    ({ stdout = "", stderr = "" } = err);
    exitCode = err.code;
  }
  const elapsed = performance.now() - started;
  try {
    const json = JSON.parse(stdout) as { status: "pass" | "fail"; exit_code: number; summary: GuardrailResult["summary"]; findings: Finding[] };
    return { layer, ms: elapsed, result: { layer, status: json.status, exit_code: json.exit_code, summary: json.summary, findings: json.findings } };
  } catch {
    return { layer, ms: elapsed, result: { layer, status: "error", exit_code: exitCode, findings: [], error: stderr.trim() || "guardrail engine produced no JSON" } };
  }
}

async function runSeparateLayersTimed(
  worktreePath: string,
  options: { repoRoot?: string; python?: string; changeSummary?: ChangeSummary },
): Promise<TimedGuardrailResult[]> {
  const root = turboRoot();
  const repoConfig = options.repoRoot ? repoGuardrailConfig(options.repoRoot) : undefined;
  const turboArgs = ["--config", path.join(root, "guardrail", "turbo-layer.yaml"), "--config-root", root, ...(repoConfig ? ["--repo-config", repoConfig] : [])];
  const [turbo, repo] = await Promise.all([
    runSingleLayerTimed("turbo", worktreePath, turboArgs, options),
    repoConfig && options.repoRoot
      ? runSingleLayerTimed("repo", worktreePath, ["--config", repoConfig, "--config-root", options.repoRoot, "--repo-config", repoConfig], options)
      : undefined,
  ]);
  return repo ? [turbo, repo] : [turbo];
}

async function runLayersOnceTimed(
  worktreePath: string,
  options: { repoRoot?: string; python?: string; changeSummary?: ChangeSummary },
): Promise<TimedGuardrailResult[]> {
  const root = turboRoot();
  const python = pythonExe(options.python, options.repoRoot ?? worktreePath);
  const repoConfig = options.repoRoot ? repoGuardrailConfig(options.repoRoot) : undefined;
  const expectedLayers: GuardrailLayer[] = repoConfig ? ["turbo", "repo"] : ["turbo"];
  const { scopeArgs, stdin } = scopeInputArgs(options.changeSummary);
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

function describeLayer(g: GatedRun): string {
  if (g.status === "error") return `${g.layer} layer error: ${g.error ?? "unknown"}`;
  const rules = [...new Set(g.new_findings.map((f) => f.rule_id))].slice(0, 5).join(", ");
  return `${g.layer} layer ${g.new_errors} new error(s)${rules ? ` (${rules})` : ""}`;
}

/** Format failing or errored guardrail layer runs into one concise reason string. */
export function describeGuardrails(results: GatedRun[]): string {
  const bad = results.filter((g) => g.status === "error" || g.new_errors > 0);
  return `guardrail ${bad.every((g) => g.status === "error") ? "error" : "failed"}: ${bad.map(describeLayer).join("; ")}`;
}

/** What the evidence record keeps of a baseline: counts and when it ran, not its findings. */
export const baselineRecord = (b: GuardrailBaseline) => ({
  layer: b.result.layer,
  status: b.result.status,
  errors: unwaivedErrors(b.result).length,
  ran_at: b.ran_at,
  ...(b.result.error ? { error: b.result.error } : {}),
});

/** Compare each layer's results against the matching layer baseline as a line-number-independent multiset. */
export function gateAgainstBaseline(results: GuardrailResult[], baselines: GuardrailBaseline[]): GatedRun[] {
  return results.map((r) => {
    const fresh = newErrors(r, baselines.find((b) => b.result.layer === r.layer)?.result);
    return { ...r, new_errors: fresh.length, new_findings: fresh };
  });
}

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

async function changeSummaryBetween(repoRoot: string, baseCommit: string, headCommit: string): Promise<ChangeSummary | undefined> {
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

async function changeSummaryInWorkingTree(worktreePath: string, baseCommit?: string): Promise<ChangeSummary | undefined> {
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

function compactBaseline(b: GuardrailBaseline): GuardrailBaseline {
  return {
    ran_at: b.ran_at,
    result: {
      layer: b.result.layer,
      status: b.result.status,
      exit_code: b.result.exit_code,
      ...(b.result.error ? { error: b.result.error } : {}),
      findings: unwaivedErrors(b.result).map((f) => ({
        rule_id: f.rule_id,
        severity: f.severity,
        ...(f.path !== undefined ? { path: f.path } : {}),
        message: f.message,
        fix_hint: "",
      })),
    },
  };
}

function formatSelfCheckCommand(specPath: string): string {
  const binPath = path.join(turboRoot(), "dist", "src", "bin.js").replaceAll("\\", "/");
  const normalizedSpec = specPath.replaceAll("\\", "/");
  return `node "${binPath}" self-check --spec "${normalizedSpec}"`;
}

function loadSelfCheckSpec(specPath: string): SelfCheckSpec {
  const parsed = JSON.parse(readFileSync(specPath, "utf8")) as Partial<SelfCheckSpec>;
  if (
    !parsed ||
    typeof parsed !== "object" ||
    parsed.schema_version !== 1 ||
    typeof parsed.repoRoot !== "string" ||
    !parsed.repoRoot.trim() ||
    typeof parsed.worktreePath !== "string" ||
    !parsed.worktreePath.trim() ||
    !Array.isArray(parsed.baselines)
  ) {
    throw new Error(`invalid self-check spec: ${specPath}`);
  }
  return parsed as SelfCheckSpec;
}

function formatSelfCheckReport(results: GatedRun[]): string[] {
  const lines: string[] = [];
  const errored = results.filter((r) => r.status === "error");
  if (errored.length > 0) {
    for (const r of errored) lines.push(`self-check error (${r.layer} layer): ${r.error ?? "unknown error"}`);
    return lines;
  }
  const failing = results.filter((r) => r.new_errors > 0);
  if (failing.length === 0) {
    const layers = results.map((r) => r.layer).join(", ");
    lines.push(`self-check: PASS (0 new guardrail errors across ${layers})`);
    return lines;
  }
  const total = failing.reduce((sum, r) => sum + r.new_errors, 0);
  lines.push(`self-check: FAIL (${total} new guardrail error(s))`);
  for (const r of failing) {
    lines.push(`Guardrail layer "${r.layer}" (${r.new_errors} new):`);
    for (const f of r.new_findings) {
      const where = f.path ? `${f.path}${f.line ? `:${f.line}` : ""}` : "(whole repository)";
      lines.push(`- Rule ${f.rule_id} at ${where}`);
      lines.push(`  Problem: ${f.message}`);
      lines.push(`  Fix hint: ${f.fix_hint}`);
    }
  }
  return lines;
}

/** Create a deep guardrail gate bound to a target repo checkout and optional engine overrides. */
export function createGuardrailGate(gateOptions: GuardrailGateOptions = {}): GuardrailGate {
  const engineOpts = { repoRoot: gateOptions.repoRoot, python: gateOptions.python };

  async function runUncachedBaseline(worktreePath: string, separateLayers: boolean): Promise<BaselineOutcome> {
    const timed = separateLayers ? await runSeparateLayersTimed(worktreePath, engineOpts) : await runLayersOnceTimed(worktreePath, engineOpts);
    const ran_at = new Date().toISOString();
    return { baselines: timed.map((t) => ({ result: t.result, ran_at })), timed, cached: false };
  }

  return {
    async prepareBaseline(worktreePath: string, options: BaselineOptions = {}): Promise<BaselineOutcome> {
      const separateLayers = Boolean(options.separateLayers);
      if (separateLayers || options.cache === false) return runUncachedBaseline(worktreePath, separateLayers);

      const cacheDir = gateOptions.cacheDir ?? (gateOptions.repoRoot ? defaultBaselineCacheDir(gateOptions.repoRoot) : undefined);
      if (!cacheDir) return runUncachedBaseline(worktreePath, false);

      const root = turboRoot();
      const baseCommit = await resolveBaseCommit(worktreePath, options.baseCommit);
      const engineVersion = gateOptions.engineVersion ?? readEngineVersion(root);
      if (!baseCommit || !engineVersion) return runUncachedBaseline(worktreePath, false);

      const repoConfig = gateOptions.repoRoot ? repoGuardrailConfig(gateOptions.repoRoot) : undefined;
      const expectedLayers: GuardrailLayer[] = repoConfig ? ["turbo", "repo"] : ["turbo"];
      const policy = await resolvePolicyHash(root, repoConfig, {
        repoRoot: gateOptions.repoRoot ?? worktreePath,
        python: gateOptions.python,
        today: gateOptions.today,
      });
      if (!policy.ok) {
        const ran_at = new Date().toISOString();
        const timed = expectedLayers.map((layer) => ({
          layer,
          ms: policy.ms,
          result: { layer, status: "error" as const, exit_code: policy.exitCode, findings: [], error: policy.error },
        }));
        return { baselines: timed.map((t) => ({ result: t.result, ran_at })), timed, cached: false };
      }

      const keys = new Map<GuardrailLayer, BaselineCacheKey>(
        expectedLayers.map((layer) => [layer, { layer, baseCommit, engineVersion, policyHash: policy.hash }]),
      );

      const hits: { baseline: GuardrailBaseline; timed: TimedGuardrailResult }[] = [];
      let allHit = true;
      for (const layer of expectedLayers) {
        const started = performance.now();
        const cached = readCachedBaseline(cacheDir, keys.get(layer)!);
        const ms = performance.now() - started;
        if (!cached) {
          allHit = false;
          break;
        }
        hits.push({ baseline: cached, timed: { layer, ms, result: cached.result } });
      }
      if (allHit) {
        return { baselines: hits.map((h) => h.baseline), timed: hits.map((h) => h.timed), cached: true };
      }

      const flightKey = JSON.stringify([cacheDir, baseCommit, engineVersion, policy.hash, expectedLayers]);
      const existing = inFlightBaselines.get(flightKey);
      if (existing) {
        const outcome = await existing;
        return { ...outcome, cached: outcome.baselines.every((b) => b.result.status !== "error") };
      }

      const work = (async (): Promise<BaselineOutcome> => {
        const timed = await runLayersOnceTimed(worktreePath, engineOpts);
        const ran_at = new Date().toISOString();
        const baselines = timed.map((item) => {
          const baseline: GuardrailBaseline = { result: item.result, ran_at };
          const key = keys.get(item.layer);
          if (key && item.result.status !== "error") writeCachedBaseline(cacheDir, key, baseline);
          return baseline;
        });
        return { baselines, timed, cached: false };
      })();

      inFlightBaselines.set(flightKey, work);
      try {
        return await work;
      } finally {
        if (inFlightBaselines.get(flightKey) === work) inFlightBaselines.delete(flightKey);
      }
    },

    async evaluate(worktreePath: string, options: EvaluateOptions = {}): Promise<EvaluateOutcome> {
      const changeSummary = options.includeWorkingTree
        ? await changeSummaryInWorkingTree(worktreePath, options.baseCommit)
        : (options.diffAware ?? Boolean(options.baseCommit)) && options.baseCommit
          ? await changeSummaryBetween(worktreePath, options.baseCommit, "HEAD")
          : undefined;
      const runOpts = { ...engineOpts, changeSummary };
      const timed = options.separateLayers ? await runSeparateLayersTimed(worktreePath, runOpts) : await runLayersOnceTimed(worktreePath, runOpts);
      const results = gateAgainstBaseline(
        timed.map((t) => t.result),
        options.baselines ?? [],
      );
      const passed = results.every((r) => r.status !== "error" && r.new_errors === 0);
      return { passed, results, timed };
    },

    stageSelfCheck(runDir, taskId, params) {
      const dir = path.join(runDir, "self-check");
      mkdirSync(dir, { recursive: true });
      const specPath = path.join(dir, `${fileSafe(taskId)}.self-check.json`);
      const compact: SelfCheckSpec = {
        schema_version: 1,
        repoRoot: gateOptions.repoRoot ?? params.worktreePath,
        worktreePath: params.worktreePath,
        ...(params.baseCommit ? { baseCommit: params.baseCommit } : {}),
        baselines: params.baselines.map(compactBaseline),
        ...(gateOptions.python ? { python: gateOptions.python } : {}),
      };
      writeFileSync(specPath, JSON.stringify(compact) + "\n", "utf8");
      return { specPath, command: formatSelfCheckCommand(specPath) };
    },
  };
}

async function resolveWorktreeOverride(rawPath: string): Promise<string> {
  const abs = path.resolve(rawPath);
  try {
    const top = await git(abs, "rev-parse", "--show-toplevel");
    const root = top.stdout.trim();
    if (top.exitCode === 0 && root) return path.resolve(root);
  } catch {}
  return abs;
}

/**
 * Run both guardrail layers on the worktree's changed files against the task's staged baseline snapshot.
 * Strictly read-only: never writes the baseline, policy, cache, worktree, or task run record.
 */
export async function runSelfCheck(
  specPath: string,
  options: { out?: (line: string) => void; worktreePath?: string } = {},
): Promise<SelfCheckOutcome> {
  const out = options.out ?? ((l: string) => console.log(l));
  let spec: SelfCheckSpec;
  try {
    spec = loadSelfCheckSpec(specPath);
  } catch (e) {
    out(`self-check error: ${(e as Error).message}`);
    return { exitCode: 2, results: [] };
  }
  const targetWorktree = options.worktreePath ? await resolveWorktreeOverride(options.worktreePath) : spec.worktreePath;
  const gate = createGuardrailGate({ repoRoot: spec.repoRoot, ...(spec.python ? { python: spec.python } : {}) });
  const { passed, results } = await gate.evaluate(targetWorktree, {
    baseCommit: spec.baseCommit,
    baselines: spec.baselines,
    includeWorkingTree: true,
  });
  for (const line of formatSelfCheckReport(results)) out(line);
  if (results.some((r) => r.status === "error")) return { exitCode: 2, results };
  return { exitCode: passed ? 0 : 1, results };
}
