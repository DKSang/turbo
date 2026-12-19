import { readFileSync } from "node:fs";
import { join } from "node:path";
import Ajv2020Module from "ajv/dist/2020.js";
import type { ErrorObject, ValidateFunction } from "ajv";
import addFormatsModule from "ajv-formats";
import {
  SCHEMA_IDS,
  SCHEMA_REGISTRY,
  resolveSchemasDir,
  type Diagnostic,
  type SchemaKind,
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

export interface SchemaValidator {
  validate(
    kind: SchemaKind,
    data: unknown,
    context: {
      readonly filePath: string;
      readonly resourceKind?: string;
      readonly resourceId?: string;
    },
  ): readonly Diagnostic[];
  validateSubSchema(
    schemaRef: string,
    data: unknown,
    context: {
      readonly filePath: string;
      readonly resourceKind?: string;
      readonly resourceId?: string;
    },
  ): readonly Diagnostic[];
}

export function createSchemaValidator(): SchemaValidator {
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

  return {
    validate(kind, data, context) {
      const validateFn = ajv.getSchema(SCHEMA_IDS[kind]);
      if (!validateFn) {
        return [
          {
            code: "SCHEMA_NOT_FOUND",
            severity: "error",
            message: `JSON schema not found for kind "${kind}"`,
            filePath: context.filePath,
            resourceKind: context.resourceKind,
            resourceId: context.resourceId,
          },
        ];
      }
      return runValidator(validateFn, data, context);
    },
    validateSubSchema(schemaRef, data, context) {
      const validateFn = ajv.getSchema(schemaRef);
      if (!validateFn) {
        return [
          {
            code: "SCHEMA_NOT_FOUND",
            severity: "error",
            message: `JSON sub-schema not found for "${schemaRef}"`,
            filePath: context.filePath,
            resourceKind: context.resourceKind,
            resourceId: context.resourceId,
          },
        ];
      }
      return runValidator(validateFn, data, context);
    },
  };
}

function runValidator(
  validateFn: ValidateFunction,
  data: unknown,
  context: {
    readonly filePath: string;
    readonly resourceKind?: string;
    readonly resourceId?: string;
  },
): readonly Diagnostic[] {
  const ok = validateFn(data);
  if (ok) {
    return [];
  }
  const errors: ErrorObject[] = validateFn.errors ?? [];
  if (errors.length === 0) {
    return [
      {
        code: "SCHEMA_VALIDATION_ERROR",
        severity: "error",
        message: "Schema validation failed",
        filePath: context.filePath,
        resourceKind: context.resourceKind,
        resourceId: context.resourceId,
      },
    ];
  }
  return errors.map((err) => formatAjvError(err, context));
}

function formatAjvError(
  err: ErrorObject,
  context: {
    readonly filePath: string;
    readonly resourceKind?: string;
    readonly resourceId?: string;
  },
): Diagnostic {
  const instancePath = err.instancePath || "/";
  const extra =
    err.keyword === "additionalProperties" &&
    typeof err.params["additionalProperty"] === "string"
      ? ` (unexpected property "${err.params["additionalProperty"]}")`
      : "";
  return {
    code: "SCHEMA_VALIDATION_ERROR",
    severity: "error",
    message: `${instancePath}: ${err.message ?? "validation failed"}${extra}`,
    filePath: context.filePath,
    schemaPath: err.schemaPath,
    resourceKind: context.resourceKind,
    resourceId: context.resourceId,
  };
}
