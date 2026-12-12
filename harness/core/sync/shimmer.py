"""Idempotent cross-agent, Git, and CI hook shim generator plus core VERSION manifest."""

from __future__ import annotations

import argparse
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import stat
import sys
import tempfile
from typing import Any, Literal, Sequence

from harness import __version__ as HARNESS_VERSION
from harness.core.config import (
    DEFAULT_COMPILED_POLICY_REL,
    build_compiled_policy_payload,
    load_config,
    load_structured_file,
)
from harness.core.hook_runtime import (
    CORE_IMMUTABLE_FLOOR_PATHS,
    compute_policy_body_sha256,
)
from harness.core.schema import (
    Finding,
    HarnessConfig,
    match_glob,
    normalize_posix_path,
)

SUPPORTED_TARGETS: tuple[str, ...] = (
    "antigravity",
    "git",
    "ci",
    "cursor",
    "codex",
    "claude",
)

ADO_PROVIDERS: frozenset[str] = frozenset({"ado", "azure", "azure-pipelines"})

VERSION_FILE_REL = "harness/VERSION"
_TRACKED_CORE_DIRS: tuple[str, ...] = ("harness/core", "harness/profiles")
_TRACKED_CORE_FILES: tuple[str, ...] = ("harness/cli.py",)
_IGNORED_MANIFEST_DIRS: frozenset[str] = frozenset({"__pycache__", ".pytest_cache", ".mypy_cache"})
_IGNORED_MANIFEST_SUFFIXES: tuple[str, ...] = (".pyc", ".pyo")
_IGNORED_MANIFEST_NAMES: frozenset[str] = frozenset({".DS_Store", "Thumbs.db"})

ArtifactStatus = Literal["unchanged", "updated", "created", "drifted", "missing"]


class SyncError(ValueError):
    """Raised when hook synchronization fails validation or target guards."""


class ClaudeProtectedError(SyncError):
    """Raised when --targets claude is requested while .claude/** is immutable."""


@dataclass(frozen=True)
class GeneratedArtifact:
    """Single deterministic file managed by sync-hooks."""

    rel_path: str
    content: str
    executable: bool = False


@dataclass(frozen=True)
class ArtifactSyncStatus:
    """Comparison or write outcome for one generated artifact."""

    rel_path: str
    status: ArtifactStatus
    executable: bool = False

    def to_dict(self) -> dict[str, Any]:
        return {
            "path": self.rel_path,
            "status": self.status,
            "executable": self.executable,
        }


@dataclass(frozen=True)
class SyncReport:
    """Aggregated outcome of `harness sync-hooks`."""

    targets: tuple[str, ...]
    check_only: bool
    artifacts: tuple[ArtifactSyncStatus, ...]
    manifest_updated: bool = False
    git_opt_in_hint: str | None = None

    @property
    def drifted_paths(self) -> tuple[str, ...]:
        return tuple(a.rel_path for a in self.artifacts if a.status in ("drifted", "missing"))

    @property
    def clean(self) -> bool:
        return len(self.drifted_paths) == 0

    def to_dict(self) -> dict[str, Any]:
        return {
            "command": "sync-hooks",
            "targets": list(self.targets),
            "check_only": self.check_only,
            "clean": self.clean,
            "manifest_updated": self.manifest_updated,
            "drifted_count": len(self.drifted_paths),
            "artifacts": [a.to_dict() for a in self.artifacts],
            "git_opt_in_hint": self.git_opt_in_hint,
        }


def is_claude_immutable(config: HarnessConfig) -> bool:
    """Return True if anti_tamper.immutable_paths locks .claude/** against edits."""
    for pat in config.anti_tamper.immutable_paths:
        if match_glob(".claude/settings.json", pat, case_sensitive=False) or match_glob(
            ".claude", pat, case_sensitive=False
        ):
            return True
    return False


def _validate_targets(targets: Sequence[str], config: HarnessConfig) -> tuple[str, ...]:
    normalized: list[str] = []
    for raw in targets:
        item = raw.strip().lower()
        if not item:
            continue
        if item not in SUPPORTED_TARGETS:
            allowed = ", ".join(SUPPORTED_TARGETS)
            raise SyncError(f"Unsupported hook sync target {raw!r} (expected one of: {allowed}).")
        if item not in normalized:
            normalized.append(item)

    if "claude" in normalized and is_claude_immutable(config):
        raise ClaudeProtectedError(
            "Refusing --targets claude: '.claude/**' is locked in anti_tamper.immutable_paths. "
            "Never modify protected .claude/ configuration; remove 'claude' from targets."
        )
    return tuple(normalized)


