import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileSafe } from "./evidence.js";
import {
  changeSummaryInWorkingTree,
  gateAgainstBaseline,
  guardrailsPassed,
  runGuardrailsOnce,
  turboRoot,
  type GatedRun,
  type GuardrailBaseline,
} from "./guardrail.js";

/** Read-only specification staged in the protected run folder for an agent's guardrail self-check. */
export interface SelfCheckSpec {
  schema_version: 1;
  repoRoot: string;
  worktreePath: string;
  baseCommit?: string;
  baselines: GuardrailBaseline[];
  python?: string;
}

/** Result returned by {@link runSelfCheck}. */
export interface SelfCheckOutcome {
  exitCode: number;
  results: GatedRun[];
}

function compactBaseline(b: GuardrailBaseline): GuardrailBaseline {
  return {
    ran_at: b.ran_at,
    result: {
      layer: b.result.layer,
      status: b.result.status,
      exit_code: b.result.exit_code,
      ...(b.result.error ? { error: b.result.error } : {}),
      findings: b.result.findings
        .filter((f) => f.severity === "error" && !f.waived_by)
        .map((f) => ({
          rule_id: f.rule_id,
          severity: f.severity,
          ...(f.path !== undefined ? { path: f.path } : {}),
          message: f.message,
          fix_hint: "",
        })),
    },
  };
}

/** Write the task's read-only self-check spec into the protected run folder and return its path. */
export function writeSelfCheckSpec(runDir: string, taskId: string, spec: SelfCheckSpec): string {
  const dir = path.join(runDir, "self-check");
  mkdirSync(dir, { recursive: true });
  const specPath = path.join(dir, `${fileSafe(taskId)}.self-check.json`);
  const compact: SelfCheckSpec = {
    ...spec,
    baselines: spec.baselines.map(compactBaseline),
  };
  writeFileSync(specPath, JSON.stringify(compact) + "\n", "utf8");
  return specPath;
}

/** Format the shell command an Implementer or Reviewer runs inside its worktree for a read-only guardrail self-check. */
export function formatSelfCheckCommand(specPath: string): string {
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

/**
 * Run both guardrail layers on the worktree's changed files against the task's staged baseline snapshot.
 * Strictly read-only: never writes the baseline, policy, cache, worktree, or task run record.
 */
export async function runSelfCheck(specPath: string, options: { out?: (line: string) => void } = {}): Promise<SelfCheckOutcome> {
  const out = options.out ?? ((l: string) => console.log(l));
  let spec: SelfCheckSpec;
  try {
    spec = loadSelfCheckSpec(specPath);
  } catch (e) {
    out(`self-check error: ${(e as Error).message}`);
    return { exitCode: 2, results: [] };
  }
  const changeSummary = await changeSummaryInWorkingTree(spec.worktreePath, spec.baseCommit);
  const raw = await runGuardrailsOnce(spec.worktreePath, {
    repoRoot: spec.repoRoot,
    changeSummary,
    ...(spec.python ? { python: spec.python } : {}),
  });
  const results = gateAgainstBaseline(raw, spec.baselines);
  for (const line of formatSelfCheckReport(results)) out(line);
  if (results.some((r) => r.status === "error")) return { exitCode: 2, results };
  return { exitCode: guardrailsPassed(raw, spec.baselines) ? 0 : 1, results };
}
