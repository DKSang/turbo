import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const PILLARS = [
  {
    id: "S1",
    file: "s1-centralized-team-config.test.ts",
    pillar: "Centralized Team Config",
    benefit: "Shared skills, repo focus, scoped secrets/MCP, append-only hooks",
  },
  {
    id: "S2",
    file: "s2-blueprint-triage-and-fanout.test.ts",
    pillar: "Triage Branching & Fan-Out",
    benefit: "Skip wasted turns & run 5 parallel worktree sandboxes cleanly",
  },
  {
    id: "S3",
    file: "s3-human-and-merge-gates.test.ts",
    pillar: "Human Gates & Auto-Merge",
    benefit: "Pause/followup steering, risk-classified merge, conflict rebase",
  },
  {
    id: "S4",
    file: "s4-components-and-disconnected-qa.test.ts",
    pillar: "Components & Disconnected QA",
    benefit: "Reusable factory overrides & scheduled QA bug-report loop",
  },
  {
    id: "S5",
    file: "s5-worker-economics-and-sandboxes.test.ts",
    pillar: "3-Worker Economics & Sandboxes",
    benefit: "Warm session delta tokens, <100ms status, Docker egress/limits",
  },
  {
    id: "S6",
    file: "s6-external-webhooks-and-automations.test.ts",
    pillar: "External Webhooks & Triggers",
    benefit: "Signed Sentry/GitHub/ADO ingress, replay block, depth guard",
  },
  {
    id: "S7",
    file: "s7-roi-benchmarks-and-self-improvement.test.ts",
    pillar: "ROI, Benchmarks & Self-Improve",
    benefit: "Cost/PR metric, 40-char SHA model swap, SKILL.md PR loop",
  },
];

function extractJsonReport(rawStdout) {
  const trimmed = rawStdout.trim();
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end < start) {
    throw new Error("Vitest JSON reporter produced no parseable JSON object.");
  }
  return JSON.parse(trimmed.slice(start, end + 1));
}

function normalizePath(filePath) {
  return filePath.replaceAll("\\", "/");
}

function pad(value, width) {
  const text = String(value);
  return text.length >= width ? text : text + " ".repeat(width - text.length);
}

function formatDurationMs(ms) {
  if (!Number.isFinite(ms) || ms < 0) {
    return "0ms";
  }
  if (ms >= 1000) {
    return `${(ms / 1000).toFixed(2)}s`;
  }
  return `${Math.round(ms)}ms`;
}

function main() {
  const repoRoot = process.cwd();
  const vitestBin = resolve(repoRoot, "node_modules", "vitest", "vitest.mjs");
  const scenariosDir = resolve(repoRoot, "test", "scenarios");

  if (!existsSync(vitestBin)) {
    console.error(`Missing Vitest entrypoint at ${vitestBin}`);
    process.exit(1);
  }
  if (!existsSync(scenariosDir)) {
    console.error(`Missing scenarios directory at ${scenariosDir}`);
    process.exit(1);
  }

  const run = spawnSync(
    process.execPath,
    [vitestBin, "run", "test/scenarios", "--reporter=json"],
    {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    },
  );

  let report;
  try {
    report = extractJsonReport(run.stdout ?? "");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Failed to parse Vitest JSON output: ${message}`);
    if ((run.stderr ?? "").trim().length > 0) {
      console.error(run.stderr.trim());
    }
    process.exit(1);
  }

  const resultsByFile = new Map();
  for (const testResult of report.testResults ?? []) {
    const normalized = normalizePath(testResult.name ?? "");
    const baseName = normalized.split("/").pop() ?? normalized;
    const assertions = testResult.assertionResults ?? [];
    const passedCount = assertions.filter((a) => a.status === "passed").length;
    const failedCount = assertions.filter((a) => a.status === "failed").length;
    const durationMs = assertions.reduce(
      (sum, a) => sum + (typeof a.duration === "number" ? a.duration : 0),
      0,
    );
    resultsByFile.set(baseName, {
      status: testResult.status,
      totalTests: assertions.length,
      passedCount,
      failedCount,
      durationMs,
    });
  }

  const rows = [];
  let pillarsProven = 0;
  let totalTests = 0;
  let totalPassed = 0;
  let totalFailed = 0;
  let totalDurationMs = 0;

  for (const spec of PILLARS) {
    const found = resultsByFile.get(spec.file);
    if (found === undefined) {
      rows.push({
        id: spec.id,
        status: "[MISSING]",
        pillar: spec.pillar,
        tests: "0/0",
        duration: "-",
        benefit: spec.benefit,
      });
      continue;
    }

    const ok =
      found.status === "passed" &&
      found.totalTests > 0 &&
      found.failedCount === 0 &&
      found.passedCount === found.totalTests;

    if (ok) {
      pillarsProven += 1;
    }
    totalTests += found.totalTests;
    totalPassed += found.passedCount;
    totalFailed += found.failedCount;
    totalDurationMs += found.durationMs;

    rows.push({
      id: spec.id,
      status: ok ? "[PASS]" : "[FAIL]",
      pillar: spec.pillar,
      tests: `${found.passedCount}/${found.totalTests}`,
      duration: formatDurationMs(found.durationMs),
      benefit: spec.benefit,
    });
  }

  const header = [
    pad("ID", 4),
    pad("Status", 9),
    pad("Pillar", 30),
    pad("Tests", 7),
    pad("Duration", 9),
    "Video Benefit",
  ].join(" | ");
  const divider = [
    "-".repeat(4),
    "-".repeat(9),
    "-".repeat(30),
    "-".repeat(7),
    "-".repeat(9),
    "-".repeat(60),
  ].join(" | ");

  console.log("");
  console.log("Open Factory Runtime v0.2.0 — Scenario Scorecard");
  console.log("");
  console.log(`| ${header} |`);
  console.log(`| ${divider} |`);
  for (const row of rows) {
    const line = [
      pad(row.id, 4),
      pad(row.status, 9),
      pad(row.pillar, 30),
      pad(row.tests, 7),
      pad(row.duration, 9),
      row.benefit,
    ].join(" | ");
    console.log(`| ${line} |`);
  }
  console.log("");
  console.log(
    `Summary: ${pillarsProven}/${PILLARS.length} pillars proven | ${totalPassed}/${totalTests} scenario tests passed | ${totalFailed} failed | duration ${formatDurationMs(totalDurationMs)}`,
  );

  const allPassed =
    run.status === 0 &&
    totalTests > 0 &&
    totalFailed === 0 &&
    totalPassed === totalTests &&
    report.success === true;

  process.exit(allPassed ? 0 : 1);
}

main();
