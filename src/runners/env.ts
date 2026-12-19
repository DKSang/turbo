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
