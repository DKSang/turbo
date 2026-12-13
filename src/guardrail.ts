import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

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

export interface GuardrailOptions {
  /** Python executable; defaults to `$TURBO_PYTHON` or `python`. */
  python?: string;
  /**
   * The target repo's main checkout. Its guardrail configuration and declared exceptions are read from here, never
   * from the task worktree (which the agent can edit). Without it only the Turbo layer runs, with no repo exceptions.
   */
  repoRoot?: string;
}

/** The Python executable that runs the engine and the hooks: the given one, else `$TURBO_PYTHON`, else `python`. */
export const pythonExe = (explicit?: string): string => explicit ?? process.env.TURBO_PYTHON ?? "python";

/** The target repo's own guardrail configuration file in its main checkout, if it has one. */
export function repoGuardrailConfig(repoRoot: string): string | undefined {
  return ["harness.yaml", "harness.yml", "harness.json"].map((n) => path.join(repoRoot, n)).find((p) => existsSync(p));
}

async function runEngine(layer: GuardrailLayer, worktreePath: string, extraArgs: string[], options: GuardrailOptions): Promise<GuardrailResult> {
  const root = turboRoot();
  const python = pythonExe(options.python);
  const args = [path.join(root, "harness", "cli.py"), "--repo-root", worktreePath, "check", "--fast", "--format", "json", ...extraArgs];
  let stdout = "";
  let stderr = "";
  let exitCode = 0;
  try {
    ({ stdout } = await execFileAsync(python, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: { ...process.env, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" } }));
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

export const guardrailsPassed = (results: GuardrailResult[]): boolean => results.every((r) => r.status === "pass");
