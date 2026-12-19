import type {
  ChildSpawnDirective,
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

  if (input.lease.repos.length > 0) {
    const repoRows = input.lease.repos.map(
      (checkout) =>
        `| ${checkout.attachment.owner}/${checkout.attachment.name} | ${checkout.attachment.codeForge} | ${checkout.checkoutPath} | ${checkout.branch} |`,
    );
    sections.push(
      [
        "## Attached Repositories",
        "| Repository | Forge | Checkout Path | Branch |",
        "| --- | --- | --- | --- |",
        ...repoRows,
      ].join("\n"),
    );
  }

  sections.push(
    [
      "## Factory Control Directives",
      "When transitioning to a subsequent stage, emit a single XML block:",
      '<factory-transition>{"toStage":"<stage>","summary":"<summary>","outputs":{}}</factory-transition>',
      "When opening a human approval/input gate, emit a single XML block:",
      '<factory-gate>{"gateName":"<gate>","prompt":"<prompt>","outputs":"<expectedOutputs>"}</factory-gate>',
      "When spawning parallel child work items, emit a single XML block:",
      '<factory-spawn>[{"title":"<title>","prompt":"<prompt>","entryStage":"<stage>"}]</factory-spawn>',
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

function validateSingleSpawnItem(payload: unknown): ChildSpawnDirective {
  if (!isRecord(payload)) {
    throw new Error("Spawn payload item must be a JSON object.");
  }
  const title = payload.title;
  if (typeof title !== "string" || title.trim().length === 0) {
    throw new Error('Spawn payload requires a non-empty string "title".');
  }
  const prompt = payload.prompt;
  if (typeof prompt !== "string" || prompt.trim().length === 0) {
    throw new Error('Spawn payload requires a non-empty string "prompt".');
  }
  const entryStage = payload.entryStage;
  if (entryStage !== undefined && (typeof entryStage !== "string" || entryStage.trim().length === 0)) {
    throw new Error('Spawn payload "entryStage" must be a non-empty string when provided.');
  }
  const entryWorker = payload.entryWorker;
  if (entryWorker !== undefined && (typeof entryWorker !== "string" || entryWorker.trim().length === 0)) {
    throw new Error('Spawn payload "entryWorker" must be a non-empty string when provided.');
  }
  const context = payload.context;
  if (context !== undefined && !isRecord(context)) {
    throw new Error('Spawn payload "context" must be an object when provided.');
  }

  return {
    title: title.trim(),
    prompt: prompt.trim(),
    ...(entryStage !== undefined ? { entryStage: entryStage.trim() } : {}),
    ...(entryWorker !== undefined ? { entryWorker: entryWorker.trim() } : {}),
    ...(context !== undefined ? { context } : {}),
  };
}

function validateSpawnPayload(payload: unknown): readonly ChildSpawnDirective[] {
  if (Array.isArray(payload)) {
    return payload.map(validateSingleSpawnItem);
  }
  if (isRecord(payload)) {
    if (Array.isArray(payload.spawns) && payload.title === undefined) {
      return payload.spawns.map(validateSingleSpawnItem);
    }
    return [validateSingleSpawnItem(payload)];
  }
  throw new Error("Spawn payload must be a JSON object or an array of objects.");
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

function extractAllTagJson(text: string, tagName: string): unknown[] {
  const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`<${escaped}>([\\s\\S]*?)<\\/${escaped}>`, "g");
  const results: unknown[] = [];
  let match = pattern.exec(text);
  while (match !== null) {
    if (match[1] !== undefined) {
      const trimmed = match[1].trim();
      try {
        results.push(JSON.parse(trimmed) as unknown);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new Error(`Malformed <${tagName}> JSON payload: ${message}`);
      }
    }
    match = pattern.exec(text);
  }
  return results;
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

const SPAWN_TOOL_NAMES = new Set([
  "factory_spawn",
  "factory-spawn",
  "spawn_children",
  "spawn_work_items",
]);

function extractToolCallsFromEvent(
  event: Readonly<Record<string, unknown>>,
): Array<{ readonly name: string; readonly input: unknown }> {
  const calls: Array<{ readonly name: string; readonly input: unknown }> = [];

  const eventType = event.type;
  if (
    typeof eventType === "string" &&
    (TRANSITION_TOOL_NAMES.has(eventType) ||
      GATE_TOOL_NAMES.has(eventType) ||
      SPAWN_TOOL_NAMES.has(eventType))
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
  readonly spawns?: readonly ChildSpawnDirective[];
}

export function parseDirectivePayloads(
  outputText: string,
  rawEvents: readonly Record<string, unknown>[],
): ParsedDirectives {
  let transition: StageTransitionCall | undefined;
  let gateOpen: GateOpenCall | undefined;
  const spawns: ChildSpawnDirective[] = [];

  for (const event of rawEvents) {
    for (const call of extractToolCallsFromEvent(event)) {
      if (TRANSITION_TOOL_NAMES.has(call.name)) {
        transition = validateTransitionPayload(call.input);
      } else if (GATE_TOOL_NAMES.has(call.name)) {
        gateOpen = validateGatePayload(call.input);
      } else if (SPAWN_TOOL_NAMES.has(call.name)) {
        spawns.push(...validateSpawnPayload(call.input));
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

  for (const rawSpawn of extractAllTagJson(outputText, "factory-spawn")) {
    spawns.push(...validateSpawnPayload(rawSpawn));
  }

  return {
    ...(transition !== undefined ? { transition } : {}),
    ...(gateOpen !== undefined ? { gateOpen } : {}),
    ...(spawns.length > 0 ? { spawns } : {}),
  };
}
