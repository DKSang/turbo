import * as Sentry from "@sentry/node";
import { afterEach, describe, expect, it } from "vitest";
import {
  DefaultFactoryApiServer,
  closeSentryTelemetry,
  createNoopTelemetryReporter,
  initSentryTelemetry,
  initSentryTelemetryFromEnv,
  resolveSentryConfigFromEnv,
  runCli,
  type AutomationRouter,
  type BlueprintEngine,
  type CompiledFactory,
  type RunStore,
  type TelemetryReporter,
  type TelemetrySpanContext,
  type WebhookIngress,
} from "../../src/index.js";

afterEach(async () => {
  await closeSentryTelemetry(1000);
});

describe("Sentry observability integration", () => {
  it("resolves environment configuration with safe defaults", () => {
    const devConfig = resolveSentryConfigFromEnv({});
    expect(devConfig.dsn).toBeUndefined();
    expect(devConfig.environment).toBe("development");
    expect(devConfig.tracesSampleRate).toBe(1.0);

    const prodConfig = resolveSentryConfigFromEnv({
      NODE_ENV: "production",
      SENTRY_DSN: "  https://public@o1.ingest.sentry.io/42  ",
      SENTRY_RELEASE: "0.2.0",
    });
    expect(prodConfig.dsn).toBe("https://public@o1.ingest.sentry.io/42");
    expect(prodConfig.environment).toBe("production");
    expect(prodConfig.release).toBe("0.2.0");
    expect(prodConfig.tracesSampleRate).toBe(0.1);

    const invalidRateConfig = resolveSentryConfigFromEnv({
      SENTRY_ENVIRONMENT: "staging",
      SENTRY_TRACES_SAMPLE_RATE: "invalid",
      SENTRY_SPOTLIGHT: "true",
    });
    expect(invalidRateConfig.environment).toBe("staging");
    expect(invalidRateConfig.tracesSampleRate).toBe(1.0);
    expect(invalidRateConfig.spotlight).toBe(true);
  });

  it("no-ops cleanly when SENTRY_DSN and SENTRY_SPOTLIGHT are unset", async () => {
    const reporter = initSentryTelemetryFromEnv({});
    expect(reporter.enabled).toBe(false);
    expect(Sentry.isInitialized()).toBe(false);
    expect(reporter.captureException(new Error("ignored"))).toBeUndefined();
    expect(reporter.captureMessage("ignored", "info")).toBeUndefined();

    const result = await reporter.withSpan(
      { name: "offline.op", op: "test" },
      async () => "ok",
    );
    expect(result).toBe("ok");
    reporter.log("info", "noop");
    reporter.recordMetric("count", "noop.count", 1);
    expect(await reporter.flush(100)).toBe(true);
  });

  it("captures errors, spans, logs, and metrics via @sentry/node when configured", async () => {
    const sentEnvelopes: string[] = [];
    const reporter = initSentryTelemetry({
      dsn: "https://3f418e6d88e4ba101eb437a920f0f6be@o1.ingest.sentry.io/1",
      environment: "test",
      release: "0.2.0-test",
      tracesSampleRate: 1.0,
      transport: () =>
        Sentry.createTransport({ recordDroppedEvent: () => {} }, async (request) => {
          sentEnvelopes.push(
            typeof request.body === "string"
              ? request.body
              : Buffer.from(request.body).toString("utf8"),
          );
          return { statusCode: 200 };
        }),
    });

    expect(reporter.enabled).toBe(true);
    expect(Sentry.isInitialized()).toBe(true);

    const spanValue = await reporter.withSpan(
      {
        name: "factory validate",
        op: "cli.command",
        attributes: { command: "validate" },
      },
      async () => {
        reporter.log("info", "Validating factory", { command: "validate" });
        reporter.recordMetric("count", "factory.cli.runs", 1, {
          command: "validate",
        });
        return 42;
      },
    );
    expect(spanValue).toBe(42);

    const eventId = reporter.captureException(
      new Error("Simulated Sentry telemetry error"),
      { component: "observability-test" },
    );
    expect(typeof eventId).toBe("string");
    expect(eventId?.length).toBeGreaterThan(0);

    const flushed = await reporter.flush(2000);
    expect(flushed).toBe(true);
    const serialized = sentEnvelopes.join("\n");
    expect(serialized).toContain("Simulated Sentry telemetry error");
  });

  it("wires TelemetryReporter into API server 500 errors and CLI commands", async () => {
    const recordedSpans: TelemetrySpanContext[] = [];
    const capturedErrors: Array<{
      readonly error: unknown;
      readonly context?: Readonly<Record<string, unknown>>;
    }> = [];

    const spyTelemetry: TelemetryReporter = {
      ...createNoopTelemetryReporter(),
      enabled: true,
      captureException(error, context) {
        capturedErrors.push({ error, context });
        return "evt-test-1";
      },
      async withSpan(options, fn) {
        recordedSpans.push(options);
        return await fn();
      },
    };

    const minimalFactory = {
      name: "telemetry-test-factory",
      schemaVersion: "0.2.0",
    } as unknown as CompiledFactory;

    const throwingStore = {
      async getMetricsSummary() {
        throw new Error("Metrics store unavailable");
      },
    } as unknown as RunStore;

    const server = new DefaultFactoryApiServer({
      factory: minimalFactory,
      store: throwingStore,
      engine: {} as BlueprintEngine,
      webhookIngress: {} as WebhookIngress,
      automationRouter: {} as AutomationRouter,
      telemetry: spyTelemetry,
    });

    const bound = await server.start();
    try {
      const response = await fetch(`${bound.url}/api/v1/metrics`);
      expect(response.status).toBe(500);
      expect(capturedErrors).toHaveLength(1);
      expect(capturedErrors[0]?.context).toEqual({
        component: "api-server",
        method: "GET",
        path: "/api/v1/metrics",
      });
      expect(recordedSpans.some((s) => s.op === "http.server")).toBe(true);
    } finally {
      await server.stop();
    }

    const cliResult = await runCli(["validate", "."], {
      telemetry: spyTelemetry,
      compiler: {
        async compile() {
          throw new Error("unused");
        },
        async validate() {
          throw new Error("Simulated CLI compiler crash");
        },
      },
    });
    expect(cliResult.exitCode).toBe(1);
    expect(recordedSpans.some((s) => s.name === "factory validate")).toBe(true);
    expect(capturedErrors).toHaveLength(2);
    expect(capturedErrors[1]?.context).toEqual({
      component: "cli",
      command: "validate",
    });
  });
});
