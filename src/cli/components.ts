import { existsSync, readdirSync, readFileSync } from "node:fs";
import { cp, mkdir } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import Ajv2020Module from "ajv/dist/2020.js";
import type { ErrorObject, ValidateFunction } from "ajv";
import addFormatsModule from "ajv-formats";
import { parse as parseYaml } from "yaml";
import {
  SCHEMA_IDS,
  SCHEMA_REGISTRY,
  resolveSchemasDir,
  type Diagnostic,
} from "../contracts/index.js";

interface AjvInstance {
  addSchema(schema: Record<string, unknown>, key?: string): AjvInstance;
  getSchema(keyRef: string): ValidateFunction | undefined;
}

type AjvConstructor = new (options: {
  strict: boolean;
  validateSchema: boolean;
  allErrors: boolean;
}) => AjvInstance;

type AddFormatsFn = (ajv: AjvInstance) => AjvInstance;

const Ajv2020 =
  ((Ajv2020Module as unknown as { default?: AjvConstructor }).default ??
    (Ajv2020Module as unknown as AjvConstructor));

const addFormats =
  ((addFormatsModule as unknown as { default?: AddFormatsFn }).default ??
    (addFormatsModule as unknown as AddFormatsFn));

export interface ComponentListingEntry {
  readonly name: string;
  readonly source: "bundled" | "local" | "import";
  readonly path: string;
  readonly displayName?: string;
  readonly bundles: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>;
}

export interface ComponentValidationResult {
  readonly valid: boolean;
  readonly componentDir: string;
  readonly manifestPath: string;
  readonly displayName?: string;
  readonly bundles: readonly string[];
  readonly diagnostics: readonly Diagnostic[];
}

