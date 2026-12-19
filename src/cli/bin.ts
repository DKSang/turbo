#!/usr/bin/env node
import { basename } from "node:path";
import {
  closeSentryTelemetry,
  initSentryTelemetryFromEnv,
} from "../observability/index.js";

const telemetry = initSentryTelemetryFromEnv(process.env);
const { runCli } = await import("./index.js");

try {
  const result = await runCli(process.argv.slice(2), {
    binaryName: basename(process.argv[1] ?? "turbo"),
    telemetry,
    writeStdout: (text) => {
      process.stdout.write(text);
    },
    writeStderr: (text) => {
      process.stderr.write(text);
    },
  });
  process.exitCode = result.exitCode;
} catch (error) {
  telemetry.captureException(error, { component: "cli-bin" });
  process.stderr.write(
    `${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
} finally {
  if (telemetry.enabled) {
    await closeSentryTelemetry(2000);
  }
}