def _collect_config_source_files(
    repo_root: Path,
    config: HarnessConfig,
    *,
    force_stdlib_yaml: bool = True,
) -> tuple[list[str], str]:
    root = Path(repo_root).resolve()
    exc_raw = config.layer4_prose.get("exceptions_file", "harness/project/exceptions.yaml")
    exc_rel = (
        normalize_posix_path(str(exc_raw))
        if isinstance(exc_raw, str) and exc_raw.strip()
        else "harness/project/exceptions.yaml"
    )

    if not config.source_path:
        return [], exc_rel

    main_path = (root / normalize_posix_path(config.source_path)).resolve()
    if not main_path.is_file():
        return [], exc_rel

    collected: set[str] = set()
    visited: set[Path] = set()

    def _walk(path: Path) -> None:
        resolved = path.resolve()
        if resolved in visited or not resolved.is_file():
            return
        visited.add(resolved)
        collected.add(normalize_posix_path(resolved, root))
        try:
            data = load_structured_file(resolved, force_stdlib_yaml=force_stdlib_yaml)
        except Exception:
            return
        extends_raw = data.get("extends")
        if isinstance(extends_raw, list):
            for rel_profile in extends_raw:
                if isinstance(rel_profile, str) and rel_profile.strip():
                    _walk((root / rel_profile).resolve())

    _walk(main_path)

    exc_full = (root / exc_rel).resolve()
    if exc_full.is_file():
        collected.add(normalize_posix_path(exc_full, root))

    return sorted(collected), exc_rel


def render_compiled_policy(
    repo_root: Path,
    config: HarnessConfig,
    *,
    force_stdlib_yaml: bool = True,
) -> GeneratedArtifact:
    """Render deterministic pure-JSON compiled policy cache with floor paths and policy_sha256."""
    payload = build_compiled_policy_payload(config)
    anti_raw = payload.get("anti_tamper")
    anti_dict: dict[str, Any] = dict(anti_raw) if isinstance(anti_raw, dict) else {}
    existing_imm = anti_dict.get("immutable_paths")
    merged_imm: list[str] = []
    seen_lower: set[str] = set()
    for item in (
        *(existing_imm if isinstance(existing_imm, list) else []),
        *CORE_IMMUTABLE_FLOOR_PATHS,
    ):
        if isinstance(item, str) and item.strip():
            norm = normalize_posix_path(item)
            low = norm.lower()
            if norm and low not in seen_lower:
                seen_lower.add(low)
                merged_imm.append(norm)
    anti_dict["immutable_paths"] = merged_imm
    payload["anti_tamper"] = anti_dict

    source_files, exc_rel = _collect_config_source_files(
        repo_root,
        config,
        force_stdlib_yaml=force_stdlib_yaml,
    )
    if source_files:
        payload["source_files"] = source_files
    payload["exceptions_file"] = exc_rel
    payload["policy_sha256"] = compute_policy_body_sha256(payload)
    encoded = json.dumps(payload, indent=2, sort_keys=True, ensure_ascii=False) + "\n"
    return GeneratedArtifact(
        rel_path=normalize_posix_path(DEFAULT_COMPILED_POLICY_REL),
        content=encoded,
        executable=False,
    )


def _render_antigravity_hooks() -> GeneratedArtifact:
    doc = {
        "_generated_by": "harness sync-hooks (do not edit manually; edit harness.yaml and re-run)",
        "harness-guardrails": {
            "PostToolUse": [
                {
                    "hooks": [
                        {
                            "command": "python harness/cli.py hook --agent antigravity --event post-tool-use",
                            "timeout": 20,
                            "type": "command",
                        }
                    ],
                    "matcher": (
                        "edit_file|write_file|write_to_file|"
                        "replace_file_content|multi_replace_file_content"
                    ),
                }
            ],
            "PreToolUse": [
                {
                    "hooks": [
                        {
                            "command": "python harness/cli.py hook --agent antigravity --event pre-tool-use",
                            "timeout": 10,
                            "type": "command",
                        }
                    ],
                    "matcher": (
                        "run_command|edit_file|write_file|read_file|"
                        "write_to_file|replace_file_content|multi_replace_file_content|view_file"
                    ),
                }
            ],
            "Stop": [
                {
                    "hooks": [
                        {
                            "command": "python harness/cli.py hook --agent antigravity --event stop",
                            "timeout": 30,
                            "type": "command",
                        }
                    ],
                    "matcher": "*",
                }
            ],
        },
    }
    return GeneratedArtifact(
        rel_path=".agents/hooks.json",
        content=json.dumps(doc, indent=2, sort_keys=True, ensure_ascii=False) + "\n",
        executable=False,
    )


