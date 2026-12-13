import { runGateBenchCli } from "./gate-bench-cli.js";

process.exitCode = await runGateBenchCli(process.argv.slice(2));
