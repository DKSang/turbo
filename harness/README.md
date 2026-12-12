# Portable 4-Layer Agent Harness

A pure-Python 3.11+ stdlib guardrail engine that keeps AI coding agents and human contributors aligned across any repository stack (Python, TypeScript, SQL, Data/Fabric BI, and Technical Docs).

## Architecture: 4 Layers + 4 Anti-Tamper Rings

1. **Layer 1 (`L1_ARCH`) — Architectural Invariants:**
   - AST/ESM module dependency DAG enforcement (`dep_graph.py`)
   - Banned pattern rules (`banned_patterns.py`)
   - Doc layout and temp-file quarantine (`taxonomy.py`)
   - Deterministic SSOT Markdown rendering and drift check (`ssot_render.py`)
2. **Layer 2 (`L2_STATIC`) — Static Quality & Evidence Hygiene:**
   - Language adapters for Python (`ruff`, `mypy`, `ty`, `tach`, `pytest`), TypeScript (`tsc`, `oxlint`, `eslint`, `depcruise`, `knip`), SQL (`sqlglot`, `sqlfluff`), `ast-grep`, and Fabric BI (`TMDL`/`DAX`/`PBIR`)
   - Pure-stdlib builtins for secrets hygiene, inline suppression blocking (`# noqa`, `# type: ignore`, `@ts-ignore`), ticketed TODOs, relative markdown links, and metric evidence verification
3. **Layer 3 (`L3_VERIFY`) — Executable Contracts & Evidence Packets:**
   - Declarative contracts (`harness/project/verify_contracts/*.yaml`), exclusive hardware/browser locks, live-env safety gates, SHA-256 `EvidencePacket` records, and `feature_map.yaml` validation
4. **Layer 4 (`L4_PROSE`) — Governance, Gardening & Anti-Tampering:**
   - `<= 100`-line `AGENTS.md` Rule-to-Enforcer matrix (`agents_gen.py`)
   - Time-bounded human waivers (`exceptions.yaml`) and incident-to-rule graduation (`graduate.py`)
   - Four defensive rings: (1) `PreToolUse` / `PostToolUse` hook shims, (2) inline suppression bans, (3) `harness/VERSION` `MANIFEST.sha256` integrity verification, (4) CI tamper-diff gate against base branch.

## 15-Minute Adoption Quickstart

### Option A: Copier Template (recommended for multi-repo upgrades)

`copier copy` copies only the portable `harness/` engine (`harness/__init__.py`, `harness/cli.py`, `harness/VERSION`, `harness/README.md`, `harness/core/**`, `harness/profiles/**`) and `evidence/schema/**`, then automatically runs `harness init` with your prompt answers (`--name`, `--description`, `--profiles`, `--ci-provider`, `--immutable-extra`, `--enable-ssot-ledger`):

```bash
copier copy <harness-template-repo-url> .
python harness/cli.py check --full
python harness/cli.py audit --strict
```

### Option B: Direct Vendored Copy (100% offline, zero extra tools)

1. Copy `harness/` and `evidence/schema/evidence-entry.schema.json` into the target repository root.
2. Auto-detect stack profiles and scaffold `harness.yaml`, `harness/project/*`, `AGENTS.md`, and hook shims:

```bash
python harness/cli.py init
# Optional flags:
#   --name <project> --description "<summary>" --profiles python,typescript
#   --ci-provider github|ado --immutable-extra "config/**,docs/spec/**" --enable-ssot-ledger
```

3. Run static checks and strict governance audit:

```bash
python harness/cli.py check --full
python harness/cli.py audit --strict
```

4. Optionally activate local Git hooks (never modifies `.git/config` automatically):

```bash
git config core.hooksPath harness/.git-hooks
```

## Upgrading `harness/core/` Safely

Pull upstream improvements to `harness/core/` and `harness/profiles/` without overwriting your repo's `harness.yaml` or `harness/project/`:

```bash
copier update
python harness/cli.py sync-hooks --update-manifest
python harness/cli.py audit --strict
```

## Sample `harness.yaml` Manifests

### 1. Fabric BI / Data Engineering Stack

```yaml
schema_version: 1

project:
  name: analytics-semantic-models
  description: Fabric semantic models, PBIR reports, and benchmark scripts
  default_base_branch: main

extends:
  - harness/profiles/base.yaml
  - harness/profiles/python.yaml
  - harness/profiles/sql.yaml
  - harness/profiles/data-fabric-bi.yaml
  - harness/profiles/docs-reports.yaml

layer1_arch:
  ssot_renders:
    - id: L1.SSOT.AGENTS_MD
      generator: agents_matrix
      output: AGENTS.md
      max_lines: 100
    - id: L1.SSOT.LAB_REGISTER
      generator: markdown_table
      source_glob: "evidence/entries/*.yaml"
      template: "harness/project/templates/lab-results-register.md.tmpl"
      output: "docs/reports/lab-results-register.md"
      enabled: true

layer2_static:
  python:
    paths: ["src", "scripts", "tests"]
    ruff_cmd: "python -m ruff check src scripts tests"
    mypy_cmd: "python -m mypy src"
    unit_test_cmd: "python -m pytest -q tests/unit"
  fabric_bi:
    enabled: true
    model_roots: ["fabric-items", "fabric-items-variant"]

hooks:
  targets: [antigravity, git, ci]
  ci_provider: ado
```

### 2. TypeScript + FastAPI Web/API Stack

```yaml
schema_version: 1

project:
  name: commerce-web-api
  description: React/TypeScript frontend and FastAPI Python backend
  default_base_branch: main

extends:
  - harness/profiles/base.yaml
  - harness/profiles/python.yaml
  - harness/profiles/typescript.yaml
  - harness/profiles/sql.yaml
  - harness/profiles/docs-reports.yaml

layer1_arch:
  dependency_graph:
    - engine: python_ast
      root: backend/app
      modules:
        models:   { allow: [] }
        schemas:  { allow: [models] }
        services: { allow: [models, schemas] }
        api:      { allow: [schemas, services] }
    - engine: ts_esm
      root: web/src
      modules:
        shared:   { allow: [] }
        api:      { allow: [shared] }
        features: { allow: [shared, api] }
        app:      { allow: [shared, api, features] }
  ssot_renders:
    - id: L1.SSOT.AGENTS_MD
      generator: agents_matrix
      output: AGENTS.md
      max_lines: 100

layer2_static:
  python:
    paths: ["backend/app", "backend/tests"]
    ruff_cmd: "python -m ruff check backend/app backend/tests"
    mypy_cmd: "python -m mypy backend/app"
    unit_test_cmd: "python -m pytest -q backend/tests"
  typescript:
    paths: ["web/src"]
    tsc_cmd: "tsc --noEmit -p web/tsconfig.json"

hooks:
  targets: [antigravity, cursor, git, ci]
  ci_provider: github
```

## Opt-In Structured Evidence Ledger (`harness render`)

Store quantitative benchmark records as sharded YAML files under `evidence/entries/*.yaml` conforming to `evidence/schema/evidence-entry.schema.json`. Each `current` entry enforces `n >= 1`, numeric `value`, non-empty `raw_artifacts[{path, sha256}]`, and `superseded_by: null`.

1. Preview generated Markdown and unified diff without modifying disk:

```bash
python harness/cli.py render --source-glob "evidence/entries/*.yaml" --dry-run
```

2. Regenerate enabled SSOT targets (`AGENTS.md` and Markdown registers):

```bash
python harness/cli.py render --target all
```

3. Enforce zero-byte drift and schema validity in CI:

```bash
python harness/cli.py render --target all --check
```