def _render_git_hooks() -> tuple[GeneratedArtifact, GeneratedArtifact]:
    pre_commit = "\n".join(
        [
            "#!/bin/sh",
            "# Generated by harness sync-hooks (do not edit manually).",
            "set -eu",
            "",
            'PYTHON_BIN="${HARNESS_PYTHON:-python}"',
            'if ! command -v "$PYTHON_BIN" >/dev/null 2>&1; then',
            '  PYTHON_BIN="python3"',
            "fi",
            "",
            '"$PYTHON_BIN" harness/cli.py hook --agent git --event pre-commit',
            '"$PYTHON_BIN" harness/cli.py check --fast --changed-only',
            "",
        ]
    )
    pre_push = "\n".join(
        [
            "#!/bin/sh",
            "# Generated by harness sync-hooks (do not edit manually).",
            "# Preserves git-lfs pre-push chaining when git-lfs is installed.",
            "set -eu",
            "",
            'PYTHON_BIN="${HARNESS_PYTHON:-python}"',
            'if ! command -v "$PYTHON_BIN" >/dev/null 2>&1; then',
            '  PYTHON_BIN="python3"',
            "fi",
            "",
            'REMOTE_NAME="${1:-}"',
            'REF_PAYLOAD="$(cat)"',
            "",
            'if [ -n "$REF_PAYLOAD" ]; then',
            '  printf \'%s\\n\' "$REF_PAYLOAD" | "$PYTHON_BIN" harness/cli.py hook --agent git --event pre-push --remote "$REMOTE_NAME"',
            "fi",
            "",
            '"$PYTHON_BIN" harness/cli.py check --full --scope all',
            "",
            "if command -v git-lfs >/dev/null 2>&1; then",
            '  if [ -n "$REF_PAYLOAD" ]; then',
            '    printf \'%s\\n\' "$REF_PAYLOAD" | git lfs pre-push "$@"',
            "  else",
            '    git lfs pre-push "$@"',
            "  fi",
            "fi",
            "",
        ]
    )
    return (
        GeneratedArtifact(
            rel_path="harness/.git-hooks/pre-commit",
            content=pre_commit,
            executable=True,
        ),
        GeneratedArtifact(
            rel_path="harness/.git-hooks/pre-push",
            content=pre_push,
            executable=True,
        ),
    )


_CI_RING4_CORE_FLOOR: tuple[str, ...] = (
    "harness.yaml",
    "harness.yml",
    "harness.json",
    "harness/core/**",
    "harness/profiles/**",
    "harness/VERSION",
    "harness/cli.py",
    "harness/project/exceptions.yaml",
    "harness/.generated/policy.json",
    "harness/.git-hooks/**",
    ".agents/hooks.json",
    ".cursor/hooks.json",
    ".codex/hooks.json",
    ".github/workflows/**",
    "azure-pipelines*.yml",
)


