import {
  cp,
  mkdir,
  readdir,
  readFile,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { resolveSchemasDir } from "../contracts/index.js";

export type StarterTemplateName = "engineering" | "growth" | "markdown-app";
export type StarterPresetName = "high-quality" | "cost-efficient";
export type StarterForgeName = "github" | "azure-devops";

export interface InitFactoryOptions {
  readonly targetDir: string;
  readonly name?: string;
  readonly template: StarterTemplateName;
  readonly preset: StarterPresetName;
  readonly forge: StarterForgeName;
}

export interface InitFactoryResult {
  readonly factoryDir: string;
  readonly factoryName: string;
  readonly template: StarterTemplateName;
  readonly preset: StarterPresetName;
  readonly forge: StarterForgeName;
  readonly filesCreated: readonly string[];
}

interface PresetConfig {
  readonly workerModel: string;
  readonly reasoningLevel: "high" | "low";
  readonly scorerModel: string;
}

interface ForgeConfig {
  readonly codeForge: StarterForgeName;
  readonly owner: string;
  readonly tokenSecret: string;
  readonly webhookSecret: string;
  readonly deliveryIdHeader: string;
  readonly signatureScheme: StarterForgeName;
}

const PRESET_CONFIGS: Readonly<Record<StarterPresetName, PresetConfig>> = {
  "high-quality": {
    workerModel: "claude-opus-4-6",
    reasoningLevel: "high",
    scorerModel: "claude-sonnet-4-5",
  },
  "cost-efficient": {
    workerModel: "claude-haiku-4-5",
    reasoningLevel: "low",
    scorerModel: "claude-haiku-4-5",
  },
};

const FORGE_CONFIGS: Readonly<Record<StarterForgeName, ForgeConfig>> = {
  github: {
    codeForge: "github",
    owner: "acme",
    tokenSecret: "GITHUB_TOKEN",
    webhookSecret: "GITHUB_WEBHOOK_SECRET",
    deliveryIdHeader: "X-GitHub-Delivery",
    signatureScheme: "github",
  },
  "azure-devops": {
    codeForge: "azure-devops",
    owner: "acme/core",
    tokenSecret: "AZURE_DEVOPS_EXT_PAT",
    webhookSecret: "ADO_WEBHOOK_SECRET",
    deliveryIdHeader: "X-Azure-DevOps-Delivery",
    signatureScheme: "azure-devops",
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeFactorySlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned : "turbo-factory";
}

function rewriteSecretList(
  rawSecrets: unknown,
  forgeConfig: ForgeConfig,
): string[] {
  const forgeTokens = new Set(["GITHUB_TOKEN", "AZURE_DEVOPS_EXT_PAT"]);
  const forgeWebhooks = new Set(["GITHUB_WEBHOOK_SECRET", "ADO_WEBHOOK_SECRET"]);
  const out: string[] = [];
  const pushUnique = (item: string) => {
    if (!out.includes(item)) {
      out.push(item);
    }
  };

  if (Array.isArray(rawSecrets)) {
    for (const entry of rawSecrets) {
      if (typeof entry !== "string") {
        continue;
      }
      if (forgeTokens.has(entry)) {
        pushUnique(forgeConfig.tokenSecret);
      } else if (forgeWebhooks.has(entry)) {
        pushUnique(forgeConfig.webhookSecret);
      } else {
        pushUnique(entry);
      }
    }
  }
  pushUnique(forgeConfig.tokenSecret);
  return out;
}

function splitFrontmatter(raw: string): {
  readonly frontmatter: Record<string, unknown>;
  readonly body: string;
} | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (match === null) {
    return undefined;
  }
  const parsed: unknown = parseYaml(match[1] ?? "");
  if (!isRecord(parsed)) {
    return undefined;
  }
  return {
    frontmatter: parsed,
    body: match[2] ?? "",
  };
}

async function collectRelativeFiles(rootDir: string, currentDir = rootDir): Promise<string[]> {
  const entries = await readdir(currentDir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const abs = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectRelativeFiles(rootDir, abs)));
    } else if (entry.isFile()) {
      files.push(relative(rootDir, abs).replaceAll("\\", "/"));
    }
  }
  return files.sort();
}

async function patchWorkerFrontmatters(
  targetDir: string,
  presetConfig: PresetConfig,
  forgeConfig: ForgeConfig,
): Promise<void> {
  const workersDir = join(targetDir, "workers");
  if (!existsSync(workersDir)) {
    return;
  }
  const entries = await readdir(workersDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const workerFile = join(workersDir, entry.name, "worker.md");
    if (!existsSync(workerFile)) {
      continue;
    }
    const raw = await readFile(workerFile, "utf8");
    const split = splitFrontmatter(raw);
    if (split === undefined) {
      continue;
    }
    const fm = { ...split.frontmatter };
    if (typeof fm["model"] === "string") {
      fm["model"] = presetConfig.workerModel;
    }
    if (isRecord(fm["harness"])) {
      fm["harness"] = {
        ...fm["harness"],
        model: presetConfig.workerModel,
        reasoningLevel: presetConfig.reasoningLevel,
      };
    }
    if (Array.isArray(fm["secrets"])) {
      fm["secrets"] = rewriteSecretList(fm["secrets"], forgeConfig);
    }
    const nextContent = `---\n${stringifyYaml(fm).trimEnd()}\n---\n${split.body}`;
    await writeFile(workerFile, nextContent, "utf8");
  }
}

