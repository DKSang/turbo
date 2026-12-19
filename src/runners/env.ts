import type { CompiledFactory, CompiledRunner } from "../contracts/index.js";

const SAFE_OS_ENV_KEYS = new Set([
  "PATH",
  "SYSTEMROOT",
  "TEMP",
  "TMP",
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "COMSPEC",
  "PATHEXT",
  "WINDIR",
  "SYSTEMDRIVE",
  "HOMEDRIVE",
  "HOMEPATH",
  "OS",
  "LANG",
  "LC_ALL",
  "TERM",
]);

const SECRET_ENV_PATTERN = /(?:^|_)(?:TOKEN|SECRET|KEY|PASSWORD|PAT)$/i;

function deleteCaseInsensitiveKey(target: Record<string, string>, key: string): void {
  const normalized = key.toUpperCase();
  for (const existingKey of Object.keys(target)) {
    if (existingKey.toUpperCase() === normalized) {
      delete target[existingKey];
    }
  }
}

/**
 * Builds a scoped environment map that strips undeclared secret-like host variables
 * while preserving essential OS variables and injecting declared secrets.
 */
export function buildScopedSecretEnv(
  secrets?: Readonly<Record<string, string>>,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const result: Record<string, string> = {};

  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) {
      continue;
    }
    const upperKey = key.toUpperCase();
    if (SAFE_OS_ENV_KEYS.has(upperKey)) {
      result[key] = value;
      continue;
    }
    if (SECRET_ENV_PATTERN.test(key)) {
      continue;
    }
    result[key] = value;
  }

  if (secrets !== undefined) {
    for (const [key, value] of Object.entries(secrets)) {
      if (process.platform === "win32") {
        deleteCaseInsensitiveKey(result, key);
      }
      result[key] = value;
    }
  }

  return result;
}

export function mergeCommandEnv(
  baseEnv: Readonly<Record<string, string>>,
  overrides?: Readonly<Record<string, string>>,
): Record<string, string> {
  const merged: Record<string, string> = { ...baseEnv };
  if (overrides !== undefined) {
    for (const [key, value] of Object.entries(overrides)) {
      if (process.platform === "win32") {
        deleteCaseInsensitiveKey(merged, key);
      }
      merged[key] = value;
    }
  }
  return merged;
}

/**
 * Projects factory cloud provider identities and runner capabilities into scoped env vars.
 */
export function buildGovernanceEnv(params: {
  readonly factory: CompiledFactory;
  readonly runner: CompiledRunner;
  readonly networkEnv?: Readonly<Record<string, string>>;
}): Record<string, string> {
  const projected: Record<string, string> = {};
  const aws = params.factory.cloudProviders?.aws;
  if (aws !== undefined && aws.roleArn.trim().length > 0) {
    projected["AWS_ROLE_ARN"] = aws.roleArn.trim();
  }

  const gcp = params.factory.cloudProviders?.gcp;
  if (gcp !== undefined) {
    projected["GCP_WORKLOAD_IDENTITY_PROVIDER"] =
      `projects/${gcp.projectNumber}/locations/global/workloadIdentityPools/${gcp.workloadIdentityFederationPoolId}/providers/${gcp.workloadIdentityFederationProviderId}`;
    if (
      gcp.serviceAccountEmail !== undefined &&
      gcp.serviceAccountEmail.trim().length > 0
    ) {
      projected["GCP_SERVICE_ACCOUNT_EMAIL"] = gcp.serviceAccountEmail.trim();
    }
  }

  if (params.runner.capabilities.computerUse === true) {
    projected["TURBO_COMPUTER_USE"] = "1";
  }

  if (params.networkEnv !== undefined) {
    for (const [key, value] of Object.entries(params.networkEnv)) {
      projected[key] = value;
    }
  }

  return projected;
}

export function formatDockerEnvFile(env: Readonly<Record<string, string>>): string {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (key.length === 0 || /[=\r\n\0]/.test(key)) {
      throw new Error(`Invalid environment variable key for Docker --env-file: "${key}"`);
    }
    if (/[\r\n\0]/.test(value)) {
      throw new Error(
        `Environment variable "${key}" contains unsupported newline or NUL characters for Docker --env-file.`,
      );
    }
    lines.push(`${key}=${value}`);
  }
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}
