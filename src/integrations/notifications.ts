import type {
  ForgeRegistry,
  ForgeRepoCoordinate,
  ForgeType,
  GateNotificationPayload,
  NotificationDeliveryResult,
  NotificationDispatcher,
  RunArtifact,
} from "../contracts/index.js";
import type { IntegrationFetchLike } from "./issue-trackers.js";

export interface NotificationDispatcherOptions {
  readonly teamsWebhookUrl?: string;
  readonly forgeRegistry?: ForgeRegistry;
  readonly fetchImpl?: IntegrationFetchLike;
}

function redactSecrets(
  text: string,
  secrets: readonly (string | undefined)[],
): string {
  let sanitized = text;
  for (const secret of secrets) {
    if (secret !== undefined && secret.length > 0) {
      sanitized = sanitized.split(secret).join("[REDACTED]");
    }
  }
  return sanitized;
}

function readConfigString(
  config: Readonly<Record<string, unknown>> | undefined,
  key: string,
): string | undefined {
  const value = config?.[key];
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function findIntegrationConfig(
  payload: GateNotificationPayload,
  type: string,
): Readonly<Record<string, unknown>> | undefined {
  return payload.factory.integrations?.find((entry) => entry.type === type)?.config;
}

function buildPlainTextMessage(payload: GateNotificationPayload): string {
  const { workItem, gate, stageName, dashboardUrl } = payload;
  const lines = [
    `Human gate opened: ${gate.gateName} (stage: ${stageName})`,
    `Work item: ${workItem.id} — ${workItem.title}`,
    `Gate ID: ${gate.id}`,
    `Prompt: ${gate.prompt}`,
    `Expected outputs: ${gate.expectedOutputs}`,
  ];
  if (dashboardUrl !== undefined && dashboardUrl.trim().length > 0) {
    lines.push(`Dashboard: ${dashboardUrl.trim()}`);
  }
  return lines.join("\n");
}

function buildTeamsCard(payload: GateNotificationPayload): Record<string, unknown> {
  const { workItem, gate, stageName, dashboardUrl } = payload;
  const facts: Array<{ title: string; value: string }> = [
    { title: "Work Item", value: `${workItem.id} — ${workItem.title}` },
    { title: "Stage", value: stageName },
    { title: "Gate", value: gate.gateName },
    { title: "Gate ID", value: gate.id },
    { title: "Expected Outputs", value: gate.expectedOutputs },
  ];
  const body: Array<Record<string, unknown>> = [
    {
      type: "TextBlock",
      size: "Medium",
      weight: "Bolder",
      text: `Human gate opened: ${gate.gateName}`,
    },
    {
      type: "FactSet",
      facts,
    },
    {
      type: "TextBlock",
      wrap: true,
      text: gate.prompt,
    },
  ];
  const actions: Array<Record<string, unknown>> = [];
  if (dashboardUrl !== undefined && dashboardUrl.trim().length > 0) {
    actions.push({
      type: "Action.OpenUrl",
      title: "Open in Dashboard",
      url: dashboardUrl.trim(),
    });
  }
  return {
    type: "message",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        content: {
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          type: "AdaptiveCard",
          version: "1.4",
          body,
          ...(actions.length > 0 ? { actions } : {}),
        },
      },
    ],
  };
}

interface ParsedPrTarget {
  readonly repo: ForgeRepoCoordinate;
  readonly prNumber: number;
}

function parseForgeType(value: unknown): ForgeType | undefined {
  if (value === "github" || value === "azure-devops") {
    return value;
  }
  return undefined;
}

