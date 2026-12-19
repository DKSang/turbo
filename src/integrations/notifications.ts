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
  readonly slackWebhookUrl?: string;
  readonly slackBotToken?: string;
  readonly slackChannel?: string;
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

function buildSlackBlocks(payload: GateNotificationPayload): readonly Record<string, unknown>[] {
  const { workItem, gate, stageName, dashboardUrl } = payload;
  const blocks: Record<string, unknown>[] = [
    {
      type: "header",
      text: {
        type: "plain_text",
        text: `Gate waiting: ${gate.gateName}`,
        emoji: false,
      },
    },
    {
      type: "section",
      fields: [
        { type: "mrkdwn", text: `*Work Item:*\n${workItem.id} (${workItem.title})` },
        { type: "mrkdwn", text: `*Stage:*\n${stageName}` },
        { type: "mrkdwn", text: `*Gate ID:*\n\`${gate.id}\`` },
        { type: "mrkdwn", text: `*Expected Outputs:*\n${gate.expectedOutputs}` },
      ],
    },
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*Prompt:*\n${gate.prompt}`,
      },
    },
  ];
  if (dashboardUrl !== undefined && dashboardUrl.trim().length > 0) {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `<${dashboardUrl.trim()}|Open in Factory Dashboard>`,
      },
    });
  }
  return blocks;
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
  if (value === "github" || value === "gitlab" || value === "azure-devops") {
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
    const glMatch = /gitlab\.com\/(.+?)\/([^/]+)\/-\/merge_requests\/(\d+)/i.exec(
      artifact.uri,
    );
    if (glMatch !== null) {
      return {
        repo: {
          forge: "gitlab",
          owner: glMatch[1] ?? "",
          repo: glMatch[2] ?? "",
        },
        prNumber: Number.parseInt(glMatch[3] ?? "", 10),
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
 * Dispatches rich gate-open notifications to Slack, Microsoft Teams, and configured Forge PR comments.
 */
export class DefaultNotificationDispatcher implements NotificationDispatcher {
  private readonly slackWebhookUrl?: string;
  private readonly slackBotToken?: string;
  private readonly slackChannel?: string;
  private readonly teamsWebhookUrl?: string;
  private readonly forgeRegistry?: ForgeRegistry;
  private readonly fetchImpl: IntegrationFetchLike;

  constructor(options: NotificationDispatcherOptions = {}) {
    if (options.slackWebhookUrl !== undefined) {
      this.slackWebhookUrl = options.slackWebhookUrl;
    }
    if (options.slackBotToken !== undefined) {
      this.slackBotToken = options.slackBotToken;
    }
    if (options.slackChannel !== undefined) {
      this.slackChannel = options.slackChannel;
    }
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

    const slackConfig = findIntegrationConfig(payload, "slack");
    const slackWebhookUrl =
      this.slackWebhookUrl ??
      readConfigString(slackConfig, "webhookUrl") ??
      process.env["SLACK_WEBHOOK_URL"];
    const slackBotToken =
      this.slackBotToken ?? process.env["SLACK_BOT_TOKEN"];
    const slackChannel =
      this.slackChannel ??
      readConfigString(slackConfig, "channel") ??
      process.env["SLACK_CHANNEL"];

    if (slackWebhookUrl !== undefined && slackWebhookUrl.trim().length > 0) {
      results.push(
        await this.sendSlackWebhook(slackWebhookUrl.trim(), plainText, payload),
      );
    } else if (
      slackBotToken !== undefined &&
      slackBotToken.trim().length > 0 &&
      slackChannel !== undefined &&
      slackChannel.trim().length > 0
    ) {
      results.push(
        await this.sendSlackPostMessage(
          slackBotToken.trim(),
          slackChannel.trim(),
          plainText,
          payload,
        ),
      );
    }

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

  private async sendSlackWebhook(
    webhookUrl: string,
    text: string,
    payload: GateNotificationPayload,
  ): Promise<NotificationDeliveryResult> {
    try {
      const response = await this.fetchImpl(webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text,
          blocks: buildSlackBlocks(payload),
        }),
      });
      if (!response.ok) {
        const bodyText = await response.text().catch(() => "");
        return {
          channel: "slack",
          delivered: false,
          error: redactSecrets(
            `Slack webhook returned HTTP ${response.status}${bodyText ? `: ${bodyText.slice(0, 200)}` : ""}`,
            [webhookUrl],
          ),
        };
      }
      return { channel: "slack", delivered: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        channel: "slack",
        delivered: false,
        error: redactSecrets(message, [webhookUrl]),
      };
    }
  }

  private async sendSlackPostMessage(
    botToken: string,
    channel: string,
    text: string,
    payload: GateNotificationPayload,
  ): Promise<NotificationDeliveryResult> {
    try {
      const response = await this.fetchImpl("https://slack.com/api/chat.postMessage", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${botToken}`,
        },
        body: JSON.stringify({
          channel,
          text,
          blocks: buildSlackBlocks(payload),
        }),
      });
      const rawText = await response.text().catch(() => "");
      if (!response.ok) {
        return {
          channel: "slack",
          delivered: false,
          error: redactSecrets(
            `Slack chat.postMessage returned HTTP ${response.status}: ${rawText.slice(0, 200)}`,
            [botToken],
          ),
        };
      }
      const parsed = JSON.parse(rawText) as { ok?: boolean; ts?: string; error?: string };
      if (parsed.ok !== true) {
        return {
          channel: "slack",
          delivered: false,
          error: redactSecrets(parsed.error ?? "Slack API returned ok: false", [botToken]),
        };
      }
      return {
        channel: "slack",
        delivered: true,
        ...(parsed.ts !== undefined ? { messageId: parsed.ts } : {}),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        channel: "slack",
        delivered: false,
        error: redactSecrets(message, [botToken]),
      };
    }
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
