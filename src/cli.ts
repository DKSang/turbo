import { agentsFor, type AgentBackend } from "./agents.js";
import { runSelfCheck } from "./guardrail.js";
import { swarmHandoff, swarmPrepare, swarmStageHooks } from "./swarm-bridge.js";
import { runTurbo, type TurboOptions } from "./turbo.js";

const USAGE =
  "usage: npm run turbo -- [--agent claude|agy] [--config <path>] [--agy-bin <path>] <target-repo-path>\n" +
  "   or: node dist/src/bin.js self-check --spec <self-check-spec.json> [--worktree <path>]\n" +
  "   or: node dist/src/bin.js swarm prepare <target-repo-path>\n" +
  "   or: node dist/src/bin.js swarm stage-hooks --manifest <path> --task <task-id> --worktree <path>\n" +
  "   or: node dist/src/bin.js swarm handoff --manifest <path> --task <task-id> --worktree <path> [--review-file <path>] [--fix-rounds <n>]";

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

interface ParsedSwarmStageHooksArgs {
  manifestPath: string;
  taskId: string;
  worktreePath: string;
}

interface ParsedSwarmHandoffArgs extends ParsedSwarmStageHooksArgs {
  reviewFile?: string;
  fixRounds?: number;
}

function readFlagValue(argv: string[], index: number, flag: string): { value: string; nextIndex: number } | undefined | null {
  const arg = argv[index]!;
  if (arg === flag) {
    const value = argv[index + 1];
    return value ? { value, nextIndex: index + 1 } : undefined;
  }
  if (arg.startsWith(`${flag}=`)) {
    const value = arg.slice(flag.length + 1);
    return value ? { value, nextIndex: index } : undefined;
  }
  return null;
}

function parseNonNegativeInt(raw: string): number | undefined {
  if (!/^\d+$/.test(raw)) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function parseSelfCheckArgs(argv: string[]): ParsedSelfCheckArgs | undefined {
  let specPath: string | undefined;
  let worktreePath: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const spec = readFlagValue(argv, i, "--spec");
    if (spec !== null) {
      if (!spec || specPath !== undefined) return undefined;
      specPath = spec.value;
      i = spec.nextIndex;
      continue;
    }
    const wt = readFlagValue(argv, i, "--worktree");
    if (wt !== null) {
      if (!wt || worktreePath !== undefined) return undefined;
      worktreePath = wt.value;
      i = wt.nextIndex;
      continue;
    }
    return undefined;
  }
  if (!specPath) return undefined;
  return { specPath, ...(worktreePath ? { worktreePath } : {}) };
}

function parseSwarmPrepareArg(argv: string[]): string | undefined {
  if (argv.length !== 1 || !argv[0] || argv[0].startsWith("-")) return undefined;
  return argv[0];
}

function parseSwarmStageHooksArgs(argv: string[]): ParsedSwarmStageHooksArgs | undefined {
  let manifestPath: string | undefined;
  let taskId: string | undefined;
  let worktreePath: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const manifest = readFlagValue(argv, i, "--manifest");
    if (manifest !== null) {
      if (!manifest || manifestPath !== undefined) return undefined;
      manifestPath = manifest.value;
      i = manifest.nextIndex;
      continue;
    }
    const task = readFlagValue(argv, i, "--task");
    if (task !== null) {
      if (!task || taskId !== undefined) return undefined;
      taskId = task.value;
      i = task.nextIndex;
      continue;
    }
    const wt = readFlagValue(argv, i, "--worktree");
    if (wt !== null) {
      if (!wt || worktreePath !== undefined) return undefined;
      worktreePath = wt.value;
      i = wt.nextIndex;
      continue;
    }
    return undefined;
  }
  if (!manifestPath || !taskId || !worktreePath) return undefined;
  return { manifestPath, taskId, worktreePath };
}

function parseSwarmHandoffArgs(argv: string[]): ParsedSwarmHandoffArgs | undefined {
  let manifestPath: string | undefined;
  let taskId: string | undefined;
  let worktreePath: string | undefined;
  let reviewFile: string | undefined;
  let fixRounds: number | undefined;
  for (let i = 0; i < argv.length; i++) {
    const manifest = readFlagValue(argv, i, "--manifest");
    if (manifest !== null) {
      if (!manifest || manifestPath !== undefined) return undefined;
      manifestPath = manifest.value;
      i = manifest.nextIndex;
      continue;
    }
    const task = readFlagValue(argv, i, "--task");
    if (task !== null) {
      if (!task || taskId !== undefined) return undefined;
      taskId = task.value;
      i = task.nextIndex;
      continue;
    }
    const wt = readFlagValue(argv, i, "--worktree");
    if (wt !== null) {
      if (!wt || worktreePath !== undefined) return undefined;
      worktreePath = wt.value;
      i = wt.nextIndex;
      continue;
    }
    const review = readFlagValue(argv, i, "--review-file");
    if (review !== null) {
      if (!review || reviewFile !== undefined) return undefined;
      reviewFile = review.value;
      i = review.nextIndex;
      continue;
    }
    const rounds = readFlagValue(argv, i, "--fix-rounds");
    if (rounds !== null) {
      if (!rounds || fixRounds !== undefined) return undefined;
      const parsed = parseNonNegativeInt(rounds.value);
      if (parsed === undefined) return undefined;
      fixRounds = parsed;
      i = rounds.nextIndex;
      continue;
    }
    return undefined;
  }
  if (!manifestPath || !taskId || !worktreePath) return undefined;
  return {
    manifestPath,
    taskId,
    worktreePath,
    ...(reviewFile ? { reviewFile } : {}),
    ...(fixRounds !== undefined ? { fixRounds } : {}),
  };
}

function parseCliArgs(argv: string[]): ParsedCliArgs | undefined {
  let agent: AgentBackend = "claude";
  let configPath: string | undefined;
  let agyBin: string | undefined;
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const ag = readFlagValue(argv, i, "--agent");
    if (ag !== null) {
      if (!ag || (ag.value !== "claude" && ag.value !== "agy")) return undefined;
      agent = ag.value;
      i = ag.nextIndex;
      continue;
    }
    const cfg = readFlagValue(argv, i, "--config");
    if (cfg !== null) {
      if (!cfg) return undefined;
      configPath = cfg.value;
      i = cfg.nextIndex;
      continue;
    }
    const bin = readFlagValue(argv, i, "--agy-bin");
    if (bin !== null) {
      if (!bin) return undefined;
      agyBin = bin.value;
      i = bin.nextIndex;
      continue;
    }
    const arg = argv[i]!;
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

/** `turbo [--agent claude|agy] [--config <path>] [--agy-bin <path>] <target-repo-path>`, `self-check`, or `swarm prepare|stage-hooks|handoff`: returns the process exit code. */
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
    if (argv[1] === "stage-hooks") {
      const parsedStage = parseSwarmStageHooksArgs(argv.slice(2));
      if (!parsedStage) {
        out(USAGE);
        return 1;
      }
      return (await swarmStageHooks({ ...parsedStage, out })).exitCode;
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
