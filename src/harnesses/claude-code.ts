import type {
  HarnessAdapter,
  HarnessDriver,
  HarnessTurnInput,
  HarnessTurnResult,
} from "../contracts/index.js";
import {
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

  constructor(options: ClaudeCodeAdapterOptions = {}) {
    this.binaryPathOverride = options.binaryPath;
  }

  async runTurn(input: HarnessTurnInput): Promise<HarnessTurnResult> {
    const binaryPath =
      this.binaryPathOverride ?? process.env.CLAUDE_BIN ?? "claude";
    const effectiveModel =
      input.model ?? input.worker.model ?? input.worker.harness?.model;

    return runNdjsonHarnessTurn(input, {
      binaryPath,
      activePidsBySession: this.activePidsBySession,
      buildArgs: (turnInput, assembledSystemPrompt) => {
        const args: string[] = [
          "-p",
          "--output-format",
          "stream-json",
          "--verbose",
        ];
        if (effectiveModel !== undefined && effectiveModel.length > 0) {
          args.push("--model", effectiveModel);
        }
        if (turnInput.resumeSession === true && turnInput.sessionId.length > 0) {
          args.push("--resume", turnInput.sessionId);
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
    terminateActiveSession(this.activePidsBySession, sessionId);
  }
}
