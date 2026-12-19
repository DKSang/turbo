import type { HookEvent, HookVerdict, McpServerConfig } from "../contracts/index.js";

function readStringField(
  record: Readonly<Record<string, unknown>> | undefined,
  key: string,
): string | undefined {
  if (!record || !Object.hasOwn(record, key)) {
    return undefined;
  }
  const value = record[key];
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Extracts the target MCP server name from a hook event's raw payload or tool name.
 */
export function extractMcpServerName(event: HookEvent): string | undefined {
  const fromPayload =
    readStringField(event.rawPayload, "mcpServer") ??
    readStringField(event.rawPayload, "mcp_server");
  if (fromPayload !== undefined) {
    return fromPayload;
  }

  const toolName = event.toolName?.trim();
  if (!toolName) {
    return undefined;
  }

  if (toolName.startsWith("mcp__")) {
    const rest = toolName.slice("mcp__".length);
    const sepIndex = rest.indexOf("__");
    const server = sepIndex >= 0 ? rest.slice(0, sepIndex) : rest;
    return server.length > 0 ? server : undefined;
  }

  if (toolName.startsWith("mcp://")) {
    const rest = toolName.slice("mcp://".length);
    const [server] = rest.split("/");
    return server && server.length > 0 ? server : undefined;
  }

  if (toolName.startsWith("mcp:")) {
    const rest = toolName.slice("mcp:".length);
    const slashIndex = rest.indexOf("/");
    const colonIndex = rest.indexOf(":");
    const cutIndex =
      slashIndex >= 0 && colonIndex >= 0
        ? Math.min(slashIndex, colonIndex)
        : Math.max(slashIndex, colonIndex);
    const server = cutIndex >= 0 ? rest.slice(0, cutIndex) : rest;
    return server.length > 0 ? server : undefined;
  }

  if (toolName.startsWith("mcp/")) {
    const rest = toolName.slice("mcp/".length);
    const [server] = rest.split("/");
    return server && server.length > 0 ? server : undefined;
  }

  return undefined;
}

/**
 * Evaluates scoped MCP server allowlisting for an event against a set of authorized server names.
 */
export function evaluateScopedMcpAllowlist(
  event: HookEvent,
  allowedServerNames: ReadonlySet<string>,
  startedAtMs: number,
): HookVerdict | undefined {
  const serverName = extractMcpServerName(event);
  if (serverName === undefined) {
    return undefined;
  }
  if (allowedServerNames.has(serverName)) {
    return undefined;
  }
  return {
    decision: "deny",
    reason: `Unauthorized MCP server "${serverName}": not present in worker.mcpServers`,
    strict: true,
    durationMs: Math.max(0, Date.now() - startedAtMs),
  };
}

/**
 * Evaluates scoped MCP server allowlisting against a worker's configured `mcpServers` map.
 */
export function evaluateScopedMcpGuard(
  event: HookEvent,
  mcpServers: Readonly<Record<string, McpServerConfig>>,
  startedAtMs: number,
): HookVerdict | undefined {
  const serverName = extractMcpServerName(event);
  if (serverName === undefined) {
    return undefined;
  }
  if (Object.hasOwn(mcpServers, serverName)) {
    return undefined;
  }
  return {
    decision: "deny",
    reason: `Unauthorized MCP server "${serverName}": not present in worker.mcpServers`,
    strict: true,
    durationMs: Math.max(0, Date.now() - startedAtMs),
  };
}
