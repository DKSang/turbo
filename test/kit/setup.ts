import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(tmpdir(), "turbo-gitcfg-"));
const file = path.join(dir, "gitconfig");
writeFileSync(file, "[user]\n\tname = Turbo Test\n\temail = turbo-test@example.invalid\n[core]\n\tautocrlf = false\n[init]\n\tdefaultBranch = main\n");
process.env.GIT_CONFIG_GLOBAL = file;
process.env.GIT_CONFIG_NOSYSTEM = "1";
