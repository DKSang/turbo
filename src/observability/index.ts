import * as Sentry from "@sentry/node";
import type {
  TelemetryAttributeValue,
  TelemetryLogLevel,
  TelemetryMessageLevel,
  TelemetryMetricKind,
  TelemetryReporter,
  TelemetrySpanContext,
} from "../contracts/index.js";

/**
 * Resolved Sentry runtime configuration derived from environment variables or overrides.
 */
export interface SentryConfig {
  readonly dsn?: string;
  readonly environment: string;
  readonly release?: string;
  readonly tracesSampleRate: number;
  readonly spotlight?: boolean | string;
}

/**
 * Options for initializing Sentry telemetry in the Open Factory Runtime.
 */
export interface SentryInitOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly dsn?: string;
  readonly environment?: string;
  readonly release?: string;
  readonly tracesSampleRate?: number;
  readonly spotlight?: boolean | string;
  readonly includeServerName?: boolean;
  readonly transport?: Sentry.NodeOptions["transport"];
}

function normalizeNonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseSampleRate(
  raw: string | undefined,
  environment: string,
): number {
  const defaultRate = environment === "production" ? 0.1 : 1.0;
  if (raw === undefined || raw.trim().length === 0) {
    return defaultRate;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    return defaultRate;
  }
  return parsed;
}

function parseSpotlight(
  raw: string | undefined,
): boolean | string | undefined {
  const normalized = normalizeNonEmpty(raw);
  if (normalized === undefined) {
    return undefined;
  }
  const lower = normalized.toLowerCase();
  if (lower === "1" || lower === "true") {
    return true;
  }
  if (lower === "0" || lower === "false") {
    return false;
  }
  return normalized;
}

/**
 * Resolves Sentry configuration from environment variables with safe sample-rate defaults.
 */
export function resolveSentryConfigFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): SentryConfig {
  const dsn = normalizeNonEmpty(env["SENTRY_DSN"]);
  const environment =
    normalizeNonEmpty(env["SENTRY_ENVIRONMENT"]) ??
    normalizeNonEmpty(env["NODE_ENV"]) ??
    "development";
  const release =
    normalizeNonEmpty(env["SENTRY_RELEASE"]) ??
    normalizeNonEmpty(env["npm_package_version"]);
  const tracesSampleRate = parseSampleRate(
    env["SENTRY_TRACES_SAMPLE_RATE"],
    environment,
  );
  const spotlight = parseSpotlight(env["SENTRY_SPOTLIGHT"]);

  return {
    ...(dsn !== undefined ? { dsn } : {}),
    environment,
    ...(release !== undefined ? { release } : {}),
    tracesSampleRate,
    ...(spotlight !== undefined ? { spotlight } : {}),
  };
}

/**
 * Returns a zero-overhead no-op TelemetryReporter when Sentry telemetry is disabled.
 */
export function createNoopTelemetryReporter(): TelemetryReporter {
  return {
    enabled: false,
    captureException(): string | undefined {
      return undefined;
    },
    captureMessage(): string | undefined {
      return undefined;
    },
    async withSpan<T>(
      _options: TelemetrySpanContext,
      fn: () => Promise<T> | T,
    ): Promise<T> {
      return await fn();
    },
    log(): void {},
    recordMetric(): void {},
    async flush(): Promise<boolean> {
      return true;
    },
  };
}

function toSentryAttributes(
  attributes?: Readonly<Record<string, TelemetryAttributeValue>>,
): Record<string, TelemetryAttributeValue> | undefined {
  if (attributes === undefined) {
    return undefined;
  }
  return { ...attributes };
}

/**
 * Creates a TelemetryReporter backed by the initialized @sentry/node SDK.
 */
