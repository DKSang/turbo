import { existsSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { git, gitWithin } from "./git.js";
import {
  changedFilesBetween,
  gateAgainstBaseline,
  runCachedLayerBaseline,
  runGuardrail,
  runGuardrailsOnceTimed,
  runRepoGuardrail,
  type GateInput,
  type GuardrailBaseline,
  type GuardrailLayer,
  type GuardrailResult,
} from "./guardrail.js";
import { ensureExcluded } from "./target-repo.js";
import { removeWorktree } from "./worktree.js";

export class GateBenchError extends Error {}

export const DEFAULT_RUNS = 3;

export interface TimedLayer {
  layer: GuardrailLayer;
  ms: number;
  result: GuardrailResult;
}

/**
 * A way to run the guardrail baseline (on `input.base`) and the gate (on `input.head`), timed per layer: the two phases of
 * a {@link Gate} kept apart so each can be measured. Tickets that speed the gate up add a variant to `gateVariants` and
 * compare it with `full`.
 */
export interface GateVariant {
  name: string;
  baseline(input: GateInput): Promise<TimedLayer[]>;
  gate(input: GateInput): Promise<TimedLayer[]>;
}

const timed = async <T>(run: () => Promise<T>) => {
  const start = performance.now();
  const value = await run();
  return { value, ms: performance.now() - start };
};

const runBothLayers = (tree: "base" | "head") => async (input: GateInput): Promise<TimedLayer[]> => {
  const { repoRoot } = input;
  const worktreePath = input[tree].worktree;
  const options = { repoRoot };
  const [turbo, repo] = await Promise.all([timed(() => runGuardrail(worktreePath, options)), timed(() => runRepoGuardrail(worktreePath, repoRoot, options))]);
  return [{ layer: "turbo", ms: turbo.ms, result: turbo.value }, ...(repo.value ? [{ layer: "repo" as const, ms: repo.ms, result: repo.value }] : [])];
};

const excludedBenchRepos = new Set<string>();

const runCachedBaseLayers = async (input: GateInput): Promise<TimedLayer[]> => {
  const { repoRoot, base } = input;
  if (!excludedBenchRepos.has(repoRoot)) {
    await ensureExcluded(repoRoot, [".turbo/"]);
    excludedBenchRepos.add(repoRoot);
  }
  const options = { repoRoot, baseCommit: base.commit };
  const [turbo, repo] = await Promise.all([
    timed(() => runCachedLayerBaseline("turbo", base.worktree, options)),
    timed(() => runCachedLayerBaseline("repo", base.worktree, options)),
  ]);
  return [{ layer: "turbo", ms: turbo.ms, result: turbo.value!.result }, ...(repo.value ? [{ layer: "repo" as const, ms: repo.ms, result: repo.value.result }] : [])];
};

const runChangedHeadLayers = async (input: GateInput): Promise<TimedLayer[]> => {
  const { repoRoot, base, head } = input;
  const files = await changedFilesBetween(repoRoot, base.commit, head.commit);
  const options = { repoRoot, files };
  const [turbo, repo] = await Promise.all([timed(() => runGuardrail(head.worktree, options)), timed(() => runRepoGuardrail(head.worktree, repoRoot, options))]);
  return [{ layer: "turbo", ms: turbo.ms, result: turbo.value }, ...(repo.value ? [{ layer: "repo" as const, ms: repo.ms, result: repo.value }] : [])];
};

const runBaseRulesOnceLayers = (tree: "base" | "head") => async (input: GateInput): Promise<TimedLayer[]> =>
  runGuardrailsOnceTimed(input[tree].worktree, { repoRoot: input.repoRoot });

/** What Turbo does today: both layers in parallel, each over the whole tree, for the baseline and for every gate. */
export const fullGateVariant: GateVariant = { name: "full", baseline: runBothLayers("base"), gate: runBothLayers("head") };

/** Like {@link fullGateVariant}, but reuses the per-base-commit disk baseline cache for each layer. */
export const cachedBaselineGateVariant: GateVariant = { name: "cached-baseline", baseline: runCachedBaseLayers, gate: runBothLayers("head") };

/** Like {@link fullGateVariant}, but scopes file-scoped checks on head to files changed since `base.commit`. */
export const changedFilesGateVariant: GateVariant = { name: "changed-files", baseline: runBothLayers("base"), gate: runChangedHeadLayers };

/** Like {@link fullGateVariant}, but runs both layers in one engine invocation so shared base rules execute once. */
export const baseRulesOnceGateVariant: GateVariant = {
  name: "base-rules-once",
  baseline: runBaseRulesOnceLayers("base"),
  gate: runBaseRulesOnceLayers("head"),
};

export const gateVariants: Record<string, GateVariant> = {
  [fullGateVariant.name]: fullGateVariant,
  [cachedBaselineGateVariant.name]: cachedBaselineGateVariant,
  [changedFilesGateVariant.name]: changedFilesGateVariant,
  [baseRulesOnceGateVariant.name]: baseRulesOnceGateVariant,
};

export type MeasuredLayer = GuardrailLayer | "wall";

export interface Measurement {
  variant: string;
  repo: string;
  base: string;
  head: string;
  phase: "baseline" | "gate";
  layer: MeasuredLayer;
  runs_ms: number[];
  median_ms: number;
  min_ms: number;
  max_ms: number;
  new_findings?: number;
}

export interface GateBenchResult {
  measurements: Measurement[];
}

export interface GateBenchOptions {
  repo: string;
  base: string;
  head: string;
  runs?: number;
  variant?: GateVariant;
}

export const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

async function resolveCommit(repo: string, ref: string): Promise<string> {
  for (const candidate of [ref, `origin/${ref}`]) {
    const found = await git(repo, "rev-parse", "--verify", "-q", `${candidate}^{commit}`);
    if (found.exitCode === 0) return found.stdout.trim();
  }
  throw new GateBenchError(`cannot find commit or branch "${ref}" in ${repo}`);
}

async function requireCleanRepo(repo: string): Promise<void> {
  if (!existsSync(repo)) throw new GateBenchError(`bench repo does not exist: ${repo}`);
  const status = await git(repo, "status", "--porcelain");
  if (status.exitCode !== 0) throw new GateBenchError(`not a git repository: ${repo}`);
  if (status.stdout.trim() !== "") throw new GateBenchError(`refusing to run: ${repo} has uncommitted changes; point the bench at a dedicated clone`);
}

const worktreeBeside = (repo: string): string => path.join(path.dirname(repo), `${path.basename(repo)}-gate-worktree`);

async function inGateWorktree<T>(repo: string, head: string, use: (worktreePath: string) => Promise<T>): Promise<T> {
  const target = worktreeBeside(repo);
  await removeWorktree(repo, target);
  const add = await git(repo, "-c", "core.longpaths=true", "worktree", "add", "--detach", target, head);
  if (add.exitCode !== 0) throw new GateBenchError(`could not create the gate worktree at ${target}`);
  try {
    return await use(target);
  } finally {
    await removeWorktree(repo, target);
  }
}

async function repeat<T>(runs: number, run: () => Promise<T>): Promise<{ value: T; wall_ms: number }[]> {
  const results: { value: T; wall_ms: number }[] = [];
  for (let i = 0; i < runs; i++) {
    const { value, ms } = await timed(run);
    results.push({ value, wall_ms: ms });
  }
  return results;
}

const failedLayers = (layers: TimedLayer[]) => layers.filter((l) => l.result.status === "error");

function summarise(
  context: Pick<Measurement, "variant" | "repo" | "base" | "head" | "phase">,
  layer: MeasuredLayer,
  runs_ms: number[],
  new_findings?: number,
): Measurement {
  return {
    ...context,
    layer,
    runs_ms,
    median_ms: median(runs_ms),
    min_ms: Math.min(...runs_ms),
    max_ms: Math.max(...runs_ms),
    ...(new_findings === undefined ? {} : { new_findings }),
  };
}

function measurePhase(
  context: Pick<Measurement, "variant" | "repo" | "base" | "head" | "phase">,
  runs: { value: TimedLayer[]; wall_ms: number }[],
  newFindingsOf?: (layers: TimedLayer[]) => Map<GuardrailLayer, number>,
): Measurement[] {
  const last = runs[runs.length - 1]!.value;
  const fresh = newFindingsOf?.(last);
  const perLayer = last.map((l) => summarise(context, l.layer, runs.map((r) => r.value.find((x) => x.layer === l.layer)!.ms), fresh?.get(l.layer)));
  const wall = summarise(context, "wall", runs.map((r) => r.wall_ms), fresh && [...fresh.values()].reduce((a, b) => a + b, 0));
  return [...perLayer, wall];
}

/**
 * Replay the guardrail baseline on `base` and one gate on `head` with no agent, `runs` times each, and measure every
 * layer. The clone at `repo` is moved to the base commit (detached), so it must have no uncommitted changes and should be a
 * dedicated clone; the head tree is checked out in a throwaway worktree beside it.
 */
export async function benchmarkGate(options: GateBenchOptions): Promise<GateBenchResult> {
  const { repo, runs = DEFAULT_RUNS, variant = fullGateVariant } = options;
  await requireCleanRepo(repo);
  const baseCommit = await resolveCommit(repo, options.base);
  const headCommit = await resolveCommit(repo, options.head);
  const checkout = await gitWithin(repo, 0, "-c", "core.longpaths=true", "checkout", "-q", "--detach", baseCommit);
  if (checkout.exitCode !== 0) throw new GateBenchError(`could not check out ${baseCommit} in ${repo}`);
  const context = { variant: variant.name, repo, base: baseCommit, head: headCommit };
  const base = { commit: baseCommit, worktree: repo };
  const baselineRuns = await repeat(runs, () => variant.baseline({ repoRoot: repo, base, head: base }));
  const baselines: GuardrailBaseline[] = baselineRuns[baselineRuns.length - 1]!.value.map((l) => ({ result: l.result, ran_at: new Date().toISOString() }));
  const gateRuns = await inGateWorktree(repo, headCommit, (headWorktree) => repeat(runs, () => variant.gate({ repoRoot: repo, base, head: { commit: headCommit, worktree: headWorktree } })));

  const broken = [...baselineRuns, ...gateRuns].flatMap((r) => failedLayers(r.value));
  if (broken.length > 0) throw new GateBenchError(`the ${broken[0]!.layer} layer failed to run: ${broken[0]!.result.error ?? "no detail"}`);

  const newFindingsOf = (layers: TimedLayer[]) =>
    new Map(gateAgainstBaseline(layers.map((l) => l.result), baselines).map((g) => [g.layer, g.new_errors] as const));
  return {
    measurements: [
      ...measurePhase({ ...context, phase: "baseline" }, baselineRuns),
      ...measurePhase({ ...context, phase: "gate" }, gateRuns, newFindingsOf),
    ],
  };
}

export const toJsonLines = (result: GateBenchResult): string[] => result.measurements.map((m) => JSON.stringify(m));

export function formatTable(result: GateBenchResult): string {
  const header = ["phase", "layer", "median ms", "min ms", "max ms", "new findings"];
  const rows = result.measurements.map((m) => [m.phase, m.layer, String(Math.round(m.median_ms)), String(Math.round(m.min_ms)), String(Math.round(m.max_ms)), m.new_findings === undefined ? "" : String(m.new_findings)]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join("  ").trimEnd();
  const first = result.measurements[0];
  const title = first ? `variant ${first.variant}, ${first.runs_ms.length} runs, ${first.base.slice(0, 8)}..${first.head.slice(0, 8)} in ${first.repo}` : "";
  return [title, line(header), ...rows.map(line)].join("\n");
}