async function patchAutomationFrontmatters(
  targetDir: string,
  forgeConfig: ForgeConfig,
): Promise<void> {
  const automationsDir = join(targetDir, "automations");
  if (!existsSync(automationsDir)) {
    return;
  }
  const entries = await readdir(automationsDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const autoFile = join(automationsDir, entry.name, "automation.md");
    if (!existsSync(autoFile)) {
      continue;
    }
    const raw = await readFile(autoFile, "utf8");
    const split = splitFrontmatter(raw);
    if (split === undefined) {
      continue;
    }
    const fm = { ...split.frontmatter };
    if (Array.isArray(fm["triggers"])) {
      fm["triggers"] = fm["triggers"].map((trigger) => {
        if (!isRecord(trigger)) {
          return trigger;
        }
        const provider = trigger["provider"];
        if (provider === "github" || provider === "azure-devops") {
          return {
            ...trigger,
            provider: forgeConfig.codeForge,
          };
        }
        return trigger;
      });
    }
    const nextContent = `---\n${stringifyYaml(fm).trimEnd()}\n---\n${split.body}`;
    await writeFile(autoFile, nextContent, "utf8");
  }
}

/**
 * Resolves the bundled starter template directory path.
 */
export function resolveTemplatesRoot(): string {
  const packageRoot = resolve(resolveSchemasDir(), "..", "..");
  return join(packageRoot, "templates");
}

/**
 * Scaffolds a new Open Factory v0.2.0 directory from a bundled template.
 */
export async function initFactoryFromTemplate(
  options: InitFactoryOptions,
): Promise<InitFactoryResult> {
  const targetDir = resolve(options.targetDir);
  const templateDir = join(resolveTemplatesRoot(), options.template);
  if (!existsSync(templateDir)) {
    throw new Error(
      `Starter template "${options.template}" not found at "${templateDir}".`,
    );
  }

  const targetManifestPath = join(targetDir, "factory.yaml");
  if (existsSync(targetManifestPath)) {
    throw new Error(
      `Cannot initialize factory: "${targetManifestPath}" already exists.`,
    );
  }

  const factoryName = sanitizeFactorySlug(
    options.name ?? basename(targetDir),
  );
  const presetConfig = PRESET_CONFIGS[options.preset];
  const forgeConfig = FORGE_CONFIGS[options.forge];

  await mkdir(targetDir, { recursive: true });
  await cp(templateDir, targetDir, { recursive: true });

  const rawManifest = await readFile(targetManifestPath, "utf8");
  const parsedManifest: unknown = parseYaml(rawManifest);
  if (!isRecord(parsedManifest)) {
    throw new Error(`Invalid template manifest at "${targetManifestPath}".`);
  }

  const manifest: Record<string, unknown> = {
    ...parsedManifest,
    name: factoryName,
    codeForges: [forgeConfig.codeForge],
  };

  if (Array.isArray(manifest["repositories"])) {
    manifest["repositories"] = manifest["repositories"].map((repo) => {
      if (!isRecord(repo)) {
        return repo;
      }
      return {
        ...repo,
        owner: forgeConfig.owner,
        codeForge: forgeConfig.codeForge,
      };
    });
  }

  const rootSecrets = rewriteSecretList(manifest["secrets"], forgeConfig);
  if (!rootSecrets.includes(forgeConfig.webhookSecret)) {
    rootSecrets.push(forgeConfig.webhookSecret);
  }
  if (!rootSecrets.includes("TEAMS_WEBHOOK_URL")) {
    rootSecrets.push("TEAMS_WEBHOOK_URL");
  }
  manifest["secrets"] = rootSecrets;

  if (Array.isArray(manifest["hooks"])) {
    manifest["hooks"] = manifest["hooks"].map((hook) => {
      if (!isRecord(hook) || !isRecord(hook["repository"])) {
        return hook;
      }
      return {
        ...hook,
        repository: {
          ...hook["repository"],
          owner: forgeConfig.owner,
          codeForge: forgeConfig.codeForge,
        },
      };
    });
  }

  if (isRecord(manifest["workerDefaults"])) {
    const wd = { ...manifest["workerDefaults"] };
    if (isRecord(wd["harness"])) {
      wd["harness"] = {
        ...wd["harness"],
        model: presetConfig.workerModel,
        reasoningLevel: presetConfig.reasoningLevel,
      };
    } else {
      wd["model"] = presetConfig.workerModel;
    }
    wd["secrets"] = rewriteSecretList(wd["secrets"], forgeConfig);
    manifest["workerDefaults"] = wd;
  }

  if (isRecord(manifest["scorerDefaults"])) {
    manifest["scorerDefaults"] = {
      ...manifest["scorerDefaults"],
      model: presetConfig.scorerModel,
    };
  }

  await writeFile(targetManifestPath, stringifyYaml(manifest), "utf8");

  const forgeWebhookPath = join(targetDir, "webhooks", "forge-events.yaml");
  if (existsSync(forgeWebhookPath)) {
    const webhookDoc = {
      authMode: "signature",
      signatureScheme: forgeConfig.signatureScheme,
      secretName: forgeConfig.webhookSecret,
      deliveryIdHeader: forgeConfig.deliveryIdHeader,
      enabled: true,
    };
    await writeFile(forgeWebhookPath, stringifyYaml(webhookDoc), "utf8");
  }

  await patchWorkerFrontmatters(targetDir, presetConfig, forgeConfig);
  await patchAutomationFrontmatters(targetDir, forgeConfig);

  const filesCreated = await collectRelativeFiles(targetDir);
  return {
    factoryDir: targetDir,
    factoryName,
    template: options.template,
    preset: options.preset,
    forge: options.forge,
    filesCreated,
  };
}
