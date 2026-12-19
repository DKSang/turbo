import type { Diagnostic } from "../contracts/index.js";
import type { RawPromptParamValue } from "./types.js";

interface WhenArm {
  readonly value: string;
  readonly body: string;
}

interface ChoiceNode {
  readonly kind: "choice";
  readonly name: string;
  readonly defaultValue?: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly arms: readonly WhenArm[];
}

interface SlotNode {
  readonly kind: "slot";
  readonly name: string;
  readonly defaultBody: string;
  readonly startLine: number;
  readonly endLine: number;
}

type TemplateNode = ChoiceNode | SlotNode;

export interface PromptTemplateResult {
  readonly ok: boolean;
  readonly text: string;
  readonly declaredParams: ReadonlySet<string>;
  readonly diagnostics: readonly Diagnostic[];
}

function parseAttributes(rawAttrs: string): Readonly<Record<string, string>> {
  const attrs: Record<string, string> = {};
  const attrPattern = /([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null = attrPattern.exec(rawAttrs);
  while (match !== null) {
    const key = match[1];
    const value = match[2] ?? match[3] ?? "";
    if (key !== undefined) {
      attrs[key] = value;
    }
    match = attrPattern.exec(rawAttrs);
  }
  return attrs;
}

function extractParamString(val: RawPromptParamValue): string {
  return typeof val === "string" ? val : val.text;
}

function parseTemplateNodes(
  lines: readonly string[],
  filePath: string,
): {
  readonly nodes: readonly TemplateNode[];
  readonly diagnostics: readonly Diagnostic[];
} {
  const nodes: TemplateNode[] = [];
  const diagnostics: Diagnostic[] = [];
  let inFence = false;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    if (/^(`{3,}|~{3,})/.test(trimmed)) {
      inFence = !inFence;
      i += 1;
      continue;
    }
    if (inFence) {
      i += 1;
      continue;
    }

    const selfClosingSlot = /^<slot\b([^>]*)\/>$/.exec(trimmed);
    if (selfClosingSlot) {
      const attrs = parseAttributes(selfClosingSlot[1] ?? "");
      const name = attrs["name"];
      if (!name || name.trim().length === 0) {
        diagnostics.push({
          code: "PROMPT_TEMPLATE_SYNTAX_ERROR",
          severity: "error",
          message: "<slot/> tag is missing required 'name' attribute",
          filePath,
          line: i + 1,
        });
      } else {
        nodes.push({
          kind: "slot",
          name,
          defaultBody: "",
          startLine: i,
          endLine: i,
        });
      }
      i += 1;
      continue;
    }

    const openSlot = /^<slot\b([^>]*)>$/.exec(trimmed);
    if (openSlot) {
      const attrs = parseAttributes(openSlot[1] ?? "");
      const name = attrs["name"];
      const startLine = i;
      i += 1;
      let closeLine = -1;
      let defaultStart = -1;
      let defaultEnd = -1;
      const bodyLines: string[] = [];

      while (i < lines.length) {
        const inner = lines[i] ?? "";
        const innerTrimmed = inner.trim();
        if (innerTrimmed === "</slot>") {
          closeLine = i;
          break;
        }
        if (innerTrimmed === "<default>" && defaultStart === -1) {
          defaultStart = i + 1;
        } else if (innerTrimmed === "</default>" && defaultStart !== -1 && defaultEnd === -1) {
          defaultEnd = i;
        } else if (defaultStart !== -1 && defaultEnd === -1) {
          bodyLines.push(inner);
        }
        i += 1;
      }

      if (closeLine === -1) {
        diagnostics.push({
          code: "PROMPT_TEMPLATE_SYNTAX_ERROR",
          severity: "error",
          message: `Unclosed <slot name="${name ?? ""}"> tag`,
          filePath,
          line: startLine + 1,
        });
        break;
      }

      if (defaultStart !== -1 && defaultEnd === -1) {
        diagnostics.push({
          code: "PROMPT_TEMPLATE_SYNTAX_ERROR",
          severity: "error",
          message: `Unclosed <default> inside <slot name="${name ?? ""}">`,
          filePath,
          line: defaultStart,
        });
      }

      if (!name || name.trim().length === 0) {
        diagnostics.push({
          code: "PROMPT_TEMPLATE_SYNTAX_ERROR",
          severity: "error",
          message: "<slot> tag is missing required 'name' attribute",
          filePath,
          line: startLine + 1,
        });
      } else {
        const defaultText =
          defaultStart !== -1 && defaultEnd !== -1
            ? bodyLines.join("\n")
            : lines.slice(startLine + 1, closeLine).join("\n");
        nodes.push({
          kind: "slot",
          name,
          defaultBody: defaultText,
          startLine,
          endLine: closeLine,
        });
      }
      i = closeLine + 1;
      continue;
    }

    const openChoice = /^<choice\b([^>]*)>$/.exec(trimmed);
    if (openChoice) {
      const attrs = parseAttributes(openChoice[1] ?? "");
      const name = attrs["name"];
      const defaultValue = attrs["default"];
      const startLine = i;
      i += 1;
      let closeLine = -1;
      const arms: WhenArm[] = [];
      let currentWhenValue: string | undefined;
      let currentWhenLines: string[] = [];

      while (i < lines.length) {
        const inner = lines[i] ?? "";
        const innerTrimmed = inner.trim();
        if (innerTrimmed === "</choice>") {
          closeLine = i;
          break;
        }
        const openWhen = /^<when\b([^>]*)>$/.exec(innerTrimmed);
        if (openWhen && currentWhenValue === undefined) {
          const whenAttrs = parseAttributes(openWhen[1] ?? "");
          const val = whenAttrs["value"];
          if (val === undefined || val.length === 0) {
            diagnostics.push({
              code: "PROMPT_TEMPLATE_SYNTAX_ERROR",
              severity: "error",
              message: `<when> inside <choice name="${name ?? ""}"> is missing 'value' attribute`,
              filePath,
              line: i + 1,
            });
            currentWhenValue = "";
          } else {
            currentWhenValue = val;
          }
          currentWhenLines = [];
          i += 1;
          continue;
        }
        if (innerTrimmed === "</when>" && currentWhenValue !== undefined) {
          arms.push({
            value: currentWhenValue,
            body: currentWhenLines.join("\n"),
          });
          currentWhenValue = undefined;
          currentWhenLines = [];
          i += 1;
          continue;
        }
        if (currentWhenValue !== undefined) {
          currentWhenLines.push(inner);
        }
        i += 1;
      }

      if (closeLine === -1) {
        diagnostics.push({
          code: "PROMPT_TEMPLATE_SYNTAX_ERROR",
          severity: "error",
          message: `Unclosed <choice name="${name ?? ""}"> tag`,
          filePath,
          line: startLine + 1,
        });
        break;
      }

      if (currentWhenValue !== undefined) {
        diagnostics.push({
          code: "PROMPT_TEMPLATE_SYNTAX_ERROR",
          severity: "error",
          message: `Unclosed <when value="${currentWhenValue}"> inside <choice name="${name ?? ""}">`,
          filePath,
          line: startLine + 1,
        });
      }

      if (!name || name.trim().length === 0) {
        diagnostics.push({
          code: "PROMPT_TEMPLATE_SYNTAX_ERROR",
          severity: "error",
          message: "<choice> tag is missing required 'name' attribute",
          filePath,
          line: startLine + 1,
        });
      } else {
        nodes.push({
          kind: "choice",
          name,
          ...(defaultValue !== undefined ? { defaultValue } : {}),
          startLine,
          endLine: closeLine,
          arms,
        });
      }
      i = closeLine + 1;
      continue;
    }

    i += 1;
  }

  return { nodes, diagnostics };
}

export function expandPromptTemplate(params: {
  readonly prompt: string;
  readonly values?: Readonly<Record<string, RawPromptParamValue>>;
  readonly localBodyOverride?: string;
  readonly filePath: string;
  readonly resourceKind?: string;
  readonly resourceId?: string;
}): PromptTemplateResult {
  const normalized = params.prompt.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  const parsed = parseTemplateNodes(lines, params.filePath);
  const diagnostics: Diagnostic[] = [...parsed.diagnostics];

  const declaredParams = new Set<string>();
  const slotNames = new Set<string>();
  const choiceNames = new Set<string>();
  for (const node of parsed.nodes) {
    declaredParams.add(node.name);
    if (node.kind === "slot") {
      slotNames.add(node.name);
    } else {
      choiceNames.add(node.name);
    }
  }

  const effectiveValues: Record<string, RawPromptParamValue> = {
    ...(params.values ?? {}),
  };

  if (
    effectiveValues["computer_use"] !== undefined &&
    !choiceNames.has("computer_use") &&
    choiceNames.has("visual_verification")
  ) {
    if (effectiveValues["visual_verification"] === undefined) {
      effectiveValues["visual_verification"] = effectiveValues["computer_use"];
    }
    delete effectiveValues["computer_use"];
  }
  if (
    effectiveValues["visual_verification"] !== undefined &&
    !choiceNames.has("visual_verification") &&
    choiceNames.has("computer_use")
  ) {
    if (effectiveValues["computer_use"] === undefined) {
      effectiveValues["computer_use"] = effectiveValues["visual_verification"];
    }
    delete effectiveValues["visual_verification"];
  }

  if (
    params.localBodyOverride !== undefined &&
    params.localBodyOverride.trim().length > 0
  ) {
    if (slotNames.has("additional_instructions")) {
      effectiveValues["additional_instructions"] = {
        text: params.localBodyOverride,
      };
    } else {
      diagnostics.push({
        code: "PROMPT_UNKNOWN_PARAMETER",
        severity: "error",
        message:
          'Local worker Markdown body fills "additional_instructions", but the base worker prompt does not expose <slot name="additional_instructions">',
        filePath: params.filePath,
        resourceKind: params.resourceKind,
        resourceId: params.resourceId,
      });
    }
  }

  for (const key of Object.keys(effectiveValues)) {
    if (!declaredParams.has(key)) {
      diagnostics.push({
        code: "PROMPT_UNKNOWN_PARAMETER",
        severity: "error",
        message: `Undeclared prompt parameter "${key}"`,
        filePath: params.filePath,
        resourceKind: params.resourceKind,
        resourceId: params.resourceId,
      });
    }
  }

  const outputLines: string[] = [];
  let cursor = 0;

  for (const node of parsed.nodes) {
    while (cursor < node.startLine) {
      outputLines.push(lines[cursor] ?? "");
      cursor += 1;
    }

    let replacement = "";
    if (node.kind === "slot") {
      const provided = effectiveValues[node.name];
      if (provided !== undefined) {
        replacement = extractParamString(provided);
      } else {
        replacement = node.defaultBody;
      }
    } else {
      const provided = effectiveValues[node.name];
      const chosen =
        provided !== undefined
          ? extractParamString(provided)
          : node.defaultValue;
      if (chosen === undefined) {
        diagnostics.push({
          code: "PROMPT_MISSING_CHOICE_VALUE",
          severity: "error",
          message: `Choice parameter "${node.name}" has no default and no value was supplied`,
          filePath: params.filePath,
          line: node.startLine + 1,
          resourceKind: params.resourceKind,
          resourceId: params.resourceId,
        });
      } else {
        const matched = node.arms.find((arm) => arm.value === chosen);
        if (!matched) {
          const validValues = node.arms.map((a) => `"${a.value}"`).join(", ");
          diagnostics.push({
            code: "PROMPT_UNSUPPORTED_CHOICE_VALUE",
            severity: "error",
            message: `Unsupported value "${chosen}" for choice "${node.name}" (expected one of: ${validValues})`,
            filePath: params.filePath,
            line: node.startLine + 1,
            resourceKind: params.resourceKind,
            resourceId: params.resourceId,
          });
        } else {
          replacement = matched.body;
        }
      }
    }

    if (replacement.length > 0) {
      outputLines.push(...replacement.split("\n"));
    }
    cursor = node.endLine + 1;
  }

  while (cursor < lines.length) {
    outputLines.push(lines[cursor] ?? "");
    cursor += 1;
  }

  return {
    ok: diagnostics.every((d) => d.severity !== "error"),
    text: outputLines.join("\n"),
    declaredParams,
    diagnostics,
  };
}