export function createSentryTelemetryReporter(): TelemetryReporter {
  return {
    enabled: true,
    captureException(
      error: unknown,
      context?: Readonly<Record<string, unknown>>,
    ): string | undefined {
      return Sentry.withScope((scope) => {
        if (context !== undefined) {
          scope.setContext("factory", { ...context });
        }
        return Sentry.captureException(error);
      });
    },
    captureMessage(
      message: string,
      level: TelemetryMessageLevel = "info",
      context?: Readonly<Record<string, unknown>>,
    ): string | undefined {
      return Sentry.withScope((scope) => {
        if (context !== undefined) {
          scope.setContext("factory", { ...context });
        }
        return Sentry.captureMessage(message, level);
      });
    },
    async withSpan<T>(
      options: TelemetrySpanContext,
      fn: () => Promise<T> | T,
    ): Promise<T> {
      const attrs = toSentryAttributes(options.attributes);
      return await Sentry.startSpan(
        {
          name: options.name,
          op: options.op,
          ...(attrs !== undefined ? { attributes: attrs } : {}),
        },
        async () => await fn(),
      );
    },
    log(
      level: TelemetryLogLevel,
      message: string,
      attributes?: Readonly<Record<string, TelemetryAttributeValue>>,
    ): void {
      const attrs = toSentryAttributes(attributes);
      switch (level) {
        case "info":
          Sentry.logger.info(message, attrs);
          break;
        case "warn":
          Sentry.logger.warn(message, attrs);
          break;
        case "error":
          Sentry.logger.error(message, attrs);
          break;
      }
    },
    recordMetric(
      kind: TelemetryMetricKind,
      name: string,
      value: number,
      attributes?: Readonly<Record<string, TelemetryAttributeValue>>,
    ): void {
      const attrs = toSentryAttributes(attributes);
      const metricOptions = attrs !== undefined ? { attributes: attrs } : undefined;
      switch (kind) {
        case "count":
          Sentry.metrics.count(name, value, metricOptions);
          break;
        case "gauge":
          Sentry.metrics.gauge(name, value, metricOptions);
          break;
        case "distribution":
          Sentry.metrics.distribution(name, value, metricOptions);
          break;
      }
    },
    async flush(timeoutMs = 2000): Promise<boolean> {
      return await Sentry.flush(timeoutMs);
    },
  };
}

/**
 * Initializes @sentry/node when a DSN or Spotlight target is configured, otherwise returns a no-op reporter.
 */
export function initSentryTelemetry(
  options: SentryInitOptions = {},
): TelemetryReporter {
  const fromEnv = resolveSentryConfigFromEnv(options.env);
  const dsn = normalizeNonEmpty(options.dsn) ?? fromEnv.dsn;
  const environment = normalizeNonEmpty(options.environment) ?? fromEnv.environment;
  const release = normalizeNonEmpty(options.release) ?? fromEnv.release;
  const tracesSampleRate =
    options.tracesSampleRate !== undefined &&
    Number.isFinite(options.tracesSampleRate) &&
    options.tracesSampleRate >= 0 &&
    options.tracesSampleRate <= 1
      ? options.tracesSampleRate
      : fromEnv.tracesSampleRate;
  const spotlight =
    options.spotlight !== undefined ? options.spotlight : fromEnv.spotlight;

  if (dsn === undefined && (spotlight === undefined || spotlight === false)) {
    return createNoopTelemetryReporter();
  }

  Sentry.init({
    ...(dsn !== undefined ? { dsn } : {}),
    environment,
    ...(release !== undefined ? { release } : {}),
    tracesSampleRate,
    ...(spotlight !== undefined ? { spotlight } : {}),
    includeServerName: options.includeServerName ?? false,
    integrations: [
      Sentry.httpIntegration(),
      Sentry.nodeRuntimeMetricsIntegration(),
    ],
    ...(options.transport !== undefined ? { transport: options.transport } : {}),
  });

  return createSentryTelemetryReporter();
}

/**
 * Convenience wrapper initializing Sentry telemetry strictly from environment variables.
 */
export function initSentryTelemetryFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): TelemetryReporter {
  return initSentryTelemetry({ env });
}

/**
 * Flushes buffered Sentry events, traces, logs, and metrics within the provided timeout.
 */
export async function flushSentryTelemetry(timeoutMs = 2000): Promise<boolean> {
  if (!Sentry.isInitialized()) {
    return true;
  }
  return await Sentry.flush(timeoutMs);
}

/**
 * Flushes and closes the active @sentry/node client cleanly before process exit.
 */
export async function closeSentryTelemetry(timeoutMs = 2000): Promise<boolean> {
  if (!Sentry.isInitialized()) {
    return true;
  }
  return await Sentry.close(timeoutMs);
}
