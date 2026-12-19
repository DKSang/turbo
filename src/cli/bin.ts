#!/usr/bin/env node
import { runCli } from "./index.js";

const result = await runCli(process.argv.slice(2), {
  writeStdout: (text) => {
    process.stdout.write(text);
  },
  writeStderr: (text) => {
    process.stderr.write(text);
  },
});

process.exitCode = result.exitCode;
