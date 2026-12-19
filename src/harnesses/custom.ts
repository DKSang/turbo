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

export interface CustomHarnessAdapterOptions {
  readonly command?: string;
  readonly args?: readonly string[];
}

/**
 * Harness adapter executing a worker-configured custom command and arguments,
 * passing the prompt on stdin and parsing NDJSON or raw stdout with factory directives.
 */
export class CustomHarnessAdapter implements HarnessAdapter {
  readonly driver: HarnessDriver = "custom";
  private readonly commandOverride?: string;
  private readonly argsOverride?: readonly string[];
  private readonly activePidsBySession = new Map<string, number>();
  private readonly activeKillersBySession = new Map<string, () => void>();

  constructor(options: CustomHarnessAdapterOptions = {}) {
    this.commandOverride = options.command;
    this.argsOverride = options.args;
  }

  async runTurn(input: HarnessTurnInput): Promise<HarnessTurnResult> {
    const command =
      input.worker.harness?.command?.trim() || this.commandOverride?.trim();
    if (!command) {
      return {
        sessionId: input.sessionId,
        success: false,
        outputText: "",
        durationMs: 0,
        error: `Custom harness for worker "${input.worker.name}" requires worker.harness.command`,
      };
    }

    const args = input.worker.harness?.args ?? this.argsOverride ?? [];

    return runNdjsonHarnessTurn(input, {
      driver: this.driver,
      binaryPath: command,
      activePidsBySession: this.activePidsBySession,
      activeKillersBySession: this.activeKillersBySession,
      allowRawStdout: true,
      buildArgs: () => [...args],
      buildStdinPayload: (turnInput) => turnInput.prompt,
      extraEnv: (_turnInput, assembledSystemPrompt) => {
        const extra: Record<string, string> = {};
        if (assembledSystemPrompt.length > 0) {
          extra.FACTORY_SYSTEM_PROMPT = assembledSystemPrompt;
        }
        return extra;
      },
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