function parsePrArtifactTarget(artifact: RunArtifact): ParsedPrTarget | undefined {
  if (artifact.kind !== "PULL_REQUEST") {
    return undefined;
  }
  const meta = artifact.metadata;
  const metaForge = parseForgeType(meta?.["forge"] ?? meta?.["codeForge"]);
  const metaOwner = typeof meta?.["owner"] === "string" ? meta["owner"].trim() : undefined;
  const metaRepo = typeof meta?.["repo"] === "string" ? meta["repo"].trim() : undefined;
  const metaProject =
    typeof meta?.["project"] === "string" && meta["project"].trim().length > 0
      ? meta["project"].trim()
      : undefined;
  const rawPrNum = meta?.["prNumber"] ?? meta?.["number"] ?? meta?.["pullRequestId"];
  const metaPrNumber =
    typeof rawPrNum === "number" && Number.isInteger(rawPrNum) && rawPrNum > 0
      ? rawPrNum
      : typeof rawPrNum === "string" && /^\d+$/.test(rawPrNum)
        ? Number.parseInt(rawPrNum, 10)
        : undefined;

  if (metaForge && metaOwner && metaRepo && metaPrNumber) {
    return {
      repo: {
        forge: metaForge,
        owner: metaOwner,
        repo: metaRepo,
        ...(metaProject !== undefined ? { project: metaProject } : {}),
      },
      prNumber: metaPrNumber,
    };
  }

  if (artifact.uri !== undefined) {
    const ghMatch = /github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/i.exec(artifact.uri);
    if (ghMatch !== null) {
      return {
        repo: {
          forge: "github",
          owner: ghMatch[1] ?? "",
          repo: ghMatch[2] ?? "",
        },
        prNumber: Number.parseInt(ghMatch[3] ?? "", 10),
      };
    }
    const adoMatch =
      /dev\.azure\.com\/([^/]+)\/([^/]+)\/_git\/([^/]+)\/pullrequest\/(\d+)/i.exec(
        artifact.uri,
      );
    if (adoMatch !== null) {
      return {
        repo: {
          forge: "azure-devops",
          owner: adoMatch[1] ?? "",
          project: adoMatch[2] ?? "",
          repo: adoMatch[3] ?? "",
        },
        prNumber: Number.parseInt(adoMatch[4] ?? "", 10),
      };
    }
  }
  return undefined;
}

/**
 * Dispatches rich gate-open notifications to Microsoft Teams and configured Forge PR comments.
 */
export class DefaultNotificationDispatcher implements NotificationDispatcher {
  private readonly teamsWebhookUrl?: string;
  private readonly forgeRegistry?: ForgeRegistry;
  private readonly fetchImpl: IntegrationFetchLike;

  constructor(options: NotificationDispatcherOptions = {}) {
    if (options.teamsWebhookUrl !== undefined) {
      this.teamsWebhookUrl = options.teamsWebhookUrl;
    }
    if (options.forgeRegistry !== undefined) {
      this.forgeRegistry = options.forgeRegistry;
    }
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async notifyGateOpened(
    payload: GateNotificationPayload,
  ): Promise<readonly NotificationDeliveryResult[]> {
    const results: NotificationDeliveryResult[] = [];
    const plainText = buildPlainTextMessage(payload);

    const teamsConfig = findIntegrationConfig(payload, "microsoft-teams");
    const teamsWebhookUrl =
      this.teamsWebhookUrl ??
      readConfigString(teamsConfig, "webhookUrl") ??
      process.env["TEAMS_WEBHOOK_URL"];
    if (teamsWebhookUrl !== undefined && teamsWebhookUrl.trim().length > 0) {
      results.push(await this.sendTeamsWebhook(teamsWebhookUrl.trim(), payload));
    }

    if (this.forgeRegistry !== undefined) {
      const prResults = await this.sendForgeComments(plainText, payload);
      results.push(...prResults);
    }

    return results;
  }

  private async sendTeamsWebhook(
    webhookUrl: string,
    payload: GateNotificationPayload,
  ): Promise<NotificationDeliveryResult> {
    try {
      const response = await this.fetchImpl(webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildTeamsCard(payload)),
      });
      if (!response.ok) {
        const bodyText = await response.text().catch(() => "");
        return {
          channel: "microsoft-teams",
          delivered: false,
          error: redactSecrets(
            `Microsoft Teams webhook returned HTTP ${response.status}${bodyText ? `: ${bodyText.slice(0, 200)}` : ""}`,
            [webhookUrl],
          ),
        };
      }
      return { channel: "microsoft-teams", delivered: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        channel: "microsoft-teams",
        delivered: false,
        error: redactSecrets(message, [webhookUrl]),
      };
    }
  }

  private async sendForgeComments(
    body: string,
    payload: GateNotificationPayload,
  ): Promise<readonly NotificationDeliveryResult[]> {
    const registry = this.forgeRegistry;
    if (registry === undefined) {
      return [];
    }
    const results: NotificationDeliveryResult[] = [];
    for (const artifact of payload.workItem.artifacts) {
      const target = parsePrArtifactTarget(artifact);
      if (target === undefined || !registry.has(target.repo.forge)) {
        continue;
      }
      try {
        const comment = await registry.get(target.repo.forge).postComment({
          repo: target.repo,
          prNumber: target.prNumber,
          body,
        });
        results.push({
          channel: "forge-comment",
          delivered: true,
          messageId: comment.commentId,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        results.push({
          channel: "forge-comment",
          delivered: false,
          error: message,
        });
      }
    }
    return results;
  }
}

export function createNotificationDispatcher(
  options: NotificationDispatcherOptions = {},
): NotificationDispatcher {
  return new DefaultNotificationDispatcher(options);
}
