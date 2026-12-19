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
    const binaryPath =
      this.binaryPathOverride ?? process.env.CLAUDE_BIN ?? "claude";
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
        const stagedSettingsPath = resolveStagedClaudeSettingsPath(
          turnInput.lease.workDir,
          turnInput.sessionId,
        );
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
