import { homedir } from "node:os";
import path from "node:path";
import { benchmarkGate, DEFAULT_RUNS, formatTable, gateVariants, GateBenchError, toJsonLines } from "./gate-bench.js";

export const DEFAULT_BENCH_REPO = path.join(homedir(), "Code", "turbo-bench", "fma");
export const DEFAULT_BASE = "docs/7867-phase6-fabric-research";
export const DEFAULT_HEAD = "0f4eaecb";

const USAGE = `usage: npm run bench:gate -- [--repo <bench-clone>] [--base <ref>] [--head <ref>] [--runs <n>] [--variant <name>]
defaults: --repo ${DEFAULT_BENCH_REPO} --base ${DEFAULT_BASE} --head ${DEFAULT_HEAD} --runs ${DEFAULT_RUNS} --variant full`;

const FLAGS = ["--repo", "--base", "--head", "--runs", "--variant"];

function parseFlags(argv: string[]): Map<string, string> | undefined {
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i]!, argv[i + 1]];
    if (!FLAGS.includes(flag) || value === undefined) return undefined;
    flags.set(flag, value);
  }
  return flags;
}

/** `bench:gate`: replay the gate on a commit pair of a dedicated clone; returns the process exit code. */
export async function runGateBenchCli(argv: string[], out: (line: string) => void = (l) => console.log(l)): Promise<number> {
  const flags = parseFlags(argv);
  if (!flags) {
    out(USAGE);
    return 1;
  }
  const variantName = flags.get("--variant") ?? "full";
  const variant = gateVariants[variantName];
  if (!variant) {
    out(`unknown variant "${variantName}"; known variants: ${Object.keys(gateVariants).join(", ")}`);
    return 1;
  }
  const runs = Number(flags.get("--runs") ?? DEFAULT_RUNS);
  if (!Number.isInteger(runs) || runs < 1) {
    out(USAGE);
    return 1;
  }
  try {
    const result = await benchmarkGate({
      repo: flags.get("--repo") ?? DEFAULT_BENCH_REPO,
      base: flags.get("--base") ?? DEFAULT_BASE,
      head: flags.get("--head") ?? DEFAULT_HEAD,
      runs,
      variant,
    });
    for (const line of toJsonLines(result)) out(line);
    out("");
    out(formatTable(result));
    return 0;
  } catch (e) {
    if (!(e instanceof GateBenchError)) throw e;
    out(e.message);
    return 1;
  }
}
