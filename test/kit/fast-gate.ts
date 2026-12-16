import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  createGuardrailGate,
  gateAgainstBaseline,
  type Finding,
  type GuardrailBaseline,
  type GuardrailGate,
  type GuardrailResult,
} from "../../src/guardrail.js";

const IGNORED_DIRS = new Set([".git", ".sandcastle", ".turbo", ".agents", ".scratch", "node_modules"]);
const NOQA_RE = /#\s*noqa(?:\s|$)/;

function scanNoqaFindings(worktreePath: string): Finding[] {
  const findings: Finding[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, rel);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".py")) continue;
      const lines = readFileSync(full, "utf8").split(/\r?\n/);
      lines.forEach((line, idx) => {
        if (!NOQA_RE.test(line)) return;
        findings.push({
          rule_id: "L2.ESC.BLANKET_SUPPRESSION",
          severity: "error",
          path: rel,
          line: idx + 1,
          message: "Blanket `# noqa` without a specific rule code is forbidden.",
          fix_hint: "Specify an explicit rule code instead of a blanket `# noqa`.",
        });
      });
    }
  };
  walk(worktreePath, "");
  return findings;
}

function buildTurboResult(worktreePath: string): GuardrailResult {
  const findings = scanNoqaFindings(worktreePath);
  const errors = findings.length;
  return {
    layer: "turbo",
    status: errors > 0 ? "fail" : "pass",
    exit_code: errors > 0 ? 1 : 0,
    summary: { errors, warnings: 0, info: 0, waived: 0, checks_run: 1, checks_skipped: 0 },
    findings,
  };
}

/** Lightweight in-process GuardrailGate test double for non-guardrail flow tests. */
export function fastGuardrailGate(repoRoot: string): GuardrailGate {
  const real = createGuardrailGate({ repoRoot });
  return {
    async prepareBaseline(worktreePath) {
      const result = buildTurboResult(worktreePath);
      const ran_at = new Date().toISOString();
      const baselines: GuardrailBaseline[] = [{ result, ran_at }];
      return { baselines, timed: [{ layer: "turbo", ms: 0, result }], cached: true };
    },
    async evaluate(worktreePath, options = {}) {
      const result = buildTurboResult(worktreePath);
      const results = gateAgainstBaseline([result], options.baselines ?? []);
      const passed = results.every((r) => r.status !== "error" && r.new_errors === 0);
      return { passed, results, timed: [{ layer: "turbo", ms: 0, result }] };
    },
    stageSelfCheck(runDir, taskId, params) {
      return real.stageSelfCheck(runDir, taskId, params);
    },
  };
}
