import { agentsFor, type AgentBackend } from "./agents.js";
import { runSelfCheck } from "./self-check.js";
import { runTurbo, type TurboOptions } from "./turbo.js";

const USAGE =
  "usage: npm run turbo -- [--agent claude|agy] [--config <path>] [--agy-bin <path>] <target-repo-path>\n" +
  "   or: node dist/src/bin.js self-check --spec <self-check-spec.json>";

interface ParsedCliArgs {
  target: string;
  agent: AgentBackend;
  configPath?: string;
  agyBin?: string;
}

function parseSelfCheckSpecArg(argv: string[]): string | undefined {
  let specPath: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--spec" || arg.startsWith("--spec=")) {
      const value = arg === "--spec" ? argv[++i] : arg.slice("--spec=".length);
      if (!value || specPath !== undefined) return undefined;
      specPath = value;
      continue;
    }
    return undefined;
  }
  return specPath;
}

function parseCliArgs(argv: string[]): ParsedCliArgs | undefined {
  let agent: AgentBackend = "claude";
  let configPath: string | undefined;
  let agyBin: string | undefined;
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--agent" || arg.startsWith("--agent=")) {
      const value = arg === "--agent" ? argv[++i] : arg.slice("--agent=".length);
      if (value !== "claude" && value !== "agy") return undefined;
      agent = value;
      continue;
    }
    if (arg === "--config" || arg.startsWith("--config=")) {
      const value = arg === "--config" ? argv[++i] : arg.slice("--config=".length);
      if (!value) return undefined;
      configPath = value;
      continue;
    }
    if (arg === "--agy-bin" || arg.startsWith("--agy-bin=")) {
      const value = arg === "--agy-bin" ? argv[++i] : arg.slice("--agy-bin=".length);
      if (!value) return undefined;
      agyBin = value;
      continue;
    }
    if (arg.startsWith("-")) return undefined;
    positional.push(arg);
  }

  if (positional.length !== 1) return undefined;
  return {
    target: positional[0]!,
    agent,
    ...(configPath ? { configPath } : {}),
    ...(agyBin ? { agyBin } : {}),
  };
}

/** `turbo [--agent claude|agy] [--config <path>] [--agy-bin <path>] <target-repo-path>` or `self-check --spec <path>`: returns the process exit code. */
export async function runCli(argv: string[], options: Omit<TurboOptions, "targetRepo"> = {}): Promise<number> {
  const out = options.out ?? ((l: string) => console.log(l));
  if (argv[0] === "self-check") {
    const specPath = parseSelfCheckSpecArg(argv.slice(1));
    if (!specPath) {
      out(USAGE);
      return 2;
    }
    return (await runSelfCheck(specPath, { out })).exitCode;
  }
  const parsed = parseCliArgs(argv);
  if (!parsed) {
    out(USAGE);
    return 1;
  }
  let agents = options.agents;
  if (!agents && (parsed.agent === "agy" || parsed.configPath)) {
    try {
      agents = agentsFor(parsed.agent, {
        ...(parsed.configPath ? { configPath: parsed.configPath } : {}),
        ...(parsed.agyBin ? { bin: parsed.agyBin } : {}),
      });
    } catch (e) {
      out(`turbo: ${(e as Error).message}`);
      return 1;
    }
  }
  return (await runTurbo({ ...options, ...(agents ? { agents } : {}), targetRepo: parsed.target, out })).exitCode;
}
