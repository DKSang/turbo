import { agentsFor, type AgentBackend } from "./agents.js";
import { runSelfCheck } from "./guardrail.js";
import { swarmHandoff, swarmPrepare } from "./swarm-bridge.js";
import { runTurbo, type TurboOptions } from "./turbo.js";

const USAGE =
  "usage: npm run turbo -- [--agent claude|agy] [--config <path>] [--agy-bin <path>] <target-repo-path>\n" +
  "   or: node dist/src/bin.js self-check --spec <self-check-spec.json> [--worktree <path>]\n" +
  "   or: node dist/src/bin.js swarm prepare <target-repo-path>\n" +
  "   or: node dist/src/bin.js swarm handoff --manifest <path> --task <task-id> --worktree <path> [--review-file <path>]";

interface ParsedCliArgs {
  target: string;
  agent: AgentBackend;
  configPath?: string;
  agyBin?: string;
}

interface ParsedSelfCheckArgs {
  specPath: string;
  worktreePath?: string;
}

function parseSelfCheckArgs(argv: string[]): ParsedSelfCheckArgs | undefined {
  let specPath: string | undefined;
  let worktreePath: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--spec" || arg.startsWith("--spec=")) {
      const value = arg === "--spec" ? argv[++i] : arg.slice("--spec=".length);
      if (!value || specPath !== undefined) return undefined;
      specPath = value;
      continue;
    }
    if (arg === "--worktree" || arg.startsWith("--worktree=")) {
      const value = arg === "--worktree" ? argv[++i] : arg.slice("--worktree=".length);
      if (!value || worktreePath !== undefined) return undefined;
      worktreePath = value;
      continue;
    }
    return undefined;
  }
  if (!specPath) return undefined;
  return { specPath, ...(worktreePath ? { worktreePath } : {}) };
}

interface ParsedSwarmHandoffArgs {
  manifestPath: string;
  taskId: string;
  worktreePath: string;
  reviewFile?: string;
}

function parseSwarmPrepareArg(argv: string[]): string | undefined {
  if (argv.length !== 1 || !argv[0] || argv[0].startsWith("-")) return undefined;
  return argv[0];
}

function parseSwarmHandoffArgs(argv: string[]): ParsedSwarmHandoffArgs | undefined {
  let manifestPath: string | undefined;
  let taskId: string | undefined;
  let worktreePath: string | undefined;
  let reviewFile: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--manifest" || arg.startsWith("--manifest=")) {
      const value = arg === "--manifest" ? argv[++i] : arg.slice("--manifest=".length);
      if (!value || manifestPath !== undefined) return undefined;
      manifestPath = value;
      continue;
    }
    if (arg === "--task" || arg.startsWith("--task=")) {
      const value = arg === "--task" ? argv[++i] : arg.slice("--task=".length);
      if (!value || taskId !== undefined) return undefined;
      taskId = value;
      continue;
    }
    if (arg === "--worktree" || arg.startsWith("--worktree=")) {
      const value = arg === "--worktree" ? argv[++i] : arg.slice("--worktree=".length);
      if (!value || worktreePath !== undefined) return undefined;
      worktreePath = value;
      continue;
    }
    if (arg === "--review-file" || arg.startsWith("--review-file=")) {
      const value = arg === "--review-file" ? argv[++i] : arg.slice("--review-file=".length);
      if (!value || reviewFile !== undefined) return undefined;
      reviewFile = value;
      continue;
    }
    return undefined;
  }
  if (!manifestPath || !taskId || !worktreePath) return undefined;
  return { manifestPath, taskId, worktreePath, ...(reviewFile ? { reviewFile } : {}) };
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

/** `turbo [--agent claude|agy] [--config <path>] [--agy-bin <path>] <target-repo-path>`, `self-check`, or `swarm prepare|handoff`: returns the process exit code. */
export async function runCli(argv: string[], options: Omit<TurboOptions, "targetRepo"> = {}): Promise<number> {
  const out = options.out ?? ((l: string) => console.log(l));
  if (argv[0] === "self-check") {
    const parsedSelfCheck = parseSelfCheckArgs(argv.slice(1));
    if (!parsedSelfCheck) {
      out(USAGE);
      return 2;
    }
    return (await runSelfCheck(parsedSelfCheck.specPath, { out, ...(parsedSelfCheck.worktreePath ? { worktreePath: parsedSelfCheck.worktreePath } : {}) })).exitCode;
  }
  if (argv[0] === "swarm") {
    if (argv[1] === "prepare") {
      const targetRepo = parseSwarmPrepareArg(argv.slice(2));
      if (!targetRepo) {
        out(USAGE);
        return 1;
      }
      return (await swarmPrepare({ targetRepo, out })).exitCode;
    }
    if (argv[1] === "handoff") {
      const parsedHandoff = parseSwarmHandoffArgs(argv.slice(2));
      if (!parsedHandoff) {
        out(USAGE);
        return 1;
      }
      return (await swarmHandoff({ ...parsedHandoff, out })).exitCode;
    }
    out(USAGE);
    return 1;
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