def _render_ci_tamper_gate_python_lines(indent: str, approval_hint: str) -> list[str]:
    """Render pure-stdlib Ring 4 tamper-diff Python snippet reading immutable_paths from BASE_REF."""
    floor_lines = [f'    "{glob}",' for glob in _CI_RING4_CORE_FLOOR]
    body = [
        "import json",
        "import os",
        "import posixpath",
        "import re",
        "import subprocess",
        "import sys",
        "",
        "CORE_FLOOR = (",
        *floor_lines,
        ")",
        "",
        "def norm_path(raw):",
        '    s = posixpath.normpath(raw.replace("\\\\", "/"))',
        '    while s.startswith("./"):',
        "        s = s[2:]",
        '    return "" if s == "." else s.rstrip("/")',
        "",
        "def match_glob(path, pat):",
        '    g = re.sub(r"/+", "/", pat.replace("\\\\", "/"))',
        '    while g.startswith("./"):',
        "        g = g[2:]",
        '    g = g.rstrip("/")',
        '    out = [r"\\A"]',
        "    i, n = 0, len(g)",
        "    while i < n:",
        '        if i > 0 and g[i:] == "/**":',
        '            out.append(r"(?:/.*)?")',
        "            i += 3",
        '        elif g[i : i + 3] == "**/":',
        '            out.append(r"(?:.+/)?")',
        "            i += 3",
        '        elif g[i : i + 2] == "**":',
        '            out.append(r".*")',
        "            i += 2",
        '        elif g[i] == "*":',
        '            out.append(r"[^/]*")',
        "            i += 1",
        '        elif g[i] == "?":',
        '            out.append(r"[^/]")',
        "            i += 1",
        "        else:",
        "            out.append(re.escape(g[i]))",
        "            i += 1",
        '    out.append(r"\\Z")',
        '    return re.match("".join(out), path, re.IGNORECASE) is not None',
        "",
        "def git_show(base_ref, rel):",
        "    res = subprocess.run(",
        '        ["git", "show", f"{base_ref}:{rel}"],',
        "        capture_output=True,",
        "        text=True,",
        "        check=False,",
        "    )",
        "    return res.stdout if res.returncode == 0 else None",
        "",
        "def strip_yaml_comment(line):",
        "    in_s = False",
        "    in_d = False",
        "    for idx, ch in enumerate(line):",
        '        if ch == "\'" and not in_d:',
        "            in_s = not in_s",
        '        elif ch == \'"\' and not in_s:',
        "            in_d = not in_d",
        '        elif ch == "#" and not in_s and not in_d and (idx == 0 or line[idx - 1] in " \\t"):',
        "            return line[:idx].rstrip()",
        "    return line.rstrip()",
        "",
        "def parse_yaml_list(text, key):",
        "    items = []",
        "    lines = text.splitlines()",
        '    pat = re.compile(rf"^(\\s*){re.escape(key)}\\s*:\\s*(.*)$")',
        "    for idx, raw in enumerate(lines):",
        "        m = pat.match(raw)",
        "        if not m:",
        "            continue",
        "        indent = len(m.group(1))",
        "        rest = strip_yaml_comment(m.group(2)).strip()",
        '        if rest.startswith("[") and rest.endswith("]"):',
        '            for tok in rest[1:-1].split(","):',
        '                val = tok.strip().strip("\'\\"")',
        "                if val:",
        "                    items.append(val)",
        "            continue",
        "        j = idx + 1",
        "        while j < len(lines):",
        "            ln = strip_yaml_comment(lines[j])",
        "            stripped = ln.strip()",
        "            if not stripped:",
        "                j += 1",
        "                continue",
        '            cur_indent = len(ln) - len(ln.lstrip(" "))',
        '            if cur_indent < indent or (cur_indent == indent and not stripped.startswith("-")):',
        "                break",
        '            if stripped.startswith("-"):',
        '                val = stripped[1:].strip().strip("\'\\"")',
        "                if val:",
        "                    items.append(val)",
        "            j += 1",
        "    return items",
        "",
        "def load_base_immutable_paths(base_ref):",
        "    globs = list(CORE_FLOOR)",
        "    visited = set()",
        '    queue = ["harness.yaml", "harness.yml", "harness.json"]',
        "    while queue:",
        "        rel = queue.pop(0)",
        "        if rel in visited:",
        "            continue",
        "        visited.add(rel)",
        "        content = git_show(base_ref, rel)",
        "        if not content:",
        "            continue",
        '        if rel.endswith(".json"):',
        "            try:",
        "                doc = json.loads(content)",
        "            except ValueError:",
        "                continue",
        "            if isinstance(doc, dict):",
        '                exts = doc.get("extends", [])',
        "                if isinstance(exts, list):",
        "                    for ext in exts:",
        "                        if isinstance(ext, str) and ext.strip():",
        "                            queue.append(norm_path(ext))",
        '                anti = doc.get("anti_tamper", {})',
        "                if isinstance(anti, dict):",
        '                    imms = anti.get("immutable_paths", [])',
        "                    if isinstance(imms, list):",
        "                        for item in imms:",
        "                            if isinstance(item, str) and item.strip() and item not in globs:",
        "                                globs.append(item)",
        "            continue",
        '        for ext in parse_yaml_list(content, "extends"):',
        "            norm_ext = norm_path(ext)",
        "            if norm_ext and norm_ext not in visited:",
        "                queue.append(norm_ext)",
        '        for item in parse_yaml_list(content, "immutable_paths"):',
        "            if item not in globs:",
        "                globs.append(item)",
        "    return globs",
        "",
        'base = os.environ["BASE_REF"]',
        "protected_globs = load_base_immutable_paths(base)",
        "proc = subprocess.run(",
        '    ["git", "diff", "--name-only", f"{base}...HEAD"],',
        "    capture_output=True,",
        "    text=True,",
        "    check=False,",
        ")",
        "if proc.returncode != 0:",
        '    print(f"TAMPER GATE ERROR: git diff failed for {base}...HEAD: {proc.stderr}", file=sys.stderr)',
        "    sys.exit(1)",
        "changed = [norm_path(p) for p in proc.stdout.splitlines() if p.strip()]",
        "touched = [p for p in changed if any(match_glob(p, g) for g in protected_globs)]",
        'if touched and os.environ.get("HARNESS_MAINTAINER_APPROVED", "").lower() != "true":',
        "    print(",
        f'        "TAMPER GATE BLOCKED: immutable paths modified without {approval_hint}:",',
        "        touched,",
        "        file=sys.stderr,",
        "    )",
        "    sys.exit(1)",
        'print(f"Tamper-diff check passed ({len(changed)} changed files, {len(touched)} protected).")',
    ]
    return [f"{indent}{line}" if line else "" for line in body]


