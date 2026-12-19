import type {
  GateOpenCall,
  HarnessTurnInput,
  StageTransitionCall,
} from "../contracts/index.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Assembles the effective system prompt including worker skill pointers and
 * structured transition/gate directive instructions.
 */
export function assembleSystemPrompt(input: HarnessTurnInput): string {
  const sections: string[] = [];
  const basePrompt = input.systemPrompt.trim();
  if (basePrompt.length > 0) {
    sections.push(basePrompt);
  }

  if (input.worker.skillPaths.length > 0) {
    const skillLines = input.worker.skillPaths.map((skillPath) => `- ${skillPath}`);
    sections.push(`## Worker Skills\n${skillLines.join("\n")}`);
  }

  sections.push(
    [
      "## Factory Control Directives",
      "When transitioning to a subsequent stage, emit a single XML block:",
      '<factory-transition>{"toStage":"<stage>","summary":"<summary>","outputs":{}}</factory-transition>',
      "When opening a human approval/input gate, emit a single XML block:",
      '<factory-gate>{"gateName":"<gate>","prompt":"<prompt>","outputs":"<expectedOutputs>"}</factory-gate>',
    ].join("\n"),
  );

  return sections.join("\n\n");
}

function validateTransitionPayload(payload: unknown): StageTransitionCall {
  if (!isRecord(payload)) {
    throw new Error("Transition payload must be a JSON object.");
  }
  const toStage = payload.toStage;
  if (typeof toStage !== "string" || toStage.trim().length === 0) {
    throw new Error('Transition payload requires a non-empty string "toStage".');
  }
  const summary = payload.summary;
  if (summary !== undefined && typeof summary !== "string") {
    throw new Error('Transition payload "summary" must be a string when provided.');
  }
  const outputs = payload.outputs;
  if (outputs !== undefined && !isRecord(outputs)) {
    throw new Error('Transition payload "outputs" must be an object when provided.');
  }

  return {
    toStage: toStage.trim(),
    ...(summary !== undefined ? { summary } : {}),
    ...(outputs !== undefined ? { outputs } : {}),
  };
}

function validateGatePayload(payload: unknown): GateOpenCall {
  if (!isRecord(payload)) {
    throw new Error("Gate payload must be a JSON object.");
  }
  const gateName = payload.gateName;
  if (typeof gateName !== "string" || gateName.trim().length === 0) {
    throw new Error('Gate payload requires a non-empty string "gateName".');
  }
  const prompt = payload.prompt;
  if (typeof prompt !== "string" || prompt.trim().length === 0) {
    throw new Error('Gate payload requires a non-empty string "prompt".');
  }
  const outputs = payload.outputs;
  if (typeof outputs !== "string") {
    throw new Error('Gate payload requires a string "outputs".');
  }
  const context = payload.context;
  if (context !== undefined && !isRecord(context)) {
    throw new Error('Gate payload "context" must be an object when provided.');
  }

  return {
    gateName: gateName.trim(),
    prompt,
    outputs,
    ...(context !== undefined ? { context } : {}),
  };
}

function extractTagJson(text: string, tagName: string): unknown | undefined {
  const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`<${escaped}>([\\s\\S]*?)<\\/${escaped}>`, "g");
  let lastMatch: string | undefined;
  let match = pattern.exec(text);
  while (match !== null) {
    if (match[1] !== undefined) {
      lastMatch = match[1];
    }
    match = pattern.exec(text);
  }
  if (lastMatch === undefined) {
    return undefined;
  }
  const trimmed = lastMatch.trim();
  try {
    return JSON.parse(trimmed) as unknown;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Malformed <${tagName}> JSON payload: ${message}`);
  }
}

const TRANSITION_TOOL_NAMES = new Set([
  "factory_transition",
  "factory-transition",
  "transition_stage",
  "stage_transition",
]);

const GATE_TOOL_NAMES = new Set([
  "factory_gate",
  "factory-gate",
  "open_gate",
]);

function extractToolCallsFromEvent(
  event: Readonly<Record<string, unknown>>,
): Array<{ readonly name: string; readonly input: unknown }> {
  const calls: Array<{ readonly name: string; readonly input: unknown }> = [];

  const eventType = event.type;
  if (
    typeof eventType === "string" &&
    (TRANSITION_TOOL_NAMES.has(eventType) || GATE_TOOL_NAMES.has(eventType))
  ) {
    calls.push({ name: eventType, input: event.input ?? event });
  }

  if (
    (eventType === "tool_use" || eventType === "tool_call") &&
    typeof (event.name ?? event.toolName) === "string"
  ) {
    const name = String(event.name ?? event.toolName);
    calls.push({ name, input: event.input ?? event.toolInput ?? event.args });
  }

  const message = event.message;
  if (isRecord(message) && Array.isArray(message.content)) {
    for (const block of message.content) {
      if (
        isRecord(block) &&
        block.type === "tool_use" &&
        typeof block.name === "string"
      ) {
        calls.push({ name: block.name, input: block.input });
      }
    }
  }

  return calls;
}

export interface ParsedDirectives {
  readonly transition?: StageTransitionCall;
  readonly gateOpen?: GateOpenCall;
}

export function parseDirectivePayloads(
  outputText: string,
  rawEvents: readonly Record<string, unknown>[],
): ParsedDirectives {
  let transition: StageTransitionCall | undefined;
  let gateOpen: GateOpenCall | undefined;

  for (const event of rawEvents) {
    for (const call of extractToolCallsFromEvent(event)) {
      if (TRANSITION_TOOL_NAMES.has(call.name)) {
        transition = validateTransitionPayload(call.input);
      } else if (GATE_TOOL_NAMES.has(call.name)) {
        gateOpen = validateGatePayload(call.input);
      }
    }
  }

  const rawTransition = extractTagJson(outputText, "factory-transition");
  if (rawTransition !== undefined) {
    transition = validateTransitionPayload(rawTransition);
  }

  const rawGate = extractTagJson(outputText, "factory-gate");
  if (rawGate !== undefined) {
    gateOpen = validateGatePayload(rawGate);
  }

  return {
    ...(transition !== undefined ? { transition } : {}),
    ...(gateOpen !== undefined ? { gateOpen } : {}),
  };
}
