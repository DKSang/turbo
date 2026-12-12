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

export interface GuardrailResult {
  /** Which layer ran: Turbo's own guardrail today; the repo's layer comes later. */
  layer: "turbo";
  status: "pass" | "fail" | "error";
  exit_code: number;
  summary?: { errors: number; warnings: number; info: number; waived: number; checks_run: number; checks_skipped: number };
  findings: Finding[];
  /** Set when the engine itself failed (exit 2, no JSON). */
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
}

/** Run Turbo's guardrail engine (JSON CLI, fast mode) against a worktree. */
export async function runGuardrail(worktreePath: string, options: GuardrailOptions = {}): Promise<GuardrailResult> {
  const root = turboRoot();
  const python = options.python ?? process.env.TURBO_PYTHON ?? "python";
  const args = [
    path.join(root, "harness", "cli.py"),
    "--repo-root", worktreePath,
    "check", "--fast", "--format", "json",
    "--config", path.join(root, "guardrail", "turbo-layer.yaml"),
  ];
  let stdout = "";
  let stderr = "";
  let exitCode = 0;
  try {
    ({ stdout } = await execFileAsync(python, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: { ...process.env, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" } }));
  } catch (e) {
    const err = e as { code?: unknown; stdout?: string; stderr?: string; message: string };
    if (typeof err.code !== "number") return { layer: "turbo", status: "error", exit_code: -1, findings: [], error: err.message };
    ({ stdout = "", stderr = "" } = err);
    exitCode = err.code;
  }
  try {
    const json = JSON.parse(stdout) as { status: "pass" | "fail"; exit_code: number; summary: GuardrailResult["summary"]; findings: Finding[] };
    return { layer: "turbo", status: json.status, exit_code: json.exit_code, summary: json.summary, findings: json.findings };
  } catch {
    return { layer: "turbo", status: "error", exit_code: exitCode, findings: [], error: stderr.trim() || "guardrail engine produced no JSON" };
  }
}

/**
 * Run every guardrail layer against a worktree. The gate passes only when every returned result passes, so a
 * further layer is one more entry in this list.
 */
export async function runGuardrails(worktreePath: string, options: GuardrailOptions = {}): Promise<GuardrailResult[]> {
  return [await runGuardrail(worktreePath, options)];
}