def _render_ado_pipeline(base_branch: str) -> GeneratedArtifact:
    content = "\n".join(
        [
            "# Generated by harness sync-hooks (do not edit manually; edit harness.yaml and re-run).",
            "# Ring 4 Anti-Tampering Gate: pair with Azure Repos Required Reviewers / CODEOWNERS.",
            "trigger:",
            "  branches:",
            "    include:",
            f"      - {base_branch}",
            "      - release/*",
            "",
            "pr:",
            "  branches:",
            "    include:",
            f"      - {base_branch}",
            "      - release/*",
            "",
            "pool:",
            "  vmImage: ubuntu-latest",
            "",
            "steps:",
            "  - checkout: self",
            "    fetchDepth: 0",
            "",
            "  - task: UsePythonVersion@0",
            "    displayName: Use Python 3.12",
            "    inputs:",
            "      versionSpec: '3.12'",
            "",
            "  - script: python harness/cli.py audit --strict",
            "    displayName: 'Harness Ring 3: Governance, Waivers, Sync & MANIFEST.sha256 Audit'",
            "",
            "  - script: python harness/cli.py check --full --format sarif > $(Build.ArtifactStagingDirectory)/harness.sarif",
            "    displayName: 'Harness Ring 2: Full Static Guardrail Check (SARIF)'",
            "",
            "  - script: |",
            f'      BASE_BRANCH="${{SYSTEM_PULLREQUEST_TARGETBRANCH:-refs/heads/{base_branch}}}"',
            '      BASE_BRANCH="${BASE_BRANCH#refs/heads/}"',
            '      git fetch origin "+refs/heads/$BASE_BRANCH:refs/remotes/origin/$BASE_BRANCH"',
            '      BASE_REF="origin/$BASE_BRANCH" python - <<\'PY\'',
            *_render_ci_tamper_gate_python_lines("      ", "maintainer approval"),
            "      PY",
            "    displayName: 'Harness Ring 4: Protected-Path Tamper Diff Check'",
            "    env:",
            "      HARNESS_MAINTAINER_APPROVED: $(HARNESS_MAINTAINER_APPROVED)",
            "",
            "  - task: PublishBuildArtifacts@1",
            "    condition: always()",
            "    displayName: Publish Harness SARIF Report",
            "    inputs:",
            "      PathtoPublish: $(Build.ArtifactStagingDirectory)/harness.sarif",
            "      ArtifactName: harness-sarif",
            "",
        ]
    )
    return GeneratedArtifact(
        rel_path="azure-pipelines-harness.yml",
        content=content,
        executable=False,
    )


def _render_github_workflow(base_branch: str) -> GeneratedArtifact:
    content = "\n".join(
        [
            "# Generated by harness sync-hooks (do not edit manually; edit harness.yaml and re-run).",
            "# Ring 4 Anti-Tampering Gate: pair with .github/CODEOWNERS and branch protection.",
            "name: Harness Guardrails",
            "",
            "on:",
            "  push:",
            f"    branches: [{base_branch}, 'release/**']",
            "  pull_request:",
            f"    branches: [{base_branch}, 'release/**']",
            "",
            "jobs:",
            "  harness:",
            "    runs-on: ubuntu-latest",
            "    steps:",
            "      - uses: actions/checkout@v4",
            "        with:",
            "          fetch-depth: 0",
            "",
            "      - uses: actions/setup-python@v5",
            "        with:",
            "          python-version: '3.12'",
            "",
            "      - name: 'Ring 3: Audit governance, waivers, shims, and MANIFEST.sha256'",
            "        run: python harness/cli.py audit --strict",
            "",
            "      - name: 'Ring 2: Full static checks (SARIF)'",
            "        run: python harness/cli.py check --full --format sarif > harness.sarif",
            "",
            "      - name: 'Ring 4: Protected-path tamper diff gate'",
            "        env:",
            "          HARNESS_MAINTAINER_APPROVED: ${{ contains(github.event.pull_request.labels.*.name, 'harness-maintainer-approved') }}",
            "        run: |",
            f'          BASE_BRANCH="${{GITHUB_BASE_REF:-{base_branch}}}"',
            '          git fetch origin "+refs/heads/$BASE_BRANCH:refs/remotes/origin/$BASE_BRANCH"',
            '          BASE_REF="origin/$BASE_BRANCH" python - <<\'PY\'',
            *_render_ci_tamper_gate_python_lines(
                "          ",
                "harness-maintainer-approved label / CODEOWNERS",
            ),
            "          PY",
            "",
        ]
    )
    return GeneratedArtifact(
        rel_path=".github/workflows/harness.yml",
        content=content,
        executable=False,
    )


def _render_cursor_hooks() -> GeneratedArtifact:
    doc = {
        "hooks": {
            "postToolUse": [
                {
                    "command": "python harness/cli.py hook --agent cursor --event post-tool-use",
                    "failClosed": False,
                    "matcher": "Write|StrReplace|Edit",
                    "timeout": 20,
                }
            ],
            "preToolUse": [
                {
                    "command": "python harness/cli.py hook --agent cursor --event pre-tool-use",
                    "failClosed": True,
                    "matcher": "Shell|Write|StrReplace|Edit|Read",
                    "timeout": 10,
                }
            ],
            "stop": [
                {
                    "command": "python harness/cli.py hook --agent cursor --event stop",
                    "failClosed": False,
                    "timeout": 30,
                }
            ],
        },
        "version": 1,
    }
    return GeneratedArtifact(
        rel_path=".cursor/hooks.json",
        content=json.dumps(doc, indent=2, sort_keys=True, ensure_ascii=False) + "\n",
        executable=False,
    )


