import type { AgentProvider } from "@ai-hero/sandcastle";

/**
 * What one iteration cost, from the `result` event of the agent's stream-json output. A field the agent did not report is
 * null, and `unavailable_reason` says why.
 */
export interface IterationUsage {
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  turns: number | null;
  total_cost_usd: number | null;
  unavailable_reason?: string;
}

const FIELD_SOURCES = {
  input_tokens: (e: ResultEvent) => e.usage?.input_tokens,
  output_tokens: (e: ResultEvent) => e.usage?.output_tokens,
  cache_read_tokens: (e: ResultEvent) => e.usage?.cache_read_input_tokens,
  cache_write_tokens: (e: ResultEvent) => e.usage?.cache_creation_input_tokens,
  turns: (e: ResultEvent) => e.num_turns,
  total_cost_usd: (e: ResultEvent) => e.total_cost_usd,
} as const;

interface ResultEvent {
  type: "result";
  num_turns?: unknown;
  total_cost_usd?: unknown;
  usage?: { input_tokens?: unknown; output_tokens?: unknown; cache_read_input_tokens?: unknown; cache_creation_input_tokens?: unknown };
}

type Field = keyof typeof FIELD_SOURCES;

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

function parseResultEvent(line: string): ResultEvent | undefined {
  if (!line.startsWith("{")) return undefined;
  try {
    const event = JSON.parse(line);
    if (event?.type === "result") return event;
    if (event?.event === "result" && typeof event.result === "object" && event.result !== null) {
      const r = event.result as {
        num_turns?: unknown;
        total_cost_usd?: unknown;
        usage?: {
          input_tokens?: unknown;
          output_tokens?: unknown;
          cache_read_tokens?: unknown;
          cache_read_input_tokens?: unknown;
          cache_write_tokens?: unknown;
          cache_creation_input_tokens?: unknown;
        };
      };
      const u = typeof r.usage === "object" && r.usage !== null ? r.usage : undefined;
      return {
        type: "result",
        num_turns: r.num_turns,
        total_cost_usd: r.total_cost_usd,
        usage: u
          ? {
              input_tokens: u.input_tokens,
              output_tokens: u.output_tokens,
              cache_read_input_tokens: u.cache_read_tokens ?? u.cache_read_input_tokens,
              cache_creation_input_tokens: u.cache_write_tokens ?? u.cache_creation_input_tokens,
            }
          : undefined,
      };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function sumUsage(events: ResultEvent[]): IterationUsage {
  const withUsage = events.filter((e) => typeof e.usage === "object" && e.usage !== null);
  if (withUsage.length === 0) {
    const none = { input_tokens: null, output_tokens: null, cache_read_tokens: null, cache_write_tokens: null, turns: null, total_cost_usd: null };
    return { ...none, unavailable_reason: "the agent emitted no result event with usage" };
  }
  const fields = {} as Record<Field, number | null>;
  const missing: Field[] = [];
  for (const [field, read] of Object.entries(FIELD_SOURCES) as [Field, (e: ResultEvent) => unknown][]) {
    const values = withUsage.map(read).filter(isCount);
    fields[field] = values.length === 0 ? null : values.reduce((a, b) => a + b, 0);
    if (values.length === 0) missing.push(field);
  }
  return missing.length === 0 ? fields : { ...fields, unavailable_reason: `the agent's result event did not report ${missing.join(", ")}` };
}

export interface UsageTap {
  provider: AgentProvider;
  usage(): IterationUsage;
}

/**
 * Wrap an agent provider so the raw `result` events of its output are kept. Sandcastle's own parsing drops the cost and
 * turn count, and Turbo runs agents with session capture off, so the stream is the only place they can be read.
 */
export function tapUsage(provider: AgentProvider): UsageTap {
  const results: ResultEvent[] = [];
  return {
    provider: {
      ...provider,
      parseStreamLine(line) {
        const result = parseResultEvent(line);
        if (result) results.push(result);
        return provider.parseStreamLine(line);
      },
    },
    usage: () => sumUsage(results),
  };
}
