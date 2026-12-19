import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SCHEMA_VERSION = "0.2.0" as const;

export const SCHEMA_BASE_URI = `https://open-factory.dev/schemas/v${SCHEMA_VERSION}/`;

export const SCHEMA_FILES = [
  "common.schema.json",
  "factory.schema.json",
  "worker.schema.json",
  "runner.schema.json",
  "automation.schema.json",
  "webhook.schema.json",
  "scorer.schema.json",
  "benchmark-suite.schema.json",
  "benchmark-task.schema.json",
  "import.schema.json",
  "component-exports.schema.json",
  "settings.schema.json",
] as const;

export type SchemaFileName = (typeof SCHEMA_FILES)[number];

export type SchemaKind =
  | "common"
  | "factory"
  | "worker"
  | "runner"
  | "automation"
  | "webhook"
  | "scorer"
  | "benchmark-suite"
  | "benchmark-task"
  | "import"
  | "component-exports"
  | "settings";

export const SCHEMA_FILE_BY_KIND: Readonly<Record<SchemaKind, SchemaFileName>> = {
  common: "common.schema.json",
  factory: "factory.schema.json",
  worker: "worker.schema.json",
  runner: "runner.schema.json",
  automation: "automation.schema.json",
  webhook: "webhook.schema.json",
  scorer: "scorer.schema.json",
  "benchmark-suite": "benchmark-suite.schema.json",
  "benchmark-task": "benchmark-task.schema.json",
  import: "import.schema.json",
  "component-exports": "component-exports.schema.json",
  settings: "settings.schema.json",
};

export const SCHEMA_IDS: Readonly<Record<SchemaKind, string>> = {
  common: `${SCHEMA_BASE_URI}common.schema.json`,
  factory: `${SCHEMA_BASE_URI}factory.schema.json`,
  worker: `${SCHEMA_BASE_URI}worker.schema.json`,
  runner: `${SCHEMA_BASE_URI}runner.schema.json`,
  automation: `${SCHEMA_BASE_URI}automation.schema.json`,
  webhook: `${SCHEMA_BASE_URI}webhook.schema.json`,
  scorer: `${SCHEMA_BASE_URI}scorer.schema.json`,
  "benchmark-suite": `${SCHEMA_BASE_URI}benchmark-suite.schema.json`,
  "benchmark-task": `${SCHEMA_BASE_URI}benchmark-task.schema.json`,
  import: `${SCHEMA_BASE_URI}import.schema.json`,
  "component-exports": `${SCHEMA_BASE_URI}component-exports.schema.json`,
  settings: `${SCHEMA_BASE_URI}settings.schema.json`,
};

export interface SchemaDescriptor {
  readonly kind: SchemaKind;
  readonly fileName: SchemaFileName;
  readonly id: string;
}

export const SCHEMA_REGISTRY: readonly SchemaDescriptor[] = (
  Object.entries(SCHEMA_FILE_BY_KIND) as [SchemaKind, SchemaFileName][]
).map(([kind, fileName]) => ({
  kind,
  fileName,
  id: SCHEMA_IDS[kind],
}));

/**
 * Resolves the `schemas/v0.2.0` directory from either `src/` or compiled `dist/`.
 */
export function resolveSchemasDir(fromModuleUrl: string = import.meta.url): string {
  let current = dirname(fileURLToPath(fromModuleUrl));
  const relativeTarget = join("schemas", `v${SCHEMA_VERSION}`);
  for (let depth = 0; depth < 8; depth += 1) {
    const candidate = join(current, relativeTarget);
    if (existsSync(candidate)) {
      return candidate;
    }
    const parent = resolve(current, "..");
    if (parent === current) {
      break;
    }
    current = parent;
  }
  throw new Error(
    `Unable to locate ${relativeTarget} directory starting from ${fromModuleUrl}`,
  );
}
