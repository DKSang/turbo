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

export interface CodexAdapterOptions {
  readonly binaryPath?: string;
}

/**
 * Harness adapter driving the OpenAI `codex` CLI in JSONL execution mode
 * (`codex exec --json --full-auto`) with thread resumption and reasoning effort control.
 */
export class CodexAdapter implements HarnessAdapter {
  readonly driver: HarnessDriver = "codex";
  private readonly binaryPathOverride?: string;
  private readonly activePidsBySession = new Map<string, number>();
  private readonly activeKillersBySession = new Map<string, () => void>();

  constructor(options: CodexAdapterOptions = {}) {
    this.binaryPathOverride = options.binaryPath;
  }

  async runTurn(input: HarnessTurnInput): Promise<HarnessTurnResult> {
    const binaryPath =
      this.binaryPathOverride ?? process.env.CODEX_BIN ?? "codex";
    const effectiveModel =
      input.model ?? input.worker.model ?? input.worker.harness?.model;
    const effectiveReasoning =
      input.reasoningLevel ?? input.worker.harness?.reasoningLevel;

    return runNdjsonHarnessTurn(input, {
      driver: this.driver,
      binaryPath,
      activePidsBySession: this.activePidsBySession,
      activeKillersBySession: this.activeKillersBySession,
      buildArgs: (turnInput) => {
        const args: string[] = ["exec", "--json", "--full-auto"];
        if (effectiveModel !== undefined && effectiveModel.length > 0) {
          args.push("--model", effectiveModel);
        }
        if (effectiveReasoning !== undefined && effectiveReasoning.length > 0) {
          args.push("-c", `model_reasoning_effort=${effectiveReasoning}`);
        }
        if (turnInput.resumeSession === true && turnInput.sessionId.length > 0) {
          args.push("resume", turnInput.sessionId);
        }
        args.push("-");
        return args;
      },
      buildStdinPayload: (turnInput, assembledSystemPrompt) =>
        assembledSystemPrompt.length > 0
          ? `${assembledSystemPrompt}\n\n${turnInput.prompt}`
          : turnInput.prompt,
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
