import { runTurbo, type TurboOptions } from "./turbo.js";

/** `turbo <target-repo-path>`: returns the process exit code. */
export async function runCli(argv: string[], options: Omit<TurboOptions, "targetRepo"> = {}): Promise<number> {
  const out = options.out ?? ((l: string) => console.log(l));
  const [target, ...extra] = argv;
  if (!target || extra.length > 0 || target.startsWith("-")) {
    out("usage: npm run turbo -- <target-repo-path>");
    return 1;
  }
  return (await runTurbo({ ...options, targetRepo: target, out })).exitCode;
}
