import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import type {
  HarnessAdapter,
  HarnessDriver,
  HarnessTurnInput,
  HarnessTurnResult,
} from "../contracts/index.js";
import {
  resolveStagedClaudeSettingsPath,
  runNdjsonHarnessTurn,
  terminateActiveSession,
} from "./stream.js";

export interface ClaudeCodeAdapterOptions {
  readonly binaryPath?: string;
}

function getEnvCaseInsensitive(name: string): string | undefined {
  const direct = process.env[name];
  if (direct !== undefined) {
    return direct;
  }
  const upper = name.toUpperCase();
  for (const [key, val] of Object.entries(process.env)) {
    if (key.toUpperCase() === upper && val !== undefined) {
      return val;
    }
  }
  return undefined;
}

function isExecutableFile(filePath: string): boolean {
  if (!existsSync(filePath)) {
    return false;
  }
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function findClaudeOnPath(): string | undefined {
  const pathEnv = getEnvCaseInsensitive("PATH");
  if (pathEnv === undefined || pathEnv.trim().length === 0) {
    return undefined;
  }
  const pathExts =
    process.platform === "win32"
      ? (getEnvCaseInsensitive("PATHEXT") ?? ".EXE;.CMD;.BAT;.COM")
          .split(";")
          .map((ext) => ext.trim().toLowerCase())
          .filter((ext) => ext.length > 0)
      : [""];
  const candidates =
    process.platform === "win32"
      ? ["claude", ...pathExts.map((ext) => `claude${ext}`)]
      : ["claude"];

  for (const rawDir of pathEnv.split(delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
    if (dir.length === 0) {
      continue;
    }
    for (const candidate of candidates) {
      const fullPath = join(dir, candidate);
      if (isExecutableFile(fullPath)) {
        return fullPath;
      }
    }
  }
  return undefined;
}

/**
 * Resolves the `claude` CLI binary path, preferring explicit overrides, then `PATH`,
 * then `~/.local/bin/claude(.exe)`, falling back to `"claude"`.
 */
export function resolveClaudeBinaryPath(binaryPathOverride?: string): string {
  if (binaryPathOverride !== undefined && binaryPathOverride.trim().length > 0) {
    return binaryPathOverride;
  }
  const envBin = process.env.CLAUDE_BIN;
  if (envBin !== undefined && envBin.trim().length > 0) {
    return envBin.trim();
  }
  if (findClaudeOnPath() !== undefined) {
    return "claude";
  }
  const localFileName = process.platform === "win32" ? "claude.exe" : "claude";
  const homeBase = homedir();
  const localBin = join(homeBase, ".local", "bin", localFileName);
  if (isExecutableFile(localBin)) {
    return localBin;
  }
  return "claude";
}

/**
 * Harness adapter driving the `claude` CLI in NDJSON `stream-json` mode
 * with warm session resumption (`--resume`) and hook enforcement.
 */
export class ClaudeCodeAdapter implements HarnessAdapter {
  readonly driver: HarnessDriver = "claude-code";
  private readonly binaryPathOverride?: string;
  private readonly activePidsBySession = new Map<string, number>();
  private readonly activeKillersBySession = new Map<string, () => void>();

  constructor(options: ClaudeCodeAdapterOptions = {}) {
    this.binaryPathOverride = options.binaryPath;
  }

  async runTurn(input: HarnessTurnInput): Promise<HarnessTurnResult> {
    const binaryPath = resolveClaudeBinaryPath(this.binaryPathOverride);
    const effectiveModel =
      input.model ?? input.worker.model ?? input.worker.harness?.model;
    const effectiveReasoning =
      input.reasoningLevel ?? input.worker.harness?.reasoningLevel;

    return runNdjsonHarnessTurn(input, {
      driver: this.driver,
      binaryPath,
      activePidsBySession: this.activePidsBySession,
      activeKillersBySession: this.activeKillersBySession,
      buildArgs: (turnInput, assembledSystemPrompt, mcpConfigPath) => {
        const args: string[] = [
          "-p",
          "--output-format",
          "stream-json",
          "--verbose",
          "--permission-mode",
          "auto",
        ];
        if (effectiveModel !== undefined && effectiveModel.length > 0) {
          args.push("--model", effectiveModel);
        }
        if (effectiveReasoning !== undefined && effectiveReasoning.length > 0) {
          args.push("--effort", effectiveReasoning);
        }
        if (turnInput.resumeSession === true && turnInput.sessionId.length > 0) {
          args.push("--resume", turnInput.sessionId);
        }
        const stagedSettingsPath =
          resolveStagedClaudeSettingsPath(
            turnInput.lease.workDir,
            turnInput.sessionId,
          ) ??
          (turnInput.hooks.sessionId !== turnInput.sessionId
            ? resolveStagedClaudeSettingsPath(
                turnInput.lease.workDir,
                turnInput.hooks.sessionId,
              )
            : undefined);
        if (stagedSettingsPath !== undefined) {
          args.push("--settings", stagedSettingsPath);
        }
        if (mcpConfigPath !== undefined) {
          args.push("--mcp-config", mcpConfigPath);
        }
        if (assembledSystemPrompt.length > 0) {
          args.push("--append-system-prompt", assembledSystemPrompt);
        }
        return args;
      },
      buildStdinPayload: (turnInput) => turnInput.prompt,
    });
  }

  async closeSession(sessionId: string): Promise<void> {
    terminateActiveSession(
      this.activePidsBySession,
      sessionId,
      this.activeKillersBySession,
    );
  }
}
