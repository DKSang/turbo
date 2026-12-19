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

export interface AgyAdapterOptions {
  readonly binaryPath?: string;
}

/**
 * Harness adapter driving the `agy` CLI in NDJSON streaming mode
 * with warm session resumption (`--resume`) and hook enforcement.
 */
export class AgyAdapter implements HarnessAdapter {
  readonly driver: HarnessDriver = "agy";
  private readonly binaryPathOverride?: string;
  private readonly activePidsBySession = new Map<string, number>();
  private readonly activeKillersBySession = new Map<string, () => void>();

  constructor(options: AgyAdapterOptions = {}) {
    this.binaryPathOverride = options.binaryPath;
  }

  async runTurn(input: HarnessTurnInput): Promise<HarnessTurnResult> {
    const binaryPath =
      this.binaryPathOverride ?? process.env.TURBO_AGY_BIN ?? "agy";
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
          "--input-format",
          "stream-json",
          "--output-format",
          "stream-json",
          "--mode",
          "auto",
          "--disable-slash-commands",
        ];
        if (effectiveModel !== undefined && effectiveModel.length > 0) {
          args.push("--model", effectiveModel);
        }
        if (effectiveReasoning !== undefined && effectiveReasoning.length > 0) {
          args.push("--reasoning-level", effectiveReasoning);
        }
        if (turnInput.resumeSession === true && turnInput.sessionId.length > 0) {
          args.push("--resume", turnInput.sessionId);
        }
        if (mcpConfigPath !== undefined) {
          args.push("--mcp-config", mcpConfigPath);
        }
        if (assembledSystemPrompt.length > 0) {
          args.push("--system-prompt", assembledSystemPrompt);
        }
        return args;
      },
      buildStdinPayload: (turnInput, assembledSystemPrompt) =>
        `${JSON.stringify({
          type: "user",
          sessionId: turnInput.sessionId,
          resumeSession: turnInput.resumeSession === true,
          prompt: turnInput.prompt,
          systemPrompt: assembledSystemPrompt,
        })}\n`,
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