export interface ComponentEjectResult {
  readonly sourceDir: string;
  readonly targetDir: string;
  readonly filesCopied: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Resolves the bundled `components/core` directory shipped with the runtime package.
 */
export function resolveBundledCoreDir(): string {
  const packageRoot = resolve(resolveSchemasDir(), "..", "..");
  return join(packageRoot, "components", "core");
}

function readComponentManifestSummary(manifestPath: string): {
  readonly displayName?: string;
  readonly bundles: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>;
} {
  if (!existsSync(manifestPath)) {
    return { bundles: {} };
  }
  const parsed: unknown = parseYaml(readFileSync(manifestPath, "utf8"));
  if (!isRecord(parsed)) {
    return { bundles: {} };
  }
  const displayName =
    typeof parsed["displayName"] === "string" ? parsed["displayName"] : undefined;
  const bundlesOut: Record<string, Record<string, readonly string[]>> = {};
  if (isRecord(parsed["bundles"])) {
    for (const [bundleName, bundleVal] of Object.entries(parsed["bundles"])) {
      if (!isRecord(bundleVal)) {
        continue;
      }
      const categories: Record<string, readonly string[]> = {};
      for (const [cat, items] of Object.entries(bundleVal)) {
        if (Array.isArray(items)) {
          categories[cat] = items.filter(
            (item): item is string => typeof item === "string",
          );
        }
      }
      bundlesOut[bundleName] = categories;
    }
  }
  return {
    ...(displayName !== undefined ? { displayName } : {}),
    bundles: bundlesOut,
  };
}

/**
 * Lists bundled `warp/core`, local ejected components, and factory-declared imports.
 */
export function listFactoryComponents(
  factoryDir: string,
): readonly ComponentListingEntry[] {
  const entries: ComponentListingEntry[] = [];
  const bundledDir = resolveBundledCoreDir();
  if (existsSync(bundledDir)) {
    const summary = readComponentManifestSummary(
      join(bundledDir, "warp-factory-component-exports.yaml"),
    );
    entries.push({
      name: "warp/core",
      source: "bundled",
      path: bundledDir,
      ...(summary.displayName !== undefined
        ? { displayName: summary.displayName }
        : {}),
      bundles: summary.bundles,
    });
  }

  const localCoreDir = join(factoryDir, "components", "core");
  if (existsSync(localCoreDir) && resolve(localCoreDir) !== resolve(bundledDir)) {
    const summary = readComponentManifestSummary(
      join(localCoreDir, "warp-factory-component-exports.yaml"),
    );
    entries.push({
      name: "components/core",
      source: "local",
      path: localCoreDir,
      ...(summary.displayName !== undefined
        ? { displayName: summary.displayName }
        : {}),
      bundles: summary.bundles,
    });
  }

  const importsDir = join(factoryDir, "imports");
  if (existsSync(importsDir)) {
    for (const file of readdirSync(importsDir)) {
      if (!file.endsWith(".yaml") && !file.endsWith(".yml")) {
        continue;
      }
      const alias = file.replace(/\.(yaml|yml)$/i, "");
      const parsed: unknown = parseYaml(
        readFileSync(join(importsDir, file), "utf8"),
      );
      let importPath = join(importsDir, file);
      if (isRecord(parsed) && typeof parsed["path"] === "string") {
        importPath = resolve(factoryDir, parsed["path"]);
      }
      const summary = readComponentManifestSummary(
        join(importPath, "warp-factory-component-exports.yaml"),
      );
      entries.push({
        name: alias,
        source: "import",
        path: importPath,
        ...(summary.displayName !== undefined
          ? { displayName: summary.displayName }
          : {}),
        bundles: summary.bundles,
      });
    }
  }

  return entries;
}

function createComponentExportsValidator(): ValidateFunction {
  const schemasDir = resolveSchemasDir();
  const ajv = new Ajv2020({
    strict: false,
    validateSchema: true,
    allErrors: true,
  });
  addFormats(ajv);
  for (const descriptor of SCHEMA_REGISTRY) {
    const raw = readFileSync(join(schemasDir, descriptor.fileName), "utf8");
    const schema = JSON.parse(raw) as Record<string, unknown>;
    ajv.addSchema(schema, descriptor.id);
  }
  const validate = ajv.getSchema(SCHEMA_IDS["component-exports"]);
  if (!validate) {
    throw new Error("Missing component-exports JSON schema in registry.");
  }
  return validate;
}

function hasVersionedSubdirEntry(
  parentDir: string,
  name: string,
  targetFile: string,
): boolean {
  if (existsSync(join(parentDir, name, targetFile))) {
    return true;
  }
  if (!existsSync(parentDir)) {
    return false;
  }
  for (const entry of readdirSync(parentDir)) {
    if (
      entry.startsWith(`${name}@`) &&
      existsSync(join(parentDir, entry, targetFile))
    ) {
      return true;
    }
  }
  return false;
}

function hasComponentArtifact(
  componentDir: string,
  category: string,
  bundleName: string,
  itemName: string,
): boolean {
  switch (category) {
    case "blueprints":
      return hasVersionedSubdirEntry(
        join(componentDir, "blueprints"),
        itemName,
        "blueprint.yaml",
      );
    case "workers":
      return (
        hasVersionedSubdirEntry(
          join(componentDir, "workers", bundleName),
          itemName,
          "worker.md",
        ) ||
        hasVersionedSubdirEntry(
          join(componentDir, "workers"),
          itemName,
          "worker.md",
        )
      );
    case "skills":
      return existsSync(join(componentDir, "skills", itemName, "SKILL.md"));
    case "runners":
      return existsSync(join(componentDir, "runners", `${itemName}.yaml`));
    case "automations":
      return existsSync(
        join(componentDir, "automations", itemName, "automation.md"),
      );
    case "scorers":
      return existsSync(join(componentDir, "scorers", itemName, "scorer.md"));
    case "settings":
      return existsSync(join(componentDir, "settings", `${itemName}.yaml`));
    case "routers":
      return existsSync(join(componentDir, "routers", `${itemName}.yaml`));
    default:
      return true;
  }
}

/**
 * Validates a component directory against `component-exports.schema.json` and verifies exported artifacts exist.
 */
export function validateComponentDirectory(
  componentDirInput: string,
): ComponentValidationResult {
  const componentDir = resolve(componentDirInput);
  const manifestPath = join(componentDir, "warp-factory-component-exports.yaml");
  const diagnostics: Diagnostic[] = [];

  if (!existsSync(componentDir)) {
    diagnostics.push({
      code: "COMPONENT_DIR_NOT_FOUND",
      severity: "error",
      message: `Component directory "${componentDir}" does not exist.`,
      filePath: componentDir,
    });
    return {
      valid: false,
      componentDir,
      manifestPath,
      bundles: [],
      diagnostics,
    };
  }

  if (!existsSync(manifestPath)) {
    diagnostics.push({
      code: "COMPONENT_EXPORTS_MISSING",
      severity: "error",
      message: `Missing "warp-factory-component-exports.yaml" in "${componentDir}".`,
      filePath: manifestPath,
    });
    return {
      valid: false,
      componentDir,
      manifestPath,
      bundles: [],
      diagnostics,
    };
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    diagnostics.push({
      code: "COMPONENT_YAML_PARSE_ERROR",
      severity: "error",
      message: error instanceof Error ? error.message : String(error),
      filePath: manifestPath,
    });
    return {
      valid: false,
      componentDir,
      manifestPath,
      bundles: [],
      diagnostics,
    };
  }

  const validate = createComponentExportsValidator();
  const ok = validate(parsed);
  if (!ok) {
    const errors: ErrorObject[] = validate.errors ?? [];
    for (const err of errors) {
      diagnostics.push({
        code: "SCHEMA_VALIDATION_ERROR",
        severity: "error",
        message: `${err.instancePath || "/"}: ${err.message ?? "validation failed"}`,
        filePath: manifestPath,
        schemaPath: err.schemaPath,
        resourceKind: "component-exports",
      });
    }
  }

  const displayName =
    isRecord(parsed) && typeof parsed["displayName"] === "string"
      ? parsed["displayName"]
      : undefined;
  const bundleNames: string[] = [];

  if (isRecord(parsed) && isRecord(parsed["bundles"])) {
    for (const [bundleName, bundleVal] of Object.entries(parsed["bundles"])) {
      bundleNames.push(bundleName);
      if (!isRecord(bundleVal)) {
        continue;
      }
      for (const [category, items] of Object.entries(bundleVal)) {
        if (!Array.isArray(items)) {
          continue;
        }
        for (const itemName of items) {
          if (typeof itemName !== "string") {
            continue;
          }
          if (!hasComponentArtifact(componentDir, category, bundleName, itemName)) {
            diagnostics.push({
              code: "COMPONENT_EXPORT_TARGET_MISSING",
              severity: "error",
              message: `Bundle "${bundleName}" exports ${category} "${itemName}", which was not found under "${componentDir}".`,
              filePath: manifestPath,
              resourceKind: category,
              resourceId: itemName,
            });
          }
        }
      }
    }
  }

  return {
    valid: diagnostics.every((diag) => diag.severity !== "error"),
    componentDir,
    manifestPath,
    ...(displayName !== undefined ? { displayName } : {}),
    bundles: bundleNames,
    diagnostics,
  };
}

function collectCopiedFiles(rootDir: string, currentDir = rootDir): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    const abs = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectCopiedFiles(rootDir, abs));
    } else if (entry.isFile()) {
      out.push(relative(rootDir, abs).replaceAll("\\", "/"));
    }
  }
  return out.sort();
}

/**
 * Ejects bundled `components/core` into a local directory for customization.
 */
export async function ejectCoreComponents(
  targetDirInput: string,
): Promise<ComponentEjectResult> {
  const sourceDir = resolveBundledCoreDir();
  if (!existsSync(sourceDir)) {
    throw new Error(`Bundled core components not found at "${sourceDir}".`);
  }
  const targetDir = resolve(targetDirInput);
  if (targetDir === resolve(sourceDir)) {
    throw new Error(
      `Target directory "${targetDir}" points to the bundled core components directory.`,
    );
  }
  if (existsSync(join(targetDir, "warp-factory-component-exports.yaml"))) {
    throw new Error(
      `Target directory "${targetDir}" already contains warp-factory-component-exports.yaml.`,
    );
  }

  await mkdir(targetDir, { recursive: true });
  await cp(sourceDir, targetDir, { recursive: true });
  const filesCopied = collectCopiedFiles(targetDir);

  return {
    sourceDir,
    targetDir,
    filesCopied,
  };
}