def _render_codex_hooks() -> GeneratedArtifact:
    doc = {
        "_generated_by": "harness sync-hooks (do not edit manually; edit harness.yaml and re-run)",
        "hooks": {
            "PostToolUse": [
                {
                    "command": "python harness/cli.py hook --agent codex --event post-tool-use",
                    "matcher": "write_file|edit_file|apply_patch",
                    "timeout": 20,
                }
            ],
            "PreToolUse": [
                {
                    "command": "python harness/cli.py hook --agent codex --event pre-tool-use",
                    "matcher": "shell|exec_command|write_file|edit_file|read_file|apply_patch",
                    "timeout": 10,
                }
            ],
            "Stop": [
                {
                    "command": "python harness/cli.py hook --agent codex --event stop",
                    "matcher": "*",
                    "timeout": 30,
                }
            ],
        },
    }
    return GeneratedArtifact(
        rel_path=".codex/hooks.json",
        content=json.dumps(doc, indent=2, sort_keys=True, ensure_ascii=False) + "\n",
        executable=False,
    )


def _render_claude_hooks(repo_root: Path) -> GeneratedArtifact:
    """Render .claude/settings.json hooks block ONLY for repos that do NOT lock .claude/**."""
    existing: dict[str, Any] = {}
    target = Path(repo_root).resolve() / ".claude" / "settings.json"
    if target.is_file():
        try:
            loaded = json.loads(target.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                existing = dict(loaded)
        except (OSError, json.JSONDecodeError):
            existing = {}

    existing["hooks"] = {
        "PostToolUse": [
            {
                "hooks": [
                    {
                        "command": 'python "${CLAUDE_PROJECT_DIR}/harness/cli.py" hook --agent claude --event post-tool-use',
                        "timeout": 20,
                        "type": "command",
                    }
                ],
                "matcher": "Edit|Write|MultiEdit",
            }
        ],
        "PreToolUse": [
            {
                "hooks": [
                    {
                        "command": 'python "${CLAUDE_PROJECT_DIR}/harness/cli.py" hook --agent claude --event pre-tool-use',
                        "timeout": 10,
                        "type": "command",
                    }
                ],
                "matcher": "Read|Edit|Write|MultiEdit|NotebookEdit|Bash",
            }
        ],
    }
    return GeneratedArtifact(
        rel_path=".claude/settings.json",
        content=json.dumps(existing, indent=2, sort_keys=True, ensure_ascii=False) + "\n",
        executable=False,
    )


def plan_sync_artifacts(
    repo_root: Path,
    config: HarnessConfig,
    *,
    targets: Sequence[str] | None = None,
    ci_provider: str | None = None,
    force_stdlib_yaml: bool = True,
) -> tuple[tuple[str, ...], list[GeneratedArtifact]]:
    """Compute the deterministic set of artifacts for the requested hook targets."""
    raw_targets = config.hooks.targets if targets is None else targets
    resolved_targets = _validate_targets(raw_targets, config)
    if not resolved_targets:
        return (), []

    artifacts: list[GeneratedArtifact] = [
        render_compiled_policy(repo_root, config, force_stdlib_yaml=force_stdlib_yaml)
    ]

    effective_provider = (ci_provider or config.hooks.ci_provider or "github").strip().lower()
    base_branch = config.project.default_base_branch or "main"

    for target in resolved_targets:
        if target == "antigravity":
            artifacts.append(_render_antigravity_hooks())
        elif target == "git":
            artifacts.extend(_render_git_hooks())
        elif target == "ci":
            if effective_provider in ADO_PROVIDERS:
                artifacts.append(_render_ado_pipeline(base_branch))
            else:
                artifacts.append(_render_github_workflow(base_branch))
        elif target == "cursor":
            artifacts.append(_render_cursor_hooks())
        elif target == "codex":
            artifacts.append(_render_codex_hooks())
        elif target == "claude":
            artifacts.append(_render_claude_hooks(repo_root))

    return resolved_targets, artifacts


def _atomic_write_text(path: Path, content: str, *, executable: bool = False) -> None:
    target = Path(path).resolve()
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=f".{target.name}.",
        suffix=".tmp",
        dir=str(target.parent),
    )
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(content)
        if executable and os.name != "nt":
            current_mode = tmp_path.stat().st_mode
            tmp_path.chmod(current_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
        os.replace(tmp_path, target)
    except Exception:
        if tmp_path.exists():
            tmp_path.unlink(missing_ok=True)
        raise


def _read_normalized_bytes(path: Path) -> bytes | None:
    if not path.is_file():
        return None
    return path.read_bytes()


def collect_core_manifest_entries(repo_root: Path) -> dict[str, str]:
    """Compute sorted SHA-256 checksums for harness/core/**, harness/profiles/**, and harness/cli.py."""
    root = Path(repo_root).resolve()
    entries: dict[str, str] = {}

    for rel_file in _TRACKED_CORE_FILES:
        full = root / rel_file
        if full.is_file():
            entries[normalize_posix_path(full, root)] = hashlib.sha256(full.read_bytes()).hexdigest()

    for rel_dir in _TRACKED_CORE_DIRS:
        base_dir = root / rel_dir
        if not base_dir.is_dir():
            continue
        for dirpath, dirnames, filenames in os.walk(base_dir):
            dirnames[:] = sorted(d for d in dirnames if d not in _IGNORED_MANIFEST_DIRS)
            cur = Path(dirpath)
            for fname in sorted(filenames):
                if fname in _IGNORED_MANIFEST_NAMES or fname.endswith(_IGNORED_MANIFEST_SUFFIXES):
                    continue
                full = cur / fname
                entries[normalize_posix_path(full, root)] = hashlib.sha256(full.read_bytes()).hexdigest()

    return dict(sorted(entries.items()))


def render_version_manifest(repo_root: Path, *, version: str = HARNESS_VERSION) -> str:
    """Format canonical harness/VERSION containing semver and sorted MANIFEST.sha256 lines."""
    entries = collect_core_manifest_entries(repo_root)
    lines = [
        f"version: {version}",
        "# MANIFEST.sha256",
    ]
    for rel_path, digest in entries.items():
        lines.append(f"{digest}  {rel_path}")
    return "\n".join(lines) + "\n"


def write_version_manifest(repo_root: Path, *, version: str = HARNESS_VERSION) -> Path:
    """Atomically write harness/VERSION with deterministic sorted SHA-256 entries."""
    root = Path(repo_root).resolve()
    target = root / VERSION_FILE_REL
    content = render_version_manifest(root, version=version)
    existing = _read_normalized_bytes(target)
    if existing != content.encode("utf-8"):
        _atomic_write_text(target, content, executable=False)
    return target


def sync_hooks(
    repo_root: Path,
    config: HarnessConfig,
    *,
    targets: Sequence[str] | None = None,
    ci_provider: str | None = None,
    check_only: bool = False,
    update_manifest: bool = False,
    force_stdlib_yaml: bool = True,
) -> SyncReport:
    """Compile policy.json and synchronize enabled shims idempotently (or check for drift)."""
    root = Path(repo_root).resolve()
    resolved_targets, planned = plan_sync_artifacts(
        root,
        config,
        targets=targets,
        ci_provider=ci_provider,
        force_stdlib_yaml=force_stdlib_yaml,
    )

    statuses: list[ArtifactSyncStatus] = []
    for artifact in planned:
        full_path = root / artifact.rel_path
        expected_bytes = artifact.content.encode("utf-8")
        current_bytes = _read_normalized_bytes(full_path)

        if current_bytes == expected_bytes:
            statuses.append(
                ArtifactSyncStatus(
                    rel_path=artifact.rel_path,
                    status="unchanged",
                    executable=artifact.executable,
                )
            )
            continue

        if check_only:
            statuses.append(
                ArtifactSyncStatus(
                    rel_path=artifact.rel_path,
                    status="missing" if current_bytes is None else "drifted",
                    executable=artifact.executable,
                )
            )
        else:
            status: ArtifactStatus = "created" if current_bytes is None else "updated"
            _atomic_write_text(full_path, artifact.content, executable=artifact.executable)
            statuses.append(
                ArtifactSyncStatus(
                    rel_path=artifact.rel_path,
                    status=status,
                    executable=artifact.executable,
                )
            )

    manifest_updated = False
    if update_manifest:
        if check_only:
            manifest_path = root / VERSION_FILE_REL
            expected_manifest = render_version_manifest(root).encode("utf-8")
            current_manifest = _read_normalized_bytes(manifest_path)
            if current_manifest == expected_manifest:
                statuses.append(ArtifactSyncStatus(rel_path=VERSION_FILE_REL, status="unchanged"))
            else:
                statuses.append(
                    ArtifactSyncStatus(
                        rel_path=VERSION_FILE_REL,
                        status="missing" if current_manifest is None else "drifted",
                    )
                )
        else:
            write_version_manifest(root)
            manifest_updated = True

    git_hint: str | None = None
    if "git" in resolved_targets and not check_only:
        git_hint = "git config core.hooksPath harness/.git-hooks"

    return SyncReport(
        targets=resolved_targets,
        check_only=check_only,
        artifacts=tuple(statuses),
        manifest_updated=manifest_updated,
        git_opt_in_hint=git_hint,
    )


def check_shims(
    repo_root: Path,
    config: HarnessConfig,
    *,
    strict: bool = False,
    force_stdlib_yaml: bool = True,
) -> list[Finding]:
    """Audit hook shims and compiled policy.json for drift without writing any files."""
    del strict
    if not config.hooks.targets:
        return []

    try:
        report = sync_hooks(
            repo_root,
            config,
            targets=config.hooks.targets,
            check_only=True,
            force_stdlib_yaml=force_stdlib_yaml,
        )
    except ClaudeProtectedError as exc:
        return [
            Finding(
                rule_id="L4.SYNC.FORBIDDEN_TARGET",
                layer="L4_PROSE",
                scope="harness",
                severity="error",
                path="harness.yaml",
                line=None,
                message=str(exc),
                invariant="hooks.targets must never target .claude/ while .claude/** is immutable.",
                fix_hint="Remove 'claude' from hooks.targets in harness.yaml.",
            )
        ]

    findings: list[Finding] = []
    for item in report.artifacts:
        if item.status in ("missing", "drifted"):
            state_desc = "missing on disk" if item.status == "missing" else "drifted from harness.yaml"
            findings.append(
                Finding(
                    rule_id="L4.SYNC.SHIM_DRIFT",
                    layer="L4_PROSE",
                    scope="harness",
                    severity="error",
                    path=item.rel_path,
                    line=None,
                    message=f"Generated hook artifact '{item.rel_path}' is {state_desc}.",
                    invariant="Compiled policy.json and enabled hook shims must stay synchronized with harness.yaml.",
                    fix_hint="Run `python harness/cli.py sync-hooks` to resynchronize policy.json and hook shims.",
                )
            )
    return findings


def _render_sync_text(report: SyncReport) -> str:
    lines: list[str] = []
    mode_label = "check" if report.check_only else "sync"
    targets_csv = ",".join(report.targets) if report.targets else "(none)"
    lines.append(f"harness sync-hooks ({mode_label}, targets={targets_csv}):")
    for item in report.artifacts:
        lines.append(f"  [{item.status.upper()}] {item.rel_path}")
    if report.manifest_updated:
        lines.append(f"  [UPDATED] {VERSION_FILE_REL}")
    if report.git_opt_in_hint:
        lines.append(
            "Opt-in Git hook activation (.git/config is never mutated automatically): "
            f"`{report.git_opt_in_hint}`"
        )
    if report.check_only:
        summary = "PASS (0 drift)" if report.clean else f"FAIL ({len(report.drifted_paths)} drifted/missing)"
        lines.append(f"Result: {summary}")
    return "\n".join(lines)


class SyncSubcommand:
    """CLI SubcommandPlugin for `python harness/cli.py sync-hooks`."""

    name: str = "sync-hooks"
    help: str = "Compile policy.json and synchronize cross-agent, Git, and CI hook shims."

    def configure_parser(self, parser: argparse.ArgumentParser) -> None:
        parser.add_argument(
            "--targets",
            default=None,
            help="Comma-separated sync targets (antigravity,git,ci,cursor,codex). Defaults to harness.yaml hooks.targets.",
        )
        parser.add_argument(
            "--ci-provider",
            choices=("ado", "github"),
            default=None,
            help="Override CI workflow provider (defaults to harness.yaml hooks.ci_provider).",
        )
        parser.add_argument(
            "--check",
            action="store_true",
            help="Check for shim/policy drift without writing files (exit 1 on drift).",
        )
        parser.add_argument(
            "--update-manifest",
            action="store_true",
            help="Regenerate harness/VERSION MANIFEST.sha256 for core files.",
        )
        parser.add_argument(
            "--format",
            choices=("text", "json"),
            default="text",
            dest="output_format",
            help="Output format (default: text).",
        )
        parser.add_argument(
            "--config",
            default=None,
            help="Explicit path to harness.yaml or harness.json.",
        )
        parser.add_argument(
            "--repo-root",
            default=None,
            dest="sync_repo_root",
            help="Repository root directory override.",
        )

    def run(self, args: argparse.Namespace, repo_root: Path) -> int:
        effective_root = (
            Path(args.sync_repo_root).resolve() if args.sync_repo_root else repo_root.resolve()
        )
        config_path = Path(args.config) if args.config else None
        config = load_config(effective_root, config_path=config_path, force_stdlib_yaml=True)

        targets_arg: list[str] | None = None
        if args.targets is not None:
            targets_arg = [tok.strip() for tok in str(args.targets).split(",") if tok.strip()]

        try:
            report = sync_hooks(
                effective_root,
                config,
                targets=targets_arg,
                ci_provider=args.ci_provider,
                check_only=bool(args.check),
                update_manifest=bool(args.update_manifest),
                force_stdlib_yaml=True,
            )
        except SyncError as exc:
            print(f"sync-hooks error: {exc}", file=sys.stderr)
            return 2

        if args.output_format == "json":
            print(json.dumps(report.to_dict(), indent=2, ensure_ascii=False))
        else:
            print(_render_sync_text(report))

        if args.check and not report.clean:
            return 1
        return 0


CLI_COMMAND = SyncSubcommand()
