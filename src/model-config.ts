import { readFileSync } from "node:fs";
import path from "node:path";
import { turboRoot } from "./guardrail.js";

/** Reasoning effort levels supported across Turbo's agent backends. */
export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

/** Model and optional reasoning effort configured for one Turbo agent role. */
export interface RoleModelConfig {
  model: string;
  effort?: EffortLevel;
}

interface BackendRolesConfig {
  orchestrator: RoleModelConfig;
  implementer: RoleModelConfig;
  fix?: RoleModelConfig;
  reviewer: RoleModelConfig;
}

interface TurboModelConfig {
  schema_version: 1;
  backends: {
    claude: BackendRolesConfig;
    agy: BackendRolesConfig;
  };
}

const VALID_EFFORTS = new Set<string>(["low", "medium", "high", "xhigh", "max"]);

function parseRole(raw: unknown, label: string): RoleModelConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`turbo model config ${label} must be an object`);
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.model !== "string" || obj.model.trim() === "") {
    throw new Error(`turbo model config ${label}.model must be a non-empty string`);
  }
  const effort = obj.effort;
  if (effort !== undefined && (typeof effort !== "string" || !VALID_EFFORTS.has(effort))) {
    throw new Error(`turbo model config ${label}.effort must be one of low, medium, high, xhigh, max`);
  }
  return {
    model: obj.model.trim(),
    ...(effort !== undefined ? { effort: effort as EffortLevel } : {}),
  };
}

function parseBackend(raw: unknown, name: string): BackendRolesConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`turbo model config backends.${name} must be an object`);
  }
  const obj = raw as Record<string, unknown>;
  return {
    orchestrator: parseRole(obj.orchestrator, `backends.${name}.orchestrator`),
    implementer: parseRole(obj.implementer, `backends.${name}.implementer`),
    ...(obj.fix !== undefined ? { fix: parseRole(obj.fix, `backends.${name}.fix`) } : {}),
    reviewer: parseRole(obj.reviewer, `backends.${name}.reviewer`),
  };
}

/** Load and validate Turbo's per-role model and effort configuration (defaults to `<turboRoot>/turbo.config.json`). */
export function loadTurboModelConfig(configPath?: string): TurboModelConfig {
  const filePath = configPath ? path.resolve(configPath) : path.join(turboRoot(), "turbo.config.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (e) {
    throw new Error(`cannot read turbo model config ${filePath}: ${(e as Error).message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`turbo model config ${filePath} must be a JSON object`);
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.schema_version !== 1) {
    throw new Error(`turbo model config ${filePath} must have schema_version 1`);
  }
  if (!obj.backends || typeof obj.backends !== "object" || Array.isArray(obj.backends)) {
    throw new Error(`turbo model config ${filePath} must define backends`);
  }
  const backends = obj.backends as Record<string, unknown>;
  return {
    schema_version: 1,
    backends: {
      claude: parseBackend(backends.claude, "claude"),
      agy: parseBackend(backends.agy, "agy"),
    },
  };
}
