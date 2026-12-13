import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect } from "vitest";
import type { GatedRun, GateInput } from "../../src/guardrail.js";
import { buildTargetRepo } from "./target-repo.js";

const NOQA = "x = 1  # noqa\n";
const BAN_FOO = `schema_version: 1
project:
  name: sample-target
extends:
  - builtin:base
layer1_arch:
  banned_patterns:
    - id: REPO.BAN.FOO
      paths: ["**/*.py", "**/*.md"]
      regex: 'FORBIDDEN_FOO'
      fix_hint: "Do not use FORBIDDEN_FOO."
`;

export interface GateFixture {
  input: GateInput;
}

type Tree = Record<string, string | null>;

const BASE: Tree = {
  "harness.yaml": BAN_FOO,
  "edited.py": "x = 1\n",
  "deleted.py": NOQA,
  "renamed-from.py": NOQA,
  "moved.py": NOQA,
  "docs/target.md": "# Target\n",
  "docs/guide.md": "# Guide\n\nSee [the target](target.md).\n",
};

const HEAD_CHANGES: Tree = {
  "edited.py": NOQA,
  "added.py": "FORBIDDEN_FOO = 1\n",
  "deleted.py": null,
  "renamed-from.py": null,
  "renamed-to.py": NOQA,
  "moved.py": "y = 2\n\n\n" + NOQA,
  "docs/target.md": null,
};

function write(root: string, tree: Tree): void {
  for (const [rel, text] of Object.entries(tree)) {
    const file = path.join(root, rel);
    if (text === null) rmSync(file);
    else {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, text);
    }
  }
}

/** A target repo with a base commit and a head commit that edits, adds, deletes, renames and moves findings, and breaks a doc link in an untouched file. */
export function buildGateFixture(): GateFixture {
  const repo = buildTargetRepo();
  const commit = (message: string, tree: Tree) => {
    write(repo.root, tree);
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", message);
    return repo.git("rev-parse", "HEAD").trim();
  };
  const checkout = (sha: string, name: string) => {
    const worktree = path.join(repo.root, ".git", `gate-fixture-${name}`);
    repo.git("worktree", "add", "-q", "--detach", worktree, sha);
    return { commit: sha, worktree };
  };
  const base = commit("base", BASE);
  const head = commit("head", HEAD_CHANGES);
  return { input: { repoRoot: repo.root, base: checkout(base, "base"), head: checkout(head, "head") } };
}

const keyOf = (layer: string, f: GatedRun["new_findings"][number]) => [layer, f.rule_id, f.path ?? "", f.message].join("|");

/** The multiset of new findings across layers, as sorted `layer|rule|path|message` keys. */
export const newFindingKeys = (runs: GatedRun[]): string[] => runs.flatMap((r) => r.new_findings.map((f) => keyOf(r.layer, f))).sort();

/** Fails unless the candidate's runs hold exactly the reference's multiset of new findings. */
export const expectSameNewFindings = (candidate: GatedRun[], reference: GatedRun[]): void => {
  expect(newFindingKeys(candidate)).toEqual(newFindingKeys(reference));
};
