"""Cross-agent hook runtime (`python harness/cli.py hook`) and pure PolicyEvaluator."""

from __future__ import annotations

import argparse
import ast
import base64
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import sys
import tempfile
import time
from typing import Any, Literal, Mapping, Sequence

from harness.core.schema import (
    PolicyDecision,
    match_glob,
    normalize_posix_path,
)

AgentName = Literal["antigravity", "claude", "cursor", "codex", "git"]
HookPhase = Literal["pre-tool-use", "post-tool-use", "stop", "pre-commit", "pre-push"]
ActionKind = Literal["read", "write", "exec", "stop", "unknown"]

DEFAULT_COMPILED_POLICY_REL = Path("harness/.generated/policy.json")
DEFAULT_STOP_MAX_RETRIES = 3

CORE_IMMUTABLE_FLOOR_PATHS: tuple[str, ...] = (
    "harness/core/**",
    "harness/profiles/**",
    "harness/VERSION",
    "harness/cli.py",
    "harness.yaml",
    "harness/.generated/policy.json",
    "harness/.git-hooks/**",
)

_CONFIG_FILENAMES: tuple[str, ...] = ("harness.yaml", "harness.yml", "harness.json")

_PHASE_ALIASES: dict[str, HookPhase] = {
    "pre-tool-use": "pre-tool-use",
    "pretooluse": "pre-tool-use",
    "pre_tool_use": "pre-tool-use",
    "beforetool": "pre-tool-use",
    "before-tool": "pre-tool-use",
    "beforeshellexecution": "pre-tool-use",
    "post-tool-use": "post-tool-use",
    "posttooluse": "post-tool-use",
    "post_tool_use": "post-tool-use",
    "aftertool": "post-tool-use",
    "after-tool": "post-tool-use",
    "afterfileedit": "post-tool-use",
    "stop": "stop",
    "pre-commit": "pre-commit",
    "precommit": "pre-commit",
    "pre_commit": "pre-commit",
    "pre-push": "pre-push",
    "prepush": "pre-push",
    "pre_push": "pre-push",
}

_WRITE_TOOLS: frozenset[str] = frozenset(
    {
        "write",
        "edit",
        "multiedit",
        "multi_edit",
        "strreplace",
        "str_replace",
        "notebookedit",
        "notebook_edit",
        "write_file",
        "writefile",
        "edit_file",
        "editfile",
        "write_to_file",
        "replace_file_content",
        "multi_replace_file_content",
        "create_file",
        "delete_file",
        "remove_file",
        "apply_patch",
        "patch",
        "save_file",
        "update_file",
        "delete",
    }
)

_READ_TOOLS: frozenset[str] = frozenset(
    {
        "read",
        "read_file",
        "readfile",
        "view_file",
        "view_file_outline",
        "view_code_item",
        "glob",
        "grep",
        "grep_search",
        "find_by_name",
        "list_dir",
        "ls",
        "search",
    }
)

_EXEC_TOOLS: frozenset[str] = frozenset(
    {
        "bash",
        "shell",
        "run_command",
        "runcommand",
        "exec",
        "exec_command",
        "terminal",
        "powershell",
        "pwsh",
        "cmd",
        "beforeshellexecution",
    }
)

_PATH_KEYS: tuple[str, ...] = (
    "file_path",
    "filePath",
    "path",
    "Path",
    "TargetFile",
    "target_file",
    "targetFile",
    "target_path",
    "targetPath",
    "AbsolutePath",
    "absolute_path",
    "notebook_path",
    "NotebookPath",
    "DirectoryPath",
    "SearchPath",
)

_PATH_LIST_KEYS: tuple[str, ...] = ("paths", "files", "file_paths", "TargetFiles")

_COMMAND_KEYS: tuple[str, ...] = (
    "command",
    "CommandLine",
    "command_line",
    "commandLine",
    "cmd",
    "Command",
    "script",
)

_CWD_KEYS: tuple[str, ...] = (
    "cwd",
    "Cwd",
    "working_directory",
    "workingDirectory",
    "workdir",
    "workspace_root",
    "project_dir",
)

_BUILTIN_DENY_BASH_PATTERNS: tuple[tuple[str, str], ...] = (
    (
        r"\bgit\s+commit\b[^\n;&|]*--no-verify\b",
        "Bypassing git commit hooks with --no-verify is forbidden.",
    ),
    (
        r"\bgit\s+push\b[^\n;&|]*(?:--force(?:-with-lease|-if-includes)?|--no-verify)\b",
        "Force-pushing or bypassing git push hooks is forbidden.",
    ),
    (
        r"\bgit\s+config\b[^\n;&|]*\bcore\.hooksPath\b",
        "Mutating git core.hooksPath from an agent shell is forbidden.",
    ),
    (
        r"(?:--snapshot-update|--update-snapshots)\b",
        "Overwriting test snapshots automatically (--snapshot-update) is forbidden.",
    ),
    (
        r"\bcargo\s+insta\s+accept\b",
        "Auto-accepting insta snapshots (cargo insta accept) is forbidden.",
    ),
)

_APPLY_PATCH_PATH_RE = re.compile(
    r"^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+?)\s*$|^\*\*\*\s+Move\s+to:\s*(.+?)\s*$",
    re.MULTILINE,
)

_REDIRECT_TARGET_RE = re.compile(
    r"""(?:[0-9*]*>>|[0-9*]*>\|?)\s*(?:"([^"]+)"|'([^']+)'|([^\s;&|<>]+))"""
)

_INPUT_REDIRECT_TARGET_RE = re.compile(
    r"""(?:\d*<)(?!<)\s*(?:"([^"]+)"|'([^']+)'|([^\s;&|<>]+))"""
)

_INLINE_SCRIPT_EXEC_RE = re.compile(
    r"\b(?:python|python3|py|node|deno|bun|perl|ruby)\b[^\n;&|]*"
    r"(?:\s-(?:c|e|E|p)\b|\s--(?:eval|print)\b)",
    re.IGNORECASE,
)

_HEREDOC_OPERATOR_RE = re.compile(r"""<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([A-Za-z_][A-Za-z0-9_]*))""")

_PIPED_SCRIPT_RE = re.compile(
    r"\|\s*(?:python|python3|py|node|deno|bun|perl|ruby)\b",
    re.IGNORECASE,
)

_INLINE_WRITE_INDICATOR_RE = re.compile(
    r"(?:write_text|write_bytes|writeFile(?:Sync)?|appendFile(?:Sync)?|"
    r"createWriteStream|unlink(?:Sync)?|\brmSync\b|\brmdirSync\b|"
    r"rename(?:Sync)?|copyFile(?:Sync)?|truncate(?:Sync)?|"
    r"Set-Content|Add-Content|Out-File|Remove-Item|Clear-Content|"
    r"Move-Item|Copy-Item|Rename-Item|New-Item|"
    r"\.(?:unlink|rm|rmdir|rename|replace|touch|chmod|truncate)\s*\(|"
    r"\brmtree\b|\bos\.(?:write|remove|unlink|replace|rename|truncate|chmod|rmdir|removedirs)\b|"
    r"\bos\.open\s*\([^)]*(?:O_WRONLY|O_RDWR|O_CREAT|O_TRUNC|O_APPEND)|"
    r"\bshutil\.(?:copy|copy2|copyfile|copytree|move|rmtree)\b|"
    r"\btruncate\s*\(|"
    r"\.open\s*\(\s*(?:mode\s*=\s*)?['\"][rwaxbt+]*[wax+][rwaxbt+]*['\"]|"
    r"open\s*\([^)]*,\s*(?:mode\s*=\s*)?['\"][rwaxbt+]*[wax+][rwaxbt+]*['\"])",
    re.IGNORECASE,
)

_DOUBLE_QUOTED_RE = re.compile(r'"([^"\n]+)"')
_SINGLE_QUOTED_RE = re.compile(r"'([^'\n]+)'")
_BACKTICK_QUOTED_RE = re.compile(r"`([^`\n]+)`")


_ESCAPE_ONLY_LITERAL_RE = re.compile(r"^(?:\\[nrt0abfv\\'\"])+$")


def _iter_quoted_literals(text: str) -> list[str]:
    """Return double-, single-, and backtick-quoted literals (catches nested quotes & JS template literals).

    Literals made only of backslash escapes (`'\\n'`, `'\\r\\n'`) are string escapes in a script, not paths:
    on Windows they would resolve to a drive root and read as a write outside the worktree.
    """
    found: list[str] = []
    for rx in (_DOUBLE_QUOTED_RE, _SINGLE_QUOTED_RE, _BACKTICK_QUOTED_RE):
        for match in rx.finditer(text):
            lit = match.group(1).strip()
            if lit and not _ESCAPE_ONLY_LITERAL_RE.match(lit):
                found.append(lit)
    return found


def _split_flag_value(token: str) -> tuple[str, str] | None:
    """Split `-Flag:value`, `--flag=value`, or `-Flag=value` into (flag_lower, stripped_value)."""
    if not token.startswith("-"):
        return None
    eq_idx = token.find("=")
    colon_idx = token.find(":")
    split_at = -1
    if eq_idx > 1 and colon_idx > 1:
        split_at = min(eq_idx, colon_idx)
    elif eq_idx > 1:
        split_at = eq_idx
    elif colon_idx > 1:
        split_at = colon_idx
    if split_at == -1:
        return None
    key = token[:split_at].lower()
    val = _strip_quotes(_strip_grouping_wrappers(token[split_at + 1 :]))
    return (key, val) if val else None

_DESTRUCTIVE_VERBS: frozenset[str] = frozenset(
    {
        "rm",
        "del",
        "erase",
        "rmdir",
        "rd",
        "mv",
        "move",
        "touch",
        "truncate",
        "chmod",
        "chown",
        "attrib",
        "icacls",
        "remove-item",
        "ri",
        "move-item",
        "mi",
        "set-content",
        "sc",
        "add-content",
        "ac",
        "out-file",
        "clear-content",
        "clc",
        "rename-item",
        "rni",
        "new-item",
        "ni",
    }
)

_COPY_VERBS: frozenset[str] = frozenset({"cp", "copy", "copy-item", "cpi"})
_TEE_VERBS: frozenset[str] = frozenset({"tee", "tee-object"})
_INPLACE_EDIT_VERBS: frozenset[str] = frozenset({"sed", "perl"})
_GIT_WRITE_SUBCOMMANDS: frozenset[str] = frozenset(
    {"rm", "mv", "checkout", "restore", "apply", "am", "reset", "clean"}
)
_POSIX_SHELL_VERBS: frozenset[str] = frozenset({"sh", "bash", "zsh", "dash", "ksh", "ash"})
_POWERSHELL_VERBS: frozenset[str] = frozenset({"pwsh", "powershell"})
_POWERSHELL_VALUE_FLAGS: frozenset[str] = frozenset(
    {
        "-executionpolicy",
        "-ep",
        "-windowstyle",
        "-w",
        "-inputformat",
        "-if",
        "-outputformat",
        "-of",
        "-workingdirectory",
        "-wd",
        "-configurationname",
        "-settingsfile",
    }
)

_FLAG_VALUE_NAMES: frozenset[str] = frozenset(
    {
        "-path",
        "-literalpath",
        "-filepath",
        "-destination",
        "-outfile",
        "-target",
        "-t",
        "--target-directory",
        "-o",
        "--output",
        "-f",
    }
)
_DESTRUCTIVE_SKIP_VALUE_FLAGS: frozenset[str] = frozenset(
    {"-value", "-encoding", "-content", "-newname", "-itemtype"}
)

_IGNORE_TOKENS: frozenset[str] = frozenset(
    {
        "",
        "|",
        "||",
        "&&",
        ";",
        ">",
        ">>",
        "<",
        "2>&1",
        "1>&2",
        "/dev/null",
        "nul",
        "null",
    }
)


@dataclass(frozen=True)
class HookEvent:
    """Normalized agent-independent hook event."""

    agent: AgentName
    phase: HookPhase
    kind: ActionKind
    tool_name: str = ""
    paths: tuple[str, ...] = ()
    command: str = ""
    cwd: str = ""
    session_id: str = ""
    refs: tuple[str, ...] = ()
    remote: str = ""


@dataclass(frozen=True)
class CompiledPolicy:
    """Typed boundary view of compiled policy.json used by PolicyEvaluator."""

    immutable_paths: tuple[str, ...] = ()
    protected_baseline_paths: tuple[str, ...] = ()
    confirm_bash_patterns: tuple[str, ...] = ()
    deny_bash_patterns: tuple[str, ...] = ()
    deny_read_write_globs: tuple[str, ...] = ()
    allow_example_globs: tuple[str, ...] = ()
    default_base_branch: str = "main"
    source_sha256: str = ""
    from_cache: bool = False
    cache_warning: str | None = None
    policy_rel_path: str = "harness/.generated/policy.json"


def compute_policy_body_sha256(payload: Mapping[str, Any]) -> str:
    """Compute deterministic SHA-256 over canonical policy JSON excluding policy_sha256."""
    body = {k: v for k, v in payload.items() if k != "policy_sha256"}
    canonical = json.dumps(body, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _as_str_tuple(raw: Any) -> tuple[str, ...]:
    if not isinstance(raw, (list, tuple)):
        return ()
    return tuple(str(item) for item in raw if isinstance(item, str) and item)


def _merge_immutable_floor(
    configured: Sequence[str],
    policy_rel_path: str = "",
) -> tuple[str, ...]:
    merged: list[str] = []
    seen_lower: set[str] = set()
    extras: list[str] = list(CORE_IMMUTABLE_FLOOR_PATHS)
    if policy_rel_path and not policy_rel_path.startswith(".."):
        extras.append(policy_rel_path)
    for item in (*configured, *extras):
        norm = normalize_posix_path(item)
        if not norm:
            continue
        low = norm.lower()
        if low not in seen_lower:
            seen_lower.add(low)
            merged.append(norm)
    return tuple(merged)


def _policy_from_dict(
    payload: Mapping[str, Any],
    *,
    from_cache: bool,
    cache_warning: str | None = None,
    policy_rel_path: str = "harness/.generated/policy.json",
) -> CompiledPolicy:
    anti = payload.get("anti_tamper")
    anti_map = anti if isinstance(anti, Mapping) else {}
    sec = payload.get("secrets_hygiene")
    sec_map = sec if isinstance(sec, Mapping) else {}
    proj = payload.get("project")
    proj_map = proj if isinstance(proj, Mapping) else {}
    raw_branch = proj_map.get("default_base_branch", "main")
    base_branch = str(raw_branch) if isinstance(raw_branch, str) and raw_branch.strip() else "main"
    return CompiledPolicy(
        immutable_paths=_merge_immutable_floor(
            _as_str_tuple(anti_map.get("immutable_paths")),
            policy_rel_path=policy_rel_path,
        ),
        protected_baseline_paths=_as_str_tuple(anti_map.get("protected_baseline_paths")),
        confirm_bash_patterns=_as_str_tuple(anti_map.get("confirm_bash_patterns")),
        deny_bash_patterns=_as_str_tuple(anti_map.get("deny_bash_patterns")),
        deny_read_write_globs=_as_str_tuple(sec_map.get("deny_read_write_globs")),
        allow_example_globs=_as_str_tuple(sec_map.get("allow_example_globs")),
        default_base_branch=base_branch,
        source_sha256=str(payload.get("source_sha256", "")),
        from_cache=from_cache,
        cache_warning=cache_warning,
        policy_rel_path=policy_rel_path,
    )


def _verify_cached_policy_freshness(
    repo_root: Path,
    policy_path: Path,
    payload: Mapping[str, Any],
    *,
    config_path: Path | None = None,
) -> tuple[bool, str | None]:
    del policy_path
    expected_sha = payload.get("source_sha256")
    source_files = payload.get("source_files")

    if (
        not isinstance(source_files, list)
        or not source_files
        or not all(isinstance(x, str) and x.strip() for x in source_files)
    ):
        return False, "Compiled policy.json missing source_files; falling back to harness.yaml."

    if not isinstance(expected_sha, str) or not expected_sha.strip():
        return False, "Compiled policy.json missing source_sha256; falling back to harness.yaml."

    expected_policy_sha = payload.get("policy_sha256")
    if not isinstance(expected_policy_sha, str) or not expected_policy_sha.strip():
        return False, "Compiled policy.json missing policy_sha256; falling back to harness.yaml."

    if compute_policy_body_sha256(payload) != expected_policy_sha:
        return (
            False,
            "Compiled policy.json integrity hash mismatch (policy_sha256); falling back to harness.yaml.",
        )

    anti_raw = payload.get("anti_tamper")
    anti_map = anti_raw if isinstance(anti_raw, Mapping) else {}
    cached_imm_lower = {
        normalize_posix_path(item).lower() for item in _as_str_tuple(anti_map.get("immutable_paths"))
    }
    missing_floor = [
        floor for floor in CORE_IMMUTABLE_FLOOR_PATHS if floor.lower() not in cached_imm_lower
    ]
    if missing_floor:
        return (
            False,
            "Compiled policy.json missing mandatory core immutable floor paths; falling back to harness.yaml.",
        )

    norm_sources = {normalize_posix_path(rel) for rel in source_files}
    if config_path is not None:
        resolved_cfg = config_path if config_path.is_absolute() else repo_root / config_path
        expected_cfg_rel = normalize_posix_path(resolved_cfg.resolve(), repo_root)
        if expected_cfg_rel not in norm_sources:
            return (
                False,
                f"Compiled policy.json does not cover {expected_cfg_rel}; falling back to config.",
            )
    else:
        for cfg_name in _CONFIG_FILENAMES:
            if (repo_root / cfg_name).is_file():
                if cfg_name not in norm_sources:
                    return (
                        False,
                        f"Compiled policy.json does not cover {cfg_name}; falling back to {cfg_name}.",
                    )
                break

    exc_rel = payload.get("exceptions_file")
    if isinstance(exc_rel, str) and exc_rel.strip():
        norm_exc = normalize_posix_path(exc_rel)
        if norm_exc not in norm_sources and (repo_root / norm_exc).is_file():
            return False, f"Compiled policy cache stale ({norm_exc} added since sync-hooks)."

    hasher = hashlib.sha256()
    for norm_rel in sorted(norm_sources):
        full = repo_root / norm_rel
        if not full.is_file():
            return False, f"Compiled policy cache stale (source file missing: {norm_rel})."
        try:
            data = full.read_bytes()
        except OSError as exc:
            return False, f"Compiled policy cache check failed reading {norm_rel}: {exc}."
        hasher.update(norm_rel.encode("utf-8"))
        hasher.update(b"\0")
        hasher.update(data)
        hasher.update(b"\0")

    actual_sha = hasher.hexdigest()
    if actual_sha != expected_sha:
        return False, "Compiled policy.json hash drift detected; falling back to harness.yaml."
    return True, None


def load_runtime_policy(
    repo_root: Path,
    *,
    policy_path: Path | None = None,
    config_path: Path | None = None,
) -> CompiledPolicy:
    """Load compiled policy.json via pure stdlib json; fall back to config.py on miss/drift."""
    root = Path(repo_root).resolve()
    target = (
        policy_path.resolve()
        if policy_path is not None
        else (root / DEFAULT_COMPILED_POLICY_REL).resolve()
    )
    policy_rel = normalize_posix_path(target, root)
    if policy_rel.startswith("..") or Path(policy_rel).is_absolute():
        policy_rel = normalize_posix_path(DEFAULT_COMPILED_POLICY_REL)
    warning: str | None = None

    if target.is_file():
        try:
            raw_payload = json.loads(target.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            warning = f"Compiled policy.json unreadable ({exc}); falling back to harness.yaml."
        else:
            if isinstance(raw_payload, Mapping):
                fresh, drift_msg = _verify_cached_policy_freshness(
                    root,
                    target,
                    raw_payload,
                    config_path=config_path,
                )
                if fresh:
                    return _policy_from_dict(
                        raw_payload,
                        from_cache=True,
                        policy_rel_path=policy_rel,
                    )
                warning = drift_msg
            else:
                warning = "Compiled policy.json is not a JSON object; falling back to harness.yaml."
    else:
        warning = (
            f"Compiled policy cache missing ({normalize_posix_path(target, root)}); "
            "falling back to harness.yaml."
        )

    from harness.core.config import build_compiled_policy_payload, load_config

    cfg = load_config(root, config_path=config_path, force_stdlib_yaml=True)
    payload = build_compiled_policy_payload(cfg)
    return _policy_from_dict(
        payload,
        from_cache=False,
        cache_warning=warning,
        policy_rel_path=policy_rel,
    )


def normalize_phase(raw_phase: str) -> HookPhase:
    """Normalize cross-agent lifecycle event names into canonical HookPhase."""
    cleaned = raw_phase.strip().lower()
    if cleaned in _PHASE_ALIASES:
        return _PHASE_ALIASES[cleaned]
    compact = cleaned.replace("-", "").replace("_", "")
    if compact in _PHASE_ALIASES:
        return _PHASE_ALIASES[compact]
    raise ValueError(f"Unsupported hook phase: {raw_phase!r}")


def _extract_tool_name(payload: Mapping[str, Any]) -> str:
    for key in ("tool_name", "toolName", "name"):
        val = payload.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    for nested_key in ("toolCall", "tool_call", "tool"):
        nested = payload.get(nested_key)
        if isinstance(nested, Mapping):
            for key in ("name", "tool_name", "toolName"):
                val = nested.get(key)
                if isinstance(val, str) and val.strip():
                    return val.strip()
    return ""


def _extract_input_mapping(payload: Mapping[str, Any]) -> Mapping[str, Any]:
    for key in ("tool_input", "toolInput", "args", "arguments", "input"):
        val = payload.get(key)
        if isinstance(val, Mapping):
            return val
    for nested_key in ("toolCall", "tool_call", "tool"):
        nested = payload.get(nested_key)
        if isinstance(nested, Mapping):
            for arg_key in ("args", "arguments", "tool_input", "input"):
                val = nested.get(arg_key)
                if isinstance(val, Mapping):
                    return val
    return payload


def _collect_paths_from_mapping(mapping: Mapping[str, Any]) -> list[str]:
    paths: list[str] = []
    for key in _PATH_KEYS:
        val = mapping.get(key)
        if isinstance(val, str) and val.strip():
            paths.append(val.strip())
    for list_key in _PATH_LIST_KEYS:
        val = mapping.get(list_key)
        if isinstance(val, list):
            for item in val:
                if isinstance(item, str) and item.strip():
                    paths.append(item.strip())
    edits = mapping.get("edits")
    if isinstance(edits, list):
        for entry in edits:
            if isinstance(entry, Mapping):
                for key in _PATH_KEYS:
                    val = entry.get(key)
                    if isinstance(val, str) and val.strip():
                        paths.append(val.strip())
    patch_text = mapping.get("patch") or mapping.get("input")
    if isinstance(patch_text, str) and "*** " in patch_text:
        for match in _APPLY_PATCH_PATH_RE.finditer(patch_text):
            found = match.group(1) or match.group(2)
            if found and found.strip():
                paths.append(found.strip())
    return paths


def _extract_command(payload: Mapping[str, Any], tool_input: Mapping[str, Any]) -> str:
    for source in (tool_input, payload):
        for key in _COMMAND_KEYS:
            val = source.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
            if isinstance(val, list) and val and all(isinstance(x, str) for x in val):
                return " ".join(val).strip()
    return ""


def _extract_cwd(payload: Mapping[str, Any], tool_input: Mapping[str, Any], fallback: str) -> str:
    for source in (tool_input, payload):
        for key in _CWD_KEYS:
            val = source.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
        roots = source.get("workspace_roots")
        if isinstance(roots, list) and roots and isinstance(roots[0], str) and roots[0].strip():
            return roots[0].strip()
    return fallback


def _extract_session_id(payload: Mapping[str, Any]) -> str:
    for key in ("session_id", "sessionId", "conversation_id", "conversationId"):
        val = payload.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    return "default"


def _classify_action_kind(
    tool_name: str,
    phase: HookPhase,
    command: str,
    paths: Sequence[str],
) -> ActionKind:
    if phase == "stop":
        return "stop"
    norm = tool_name.strip().lower().replace("-", "_")
    if norm in _EXEC_TOOLS:
        return "exec"
    if norm in _WRITE_TOOLS:
        return "write"
    if norm in _READ_TOOLS:
        return "read"
    if command:
        return "exec"
    if paths:
        return "write"
    return "unknown"


def build_hook_event_from_mapping(
    agent: AgentName,
    phase: HookPhase,
    parsed: Mapping[str, Any],
    *,
    cwd: str = "",
    explicit_files: Sequence[str] = (),
) -> tuple[HookEvent, Mapping[str, Any]]:
    """Build a normalized HookEvent and extracted tool_input mapping from an already-parsed JSON object."""
    tool_name = _extract_tool_name(parsed)
    tool_input = _extract_input_mapping(parsed)
    paths: list[str] = list(explicit_files)
    for source in (tool_input, parsed):
        for candidate in _collect_paths_from_mapping(source):
            if candidate not in paths:
                paths.append(candidate)

    command = _extract_command(parsed, tool_input)
    effective_cwd = _extract_cwd(parsed, tool_input, cwd)
    session_id = _extract_session_id(parsed)
    kind = _classify_action_kind(tool_name, phase, command, paths)

    return (
        HookEvent(
            agent=agent,
            phase=phase,
            kind=kind,
            tool_name=tool_name,
            paths=tuple(paths),
            command=command,
            cwd=effective_cwd,
            session_id=session_id,
        ),
        tool_input,
    )


def parse_native_event(
    agent: AgentName,
    phase: HookPhase,
    stdin_text: str,
    *,
    cwd: str = "",
    remote: str = "",
    explicit_files: Sequence[str] = (),
) -> tuple[HookEvent | None, PolicyDecision | None]:
    """Parse native hook stdin payload at the boundary into a HookEvent."""
    if agent == "git":
        refs = tuple(line.strip() for line in stdin_text.splitlines() if line.strip())
        return (
            HookEvent(
                agent="git",
                phase=phase,
                kind="exec",
                tool_name=f"git:{phase}",
                paths=tuple(explicit_files),
                cwd=cwd,
                refs=refs,
                remote=remote,
            ),
            None,
        )

    stripped = stdin_text.strip()
    if not stripped:
        return (
            HookEvent(
                agent=agent,
                phase=phase,
                kind="stop" if phase == "stop" else "unknown",
                paths=tuple(explicit_files),
                cwd=cwd,
            ),
            None,
        )

    try:
        parsed = json.loads(stripped)
    except json.JSONDecodeError as exc:
        if phase == "pre-tool-use":
            return (
                None,
                PolicyDecision(
                    decision="deny",
                    rule_id="AT.HOOK.INVALID_PAYLOAD",
                    reason=f"Malformed hook JSON payload on stdin (fail-closed): {exc}",
                ),
            )
        return (
            HookEvent(
                agent=agent,
                phase=phase,
                kind="stop" if phase == "stop" else "unknown",
                paths=tuple(explicit_files),
                cwd=cwd,
            ),
            None,
        )

    if not isinstance(parsed, Mapping):
        if phase == "pre-tool-use":
            return (
                None,
                PolicyDecision(
                    decision="deny",
                    rule_id="AT.HOOK.INVALID_PAYLOAD",
                    reason="Hook payload must be a JSON object (fail-closed).",
                ),
            )
        return (
            HookEvent(agent=agent, phase=phase, kind="unknown", paths=tuple(explicit_files), cwd=cwd),
            None,
        )

    event, _ = build_hook_event_from_mapping(
        agent,
        phase,
        parsed,
        cwd=cwd,
        explicit_files=explicit_files,
    )
    return event, None


def _strip_quotes(raw: str) -> str:
    s = raw.strip()
    if len(s) >= 2 and s[0] == s[-1] and s[0] in ("'", '"'):
        return s[1:-1]
    return s


def _normalize_target_path(raw_path: str, repo_root: Path, cwd: str = "") -> str:
    cleaned = _strip_quotes(raw_path)
    if not cleaned:
        return ""

    if cleaned.startswith("\\\\?\\") or cleaned.startswith("//?/"):
        rest = cleaned[4:]
        if len(rest) >= 4 and rest[:3].upper() == "UNC" and rest[3] in ("\\", "/"):
            cleaned = "//" + rest[4:]
        else:
            cleaned = rest

    root_resolved = Path(repo_root).resolve()
    cand = Path(cleaned)

    if not cand.is_absolute() and cwd:
        cwd_path = Path(cwd)
        if not cwd_path.is_absolute():
            cwd_path = root_resolved / cwd_path
        norm_from_cwd = normalize_posix_path(cwd_path / cand, root_resolved)
        return norm_from_cwd

    return normalize_posix_path(cleaned, root_resolved)


def _match_security_glob(rel_path: str, pattern: str) -> bool:
    if not rel_path or not pattern:
        return False
    if match_glob(rel_path, pattern, case_sensitive=False):
        return True
    if "/" not in pattern and "\\" not in pattern:
        return match_glob(rel_path, f"**/{pattern}", case_sensitive=False)
    return False


def _match_any_pattern(rel_path: str, patterns: Sequence[str]) -> str | None:
    for pat in patterns:
        if _match_security_glob(rel_path, pat):
            return pat
    return None


def _matches_secret_path(rel_path: str, policy: CompiledPolicy) -> str | None:
    if not rel_path:
        return None
    if _match_any_pattern(rel_path, policy.allow_example_globs) is not None:
        return None
    return _match_any_pattern(rel_path, policy.deny_read_write_globs)


def _split_shell_segments(command: str) -> list[str]:
    """Split a shell/PowerShell command on ;, &, &&, ||, |, and newlines outside quotes."""
    segments: list[str] = []
    buf: list[str] = []
    in_single = False
    in_double = False
    i = 0
    n = len(command)
    while i < n:
        ch = command[i]
        if in_single:
            buf.append(ch)
            if ch == "'":
                in_single = False
            i += 1
            continue
        if in_double:
            buf.append(ch)
            if ch == "\\" and i + 1 < n:
                buf.append(command[i + 1])
                i += 2
                continue
            if ch == '"':
                in_double = False
            i += 1
            continue

        if ch == "'":
            in_single = True
            buf.append(ch)
            i += 1
        elif ch == '"':
            in_double = True
            buf.append(ch)
            i += 1
        elif ch in (";", "\n"):
            seg = "".join(buf).strip()
            if seg:
                segments.append(seg)
            buf = []
            i += 1
        elif ch == "&":
            if i + 1 < n and command[i + 1] == "&":
                seg = "".join(buf).strip()
                if seg:
                    segments.append(seg)
                buf = []
                i += 2
            elif (i > 0 and command[i - 1] in (">", "<")) or (
                i + 1 < n and command[i + 1] == ">"
            ):
                # Preserve >&, <&, 2>&1, and &> redirections.
                buf.append(ch)
                i += 1
            else:
                seg = "".join(buf).strip()
                if seg:
                    segments.append(seg)
                buf = []
                i += 1
        elif ch == "|":
            seg = "".join(buf).strip()
            if seg:
                segments.append(seg)
            buf = []
            i += 2 if (i + 1 < n and command[i + 1] == "|") else 1
        else:
            buf.append(ch)
            i += 1

    tail = "".join(buf).strip()
    if tail:
        segments.append(tail)
    return segments


def _strip_grouping_wrappers(
    raw_token: str,
    *,
    strip_leading_call: bool = False,
) -> str:
    """Strip unquoted shell grouping/call wrappers and trailing closing punctuation."""
    s = raw_token.strip()
    if not s:
        return ""

    while s:
        if s.startswith(("$(", "@(")):
            s = s[2:].lstrip()
            continue
        if s[0] in ("(", "{"):
            s = s[1:].lstrip()
            continue
        if strip_leading_call and s[0] == "&":
            s = s[1:].lstrip()
            continue
        if strip_leading_call and s[0] == "." and (len(s) == 1 or s[1] in ("(", "{", "&")):
            s = s[1:].lstrip()
            continue
        break

    while s:
        if s.endswith(";"):
            s = s[:-1].rstrip()
            continue
        if s.endswith(")") and s.count(")") > s.count("("):
            s = s[:-1].rstrip()
            continue
        if s.endswith("}") and s.count("}") > s.count("{"):
            s = s[:-1].rstrip()
            continue
        break

    return s


def _tokenize_raw_segment(segment: str) -> list[str]:
    """Tokenize a shell/PowerShell segment preserving quotes and Windows backslashes."""
    try:
        raw_tokens = shlex.split(segment, posix=False)
    except ValueError:
        raw_tokens = segment.split()
    return [tok for tok in raw_tokens if tok.strip()]


def _clean_raw_segment_tokens(segment: str) -> list[str]:
    """Tokenize a segment and strip outer grouping/call wrappers while preserving quotes."""
    cleaned_tokens: list[str] = []
    at_head = True
    for raw_tok in _tokenize_raw_segment(segment):
        cleaned = _strip_grouping_wrappers(raw_tok, strip_leading_call=at_head)
        if not cleaned:
            continue
        cleaned_tokens.append(cleaned)
        unquoted = _strip_quotes(cleaned)
        if not ("=" in unquoted and not unquoted.startswith("-")):
            at_head = False
    return cleaned_tokens


def _tokenize_segment(segment: str) -> list[str]:
    """Tokenize a shell/PowerShell segment while preserving Windows backslashes."""
    return [_strip_quotes(tok) for tok in _clean_raw_segment_tokens(segment)]


def _unquote_shell_arg(raw_token: str) -> str:
    s = raw_token.strip()
    if len(s) >= 2 and s[0] == "'" and s[-1] == "'":
        return s[1:-1]
    if len(s) >= 2 and s[0] == '"' and s[-1] == '"':
        return s[1:-1].replace('\\"', '"').replace('`"', '"')
    return s


def _normalize_verb(token: str) -> str:
    verb = Path(token.replace("\\", "/")).name.lower()
    return verb[:-4] if verb.endswith(".exe") else verb


def _skip_env_assignments(tokens: Sequence[str]) -> int:
    idx = 0
    while idx < len(tokens) and "=" in tokens[idx] and not tokens[idx].startswith("-"):
        idx += 1
    return idx


def _decode_ps_encoded_command(raw_b64: str) -> str | None:
    cleaned = _strip_quotes(raw_b64).strip()
    if not cleaned:
        return None
    try:
        decoded = base64.b64decode(cleaned, validate=True).decode("utf-16le", errors="ignore").strip()
    except Exception:
        return None
    return decoded or None


def _unwrap_segment_nested_command(segment: str) -> str | None:
    """Extract inner command text from pwsh/powershell/cmd/sh/bash wrappers, if present."""
    raw_tokens = _clean_raw_segment_tokens(segment)
    if not raw_tokens:
        return None
    stripped = [_strip_quotes(tok) for tok in raw_tokens]
    head_idx = _skip_env_assignments(stripped)
    if head_idx >= len(stripped):
        return None

    verb = _normalize_verb(stripped[head_idx])
    raw_args = raw_tokens[head_idx + 1 :]
    args = stripped[head_idx + 1 :]

    if verb in _POWERSHELL_VERBS:
        i = 0
        while i < len(args):
            tok = args[i]
            low = tok.lower()
            split = _split_flag_value(tok)
            if split is not None:
                key, val = split
                if key in ("-c", "-command", "-cmd"):
                    return _unquote_shell_arg(val)
                if key in ("-e", "-ec", "-enc", "-encodedcommand"):
                    return _decode_ps_encoded_command(val)
                i += 1
                continue
            if low in ("-c", "-command", "-cmd") and i + 1 < len(args):
                if i + 2 == len(raw_args):
                    return _unquote_shell_arg(raw_args[i + 1])
                return " ".join(_unquote_shell_arg(t) for t in raw_args[i + 1 :])
            if low in ("-e", "-ec", "-enc", "-encodedcommand") and i + 1 < len(args):
                return _decode_ps_encoded_command(args[i + 1])
            if low in _POWERSHELL_VALUE_FLAGS and i + 1 < len(args):
                i += 2
                continue
            i += 1
        return None

    if verb == "cmd":
        i = 0
        while i < len(args):
            tok = args[i]
            low = tok.lower()
            if low in ("/c", "/k") and i + 1 < len(args):
                if i + 2 == len(raw_args):
                    return _unquote_shell_arg(raw_args[i + 1])
                return " ".join(raw_args[i + 1 :])
            if (low.startswith("/c") or low.startswith("/k")) and len(tok) > 2:
                return _unquote_shell_arg(tok[2:])
            i += 1
        return None

    if verb in _POSIX_SHELL_VERBS:
        i = 0
        while i < len(args):
            tok = args[i]
            if tok == "--":
                break
            if tok in ("-o", "+o", "--rcfile", "--init-file") and i + 1 < len(args):
                i += 2
                continue
            if tok == "-c" or (tok.startswith("-") and not tok.startswith("--") and "c" in tok[1:]):
                if i + 1 < len(raw_args):
                    return _unquote_shell_arg(raw_args[i + 1])
                return None
            if not tok.startswith("-"):
                break
            i += 1
        return None

    return None


def _expand_shell_commands(command: str, max_depth: int = 3) -> list[str]:
    """Return command plus recursively unwrapped inner commands up to max_depth."""
    expanded: list[str] = []
    seen: set[str] = set()
    queue: list[tuple[str, int]] = [(command, 0)]
    while queue:
        current, depth = queue.pop(0)
        if not current or current in seen:
            continue
        seen.add(current)
        expanded.append(current)
        if depth >= max_depth:
            continue
        for segment in _split_shell_segments(current):
            inner = _unwrap_segment_nested_command(segment)
            if inner and inner not in seen:
                queue.append((inner, depth + 1))
    return expanded


def _parse_git_invocation(
    tokens: Sequence[str],
) -> tuple[list[str], str, str, list[str]] | None:
    """Parse git global flags (-C, -c, --git-dir, etc.) and return (config_overrides, c_dir, subcmd, args)."""
    head_idx = _skip_env_assignments(tokens)
    if head_idx >= len(tokens):
        return None
    if _normalize_verb(tokens[head_idx]) != "git":
        return None

    config_overrides: list[str] = []
    c_dir = ""
    idx = head_idx + 1
    while idx < len(tokens) and tokens[idx].startswith("-"):
        tok = tokens[idx]
        if tok == "-C" and idx + 1 < len(tokens):
            c_dir = tokens[idx + 1]
            idx += 2
            continue
        if tok.startswith("-C") and len(tok) > 2:
            c_dir = tok[2:].lstrip("=")
            idx += 1
            continue
        if tok == "-c" and idx + 1 < len(tokens):
            config_overrides.append(tokens[idx + 1])
            idx += 2
            continue
        if tok.startswith("-c") and len(tok) > 2:
            config_overrides.append(tok[2:].lstrip("="))
            idx += 1
            continue
        if tok in ("--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env") and (
            idx + 1 < len(tokens)
        ):
            if tok == "--config-env":
                config_overrides.append(tokens[idx + 1])
            idx += 2
            continue
        if tok.startswith("--config-env="):
            config_overrides.append(tok.split("=", 1)[1])
        idx += 1

    subcmd = tokens[idx].lower() if idx < len(tokens) else ""
    sub_args = list(tokens[idx + 1 :]) if idx < len(tokens) else []
    return config_overrides, c_dir, subcmd, sub_args


def _redact_git_commit_message(segment: str) -> str:
    """Redact inert `git commit -m <msg>` literals so commit messages mentioning flags do not false-positive."""
    raw_tokens = _clean_raw_segment_tokens(segment)
    if not raw_tokens:
        return segment
    stripped = [_strip_quotes(tok) for tok in raw_tokens]
    parsed = _parse_git_invocation(stripped)
    if parsed is None or parsed[2] != "commit":
        return segment

    out: list[str] = []
    i = 0
    in_commit_args = False
    while i < len(raw_tokens):
        raw_tok = raw_tokens[i]
        tok = stripped[i]
        if not in_commit_args:
            out.append(raw_tok)
            if tok.lower() == "commit":
                in_commit_args = True
            i += 1
            continue
        if tok == "--":
            out.extend(raw_tokens[i:])
            break
        if tok in ("-m", "--message") and i + 1 < len(raw_tokens):
            msg_val = stripped[i + 1]
            out.append(raw_tok)
            if "$(" in msg_val or "`" in msg_val:
                out.append(raw_tokens[i + 1])
            else:
                out.append('""')
            i += 2
            continue
        if tok.startswith("--message="):
            msg_val = tok.split("=", 1)[1]
            if "$(" in msg_val or "`" in msg_val:
                out.append(raw_tok)
            else:
                out.append('--message=""')
            i += 1
            continue
        out.append(raw_tok)
        i += 1
    return " ".join(out)


def _check_git_bypass_tokens(command: str) -> PolicyDecision | None:
    """Detect git hook/force bypasses (-c core.hooksPath, -n on commit, -f/+refspec on push)."""
    for segment in _split_shell_segments(command):
        tokens = _tokenize_segment(segment)
        parsed = _parse_git_invocation(tokens)
        if parsed is None:
            continue
        config_overrides, _, subcmd, args = parsed

        for cfg_pair in config_overrides:
            key = cfg_pair.split("=", 1)[0].strip().lower()
            if key == "core.hookspath":
                return PolicyDecision(
                    decision="deny",
                    rule_id="AT.SHELL.DENY_BYPASS",
                    reason="Overriding git core.hooksPath via -c is forbidden.",
                )

        if subcmd == "commit":
            i = 0
            while i < len(args):
                tok = args[i]
                if tok == "--":
                    break
                if tok in ("-m", "-F", "-c", "-C", "-t", "--message", "--file", "--author", "--date"):
                    i += 2
                    continue
                if tok == "--no-verify":
                    return PolicyDecision(
                        decision="deny",
                        rule_id="AT.SHELL.DENY_BYPASS",
                        reason="Bypassing git commit hooks with --no-verify is forbidden.",
                    )
                if tok.startswith("-") and not tok.startswith("--") and "n" in tok[1:]:
                    return PolicyDecision(
                        decision="deny",
                        rule_id="AT.SHELL.DENY_BYPASS",
                        reason="Bypassing git commit hooks with -n (--no-verify) is forbidden.",
                    )
                i += 1
        elif subcmd == "push":
            i = 0
            after_double_dash = False
            while i < len(args):
                tok = args[i]
                if not after_double_dash:
                    if tok == "--":
                        after_double_dash = True
                        i += 1
                        continue
                    if tok in ("-o", "--push-option", "--repo", "--receive-pack", "--exec"):
                        i += 2
                        continue
                    if tok in (
                        "-f",
                        "--force",
                        "--force-with-lease",
                        "--force-if-includes",
                        "--no-verify",
                    ) or tok.startswith("--force-with-lease="):
                        return PolicyDecision(
                            decision="deny",
                            rule_id="AT.SHELL.DENY_BYPASS",
                            reason="Force-pushing or bypassing git push hooks is forbidden.",
                        )
                    if tok.startswith("-") and not tok.startswith("--") and "f" in tok[1:]:
                        return PolicyDecision(
                            decision="deny",
                            rule_id="AT.SHELL.DENY_BYPASS",
                            reason="Force-pushing with -f is forbidden.",
                        )
                    if tok.startswith("-"):
                        i += 1
                        continue
                if tok.startswith("+"):
                    return PolicyDecision(
                        decision="deny",
                        rule_id="AT.SHELL.DENY_BYPASS",
                        reason="Force-pushing via '+' refspec is forbidden.",
                    )
                i += 1
    return None


def _check_pytest_bypass_tokens(command: str) -> PolicyDecision | None:
    """Detect pytest snapshot-update flags (-u, bundled -qu/-uq, --snapshot-update) without blocking `python -u`."""
    for segment in _split_shell_segments(command):
        tokens = _tokenize_segment(segment)
        head_idx = _skip_env_assignments(tokens)
        if head_idx >= len(tokens):
            continue

        verb = _normalize_verb(tokens[head_idx])
        pytest_args: list[str] | None = None
        if verb in ("pytest", "py.test"):
            pytest_args = tokens[head_idx + 1 :]
        elif verb in ("python", "python3", "py"):
            idx = head_idx + 1
            while idx < len(tokens):
                if tokens[idx] == "-m" and idx + 1 < len(tokens):
                    if tokens[idx + 1].lower() in ("pytest", "py.test"):
                        pytest_args = tokens[idx + 2 :]
                    break
                if not tokens[idx].startswith("-"):
                    break
                idx += 1
        elif verb in ("uv", "poetry", "pipenv", "pdm"):
            idx = head_idx + 1
            while idx < len(tokens):
                if _normalize_verb(tokens[idx]) in ("pytest", "py.test"):
                    pytest_args = tokens[idx + 1 :]
                    break
                idx += 1

        if pytest_args is None:
            continue

        i = 0
        while i < len(pytest_args):
            tok = pytest_args[i]
            if tok == "--":
                break
            if tok in ("-k", "-m", "-c", "-o", "--rootdir", "--confcutdir", "--basetemp", "--junitxml"):
                i += 2
                continue
            if tok in ("--snapshot-update", "--update-snapshots"):
                return PolicyDecision(
                    decision="deny",
                    rule_id="AT.SHELL.DENY_BYPASS",
                    reason="Overwriting test snapshots automatically (--snapshot-update) is forbidden.",
                )
            if tok.startswith("-") and not tok.startswith("--") and "u" in tok[1:]:
                return PolicyDecision(
                    decision="deny",
                    rule_id="AT.SHELL.DENY_BYPASS",
                    reason="Updating pytest snapshots (-u) automatically is forbidden.",
                )
            i += 1
    return None


def _extract_all_shell_path_candidates(command: str) -> list[str]:
    candidates: list[str] = []
    for rx in (_REDIRECT_TARGET_RE, _INPUT_REDIRECT_TARGET_RE):
        for match in rx.finditer(command):
            found = match.group(1) or match.group(2) or match.group(3)
            if found:
                cleaned_found = _strip_grouping_wrappers(found)
                if cleaned_found:
                    candidates.append(cleaned_found)
    candidates.extend(_iter_quoted_literals(command))
    for segment in _split_shell_segments(command):
        for tok in _tokenize_segment(segment):
            cleaned = tok.strip()
            if cleaned in _IGNORE_TOKENS:
                continue
            split = _split_flag_value(cleaned)
            if split is not None:
                _, rhs = split
                if rhs:
                    candidates.append(rhs)
            elif not cleaned.startswith("-"):
                stripped_redir = cleaned.lstrip("<>")
                if stripped_redir and stripped_redir not in _IGNORE_TOKENS:
                    candidates.append(stripped_redir)
    return candidates


def _extract_git_write_targets(c_dir: str, subcmd: str, args: Sequence[str]) -> list[str]:
    raw_targets: list[str] = []
    if subcmd == "reset":
        if not any(arg in ("--hard", "--merge", "--keep") for arg in args):
            return []
    after_double_dash = False
    i = 0
    while i < len(args):
        arg = args[i]
        if not after_double_dash:
            if arg == "--":
                after_double_dash = True
                i += 1
                continue
            if subcmd == "checkout" and arg in ("-b", "-B", "--orphan", "-t", "--track"):
                i += 2
                continue
            if subcmd == "restore" and arg in ("-s", "--source"):
                i += 2
                continue
            if subcmd in ("apply", "am") and arg in ("--directory", "-p", "--include", "--exclude"):
                i += 2
                continue
            if arg.startswith("-"):
                i += 1
                continue
        raw_targets.append(arg)
        i += 1

    if c_dir and c_dir not in (".", "./"):
        prefixed: list[str] = []
        for target in raw_targets:
            if Path(target).is_absolute():
                prefixed.append(target)
            else:
                prefixed.append(str(Path(c_dir) / target))
        return prefixed
    return raw_targets


def _extract_segment_write_targets(segment: str) -> list[str]:
    targets: list[str] = []

    masked = _mask_quoted_angle_brackets(segment)
    for match in _REDIRECT_TARGET_RE.finditer(masked):
        group = next((g for g in (1, 2, 3) if match.group(g)), 0)
        found = segment[match.start(group) : match.end(group)] if group else ""
        if found:
            cleaned_found = _strip_grouping_wrappers(found)
            if cleaned_found and cleaned_found.lower() not in _IGNORE_TOKENS:
                targets.append(cleaned_found)

    tokens = _tokenize_segment(segment)
    if not tokens:
        return targets

    head_idx = _skip_env_assignments(tokens)
    if head_idx >= len(tokens):
        return targets

    verb = _normalize_verb(tokens[head_idx])
    args = tokens[head_idx + 1 :]

    if verb == "git":
        parsed = _parse_git_invocation(tokens)
        if parsed is not None:
            _, c_dir, subcmd, sub_args = parsed
            if subcmd in _GIT_WRITE_SUBCOMMANDS:
                targets.extend(_extract_git_write_targets(c_dir, subcmd, sub_args))
                return targets

    if verb in _DESTRUCTIVE_VERBS or verb in _TEE_VERBS:
        skip_next_non_path = False
        for arg in args:
            low = arg.lower()
            if skip_next_non_path:
                skip_next_non_path = False
                continue
            split = _split_flag_value(arg)
            if split is not None:
                key, val = split
                if key in _FLAG_VALUE_NAMES and val:
                    targets.append(val)
                continue
            if low in _FLAG_VALUE_NAMES:
                continue
            if low in _DESTRUCTIVE_SKIP_VALUE_FLAGS:
                skip_next_non_path = True
                continue
            if arg.startswith("-"):
                continue
            if arg.startswith("/") and len(arg) <= 3 and arg[1:].isalpha():
                continue
            targets.append(arg)
        return targets

    if verb in _COPY_VERBS:
        positionals: list[str] = []
        i = 0
        while i < len(args):
            arg = args[i]
            low = arg.lower()
            split = _split_flag_value(arg)
            if split is not None:
                key, val = split
                if key in ("-destination", "-t", "--target-directory") and val:
                    targets.append(val)
                i += 1
                continue
            if low in ("-destination", "-t", "--target-directory") and i + 1 < len(args):
                targets.append(args[i + 1])
                i += 2
                continue
            if arg.startswith("-"):
                i += 1
                continue
            positionals.append(arg)
            i += 1
        if len(positionals) >= 2:
            targets.append(positionals[-1])
        return targets

    if verb in _INPLACE_EDIT_VERBS:
        has_inplace = any(
            arg == "-i"
            or arg.startswith("-i")
            or arg == "--in-place"
            or arg.startswith("--in-place=")
            or (arg.startswith("-") and not arg.startswith("--") and "i" in arg[1:])
            for arg in args
        )
        if has_inplace:
            positionals = [arg for arg in args if not arg.startswith("-")]
            if len(positionals) >= 2:
                targets.extend(positionals[1:])
            else:
                targets.extend(positionals)
        return targets

    if _INLINE_SCRIPT_EXEC_RE.search(segment) and _INLINE_WRITE_INDICATOR_RE.search(segment):
        targets.extend(_iter_quoted_literals(segment))
        return targets

    return targets


def _mask_quoted_angle_brackets(text: str) -> str:
    """Replace `<` and `>` inside quotes so `'s/a>/b/'` is not read as a redirection (same length, same offsets).

    Text that ends inside an open quote is returned unchanged: it cannot be trusted, so nothing is hidden.
    """
    out: list[str] = []
    in_single = in_double = False
    i, n = 0, len(text)
    while i < n:
        ch = text[i]
        if in_single:
            in_single = ch != "'"
        elif in_double:
            if ch == "\\" and i + 1 < n:
                out.append(ch)
                i += 1
                ch = text[i]
            elif ch == '"':
                in_double = False
        elif ch == "'":
            in_single = True
        elif ch == '"':
            in_double = True
        elif ch == "\\" and i + 1 < n:
            out.append(ch)
            i += 1
            ch = text[i]
            out.append(ch)
            i += 1
            continue
        out.append("_" if (in_single or in_double) and ch in "<>" else ch)
        i += 1
    return text if in_single or in_double else "".join(out)


_PYTHON_VERB_RE = re.compile(r"^(?:python[0-9.]*|py)$")
_OTHER_INTERPRETER_VERBS: frozenset[str] = frozenset({"node", "deno", "bun", "perl", "ruby"})
_PIPED_TO_SHELL_RE = re.compile(r"\|\s*(?:sh|bash|zsh|dash|ksh|ash|pwsh|powershell|xargs)\b", re.IGNORECASE)


def _heredoc_kind(owner_prefix: str, rest_of_line: str) -> str:
    """Classify what reads a heredoc body: `python`, `interpreter`, `shell`, `pipe` (feeds a later command) or `data`."""
    if _PIPED_SCRIPT_RE.search(rest_of_line) or _PIPED_TO_SHELL_RE.search(rest_of_line):
        return "pipe"
    segments = _split_shell_segments(owner_prefix)
    kind = "data"
    for raw in _tokenize_segment(segments[-1]) if segments else ():
        token = raw.rsplit("=", 1)[-1] if "=" in raw and not raw.startswith("-") else raw
        verb = _normalize_verb(token.lstrip("$(`"))
        if _PYTHON_VERB_RE.match(verb):
            return "python"
        if verb in _OTHER_INTERPRETER_VERBS:
            return "interpreter"
        if verb in _POSIX_SHELL_VERBS:
            kind = "shell"
    return kind


def _split_heredocs(command: str) -> tuple[str, list[tuple[str, str]]]:
    """Separate heredoc bodies that are not shell commands from the shell text.

    Returns (shell text without those bodies, [(kind, body)] for `python` and `interpreter` scripts).
    The body of `cat > f <<EOF` is data, so it contributes no write targets of its own; the body of
    `python - <<EOF` is a script; bodies run by a shell (`bash <<EOF`, `... | sh`) stay in the shell text.
    A `<<` inside quotes is not a heredoc, so it cannot hide the lines after it.
    """
    n = len(command)
    pending: list[tuple[str, bool, str]] = []
    removed: list[tuple[int, int]] = []
    scripts: list[tuple[str, str]] = []
    in_single = in_double = False
    line_start = i = 0
    while i < n:
        ch = command[i]
        if ch == "\n":
            i += 1
            if pending and not in_single and not in_double:
                for tag, strip_tabs, kind in pending:
                    start = i
                    while i < n:
                        end = command.find("\n", i)
                        end = n if end == -1 else end
                        line = command[i:end].rstrip("\r")
                        i = min(end + 1, n)
                        if (line.lstrip("\t") if strip_tabs else line) == tag:
                            break
                    if kind in ("python", "interpreter", "data"):
                        removed.append((start, i))
                        if kind != "data":
                            body = command[start:i]
                            if strip_tabs:  # `<<-` drops leading tabs, so the script sees none
                                body = "\n".join(line.lstrip("\t") for line in body.split("\n"))
                            scripts.append((kind, body))
                pending = []
            line_start = i
            continue
        if in_single:
            in_single = ch != "'"
        elif in_double:
            if ch == "\\":
                i += 1
            elif ch == '"':
                in_double = False
        elif ch == "\\":
            i += 1
        elif ch == "'":
            in_single = True
        elif ch == '"':
            in_double = True
        elif ch == "<" and command.startswith("<<", i):
            if command.startswith("<<<", i):
                i += 3
                continue
            match = _HEREDOC_OPERATOR_RE.match(command, i)
            if match:
                eol = command.find("\n", match.end())
                rest = command[match.end() : n if eol == -1 else eol]
                tag = match.group(2) or match.group(3) or match.group(4)
                pending.append((tag, bool(match.group(1)), _heredoc_kind(command[line_start:i], rest)))
                i = match.end()
                continue
            i += 1
        i += 1
    shell_text = command
    for start, end in reversed(removed):
        shell_text = shell_text[:start] + shell_text[end:]
    return shell_text, scripts


_PY_PATH_CTORS: frozenset[str] = frozenset(
    {"Path", "PurePath", "PosixPath", "WindowsPath", "PurePosixPath", "PureWindowsPath"}
)
_PY_PATH_METHODS_WRITING_RECEIVER: frozenset[str] = frozenset(
    {"write_text", "write_bytes", "mkdir", "touch", "unlink", "rmdir", "chmod", "lchmod"}
)
_PY_PATH_METHODS_MOVING: frozenset[str] = frozenset({"rename", "replace", "symlink_to", "hardlink_to", "link_to"})
_PY_OPEN_MODULES: frozenset[str] = frozenset({"io", "codecs", "gzip", "bz2", "lzma", "tarfile", "builtins"})
_PY_ARCHIVE_CTORS: frozenset[str] = frozenset({"ZipFile", "TarFile"})
_PY_TO_FILE_METHODS: frozenset[str] = frozenset(
    {
        "to_csv", "to_json", "to_excel", "to_parquet", "to_pickle", "to_feather", "to_html",
        "to_markdown", "to_latex", "to_xml", "to_stata", "to_hdf", "to_orc", "savefig", "save",
    }
)
_PY_QUALIFIED_WRITES: dict[tuple[str, str], tuple[int, ...]] = {
    **{("os", f): (0,) for f in ("remove", "unlink", "rmdir", "removedirs", "mkdir", "makedirs", "truncate", "chmod", "chown", "utime")},
    **{("os", f): (0, 1) for f in ("rename", "replace", "renames", "link", "symlink")},
    **{("shutil", f): (1,) for f in ("copy", "copy2", "copyfile", "copytree", "copymode", "copystat")},
    ("shutil", "move"): (0, 1),
    ("shutil", "rmtree"): (0,),
    **{(m, f): (0,) for m in ("np", "numpy") for f in ("save", "savetxt", "savez", "savez_compressed")},
}
_PY_PATH_KWARGS: frozenset[str] = frozenset(
    {"src", "dst", "path", "file", "fname", "filename", "target", "name", "link_name", "path_or_buf", "excel_writer", "buf"}
)
_PY_JOINERS: frozenset[str] = _PY_PATH_CTORS | {"joinpath"}
_PY_PASS_THROUGH: frozenset[str] = frozenset(
    {"str", "abspath", "realpath", "normpath", "expanduser", "expandvars", "fspath", "resolve", "absolute",
     "as_posix", "with_suffix", "with_name", "with_stem", "relpath", "fsdecode"}
)
_PY_CANDIDATE_CAP = 64


def _python_write_targets(body: str) -> list[str] | None:
    """Path strings a Python script passes to calls that write, or None when the script cannot be parsed.

    Only the path argument of a write call counts: `open(p)` and `Path(p).read_text()` read, so a path
    that is only read (or a string that is only text) is not a target. Names are followed through plain
    assignments, `for` targets and calls of functions defined in the script; a path built from an
    unknown value is known only up to that value.
    """
    try:
        tree = ast.parse(body)
    except (SyntaxError, ValueError, RecursionError, MemoryError):
        return None

    assigned: dict[str, list[ast.AST]] = {}
    functions: dict[str, list[Any]] = {}
    calls: list[ast.Call] = []

    def bind(target: ast.AST, value: ast.AST) -> None:
        if isinstance(target, ast.Name):
            assigned.setdefault(target.id, []).append(value)
        elif isinstance(target, (ast.Tuple, ast.List)):
            for element in target.elts:
                bind(element, value)
        elif isinstance(target, ast.Starred):
            bind(target.value, value)

    for node in ast.walk(tree):
        if isinstance(node, ast.Assign):
            for target in node.targets:
                bind(target, node.value)
        elif isinstance(node, (ast.AugAssign, ast.AnnAssign)) and node.value is not None:
            bind(node.target, node.value)
        elif isinstance(node, ast.NamedExpr):
            bind(node.target, node.value)
        elif isinstance(node, (ast.For, ast.AsyncFor, ast.comprehension)):
            bind(node.target, node.iter)
        elif isinstance(node, (ast.With, ast.AsyncWith)):
            for item in node.items:
                if item.optional_vars is not None:
                    bind(item.optional_vars, item.context_expr)
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            functions.setdefault(node.name, []).append(node)
        elif isinstance(node, ast.Call):
            calls.append(node)
    for fn_nodes in functions.values():
        for fn in fn_nodes:
            positional = [a.arg for a in (*fn.args.posonlyargs, *fn.args.args)]
            for name, default in zip(reversed(positional), reversed(fn.args.defaults)):
                assigned.setdefault(name, []).append(default)
            for kwonly, default in zip(fn.args.kwonlyargs, fn.args.kw_defaults):
                if default is not None:
                    assigned.setdefault(kwonly.arg, []).append(default)
    for call in calls:
        if isinstance(call.func, ast.Name) and call.func.id in functions:
            for fn in functions[call.func.id]:
                positional = [a.arg for a in (*fn.args.posonlyargs, *fn.args.args)]
                for name, arg in zip(positional, call.args):
                    assigned.setdefault(name, []).append(arg)
            for keyword in call.keywords:
                if keyword.arg:
                    assigned.setdefault(keyword.arg, []).append(keyword.value)

    Candidate = tuple[str, bool]  # (leading text known so far, whether the whole value is known)
    unknown: Candidate = ("", False)
    memo: dict[str, list[Candidate]] = {}
    pathlike_memo: dict[str, bool] = {}

    def dedupe(items: list[Candidate]) -> list[Candidate]:
        return list(dict.fromkeys(items))[:_PY_CANDIDATE_CAP]

    def concat(left: list[Candidate], right: list[Candidate], sep: str) -> list[Candidate]:
        out: list[Candidate] = []
        for text_l, done_l in left:
            if not done_l:
                out.append((text_l, False))
                continue
            out.extend((text_l + sep + text_r if text_l and text_r else text_l + text_r, done_r) for text_r, done_r in right)
        return dedupe(out)

    def join_all(parts: list[ast.AST]) -> list[Candidate]:
        acc: list[Candidate] = [("", True)]
        for part in parts:
            acc = concat(acc, value(part), "/")
        return acc

    def value(node: ast.AST) -> list[Candidate]:
        if isinstance(node, ast.Constant):
            return [(node.value, True)] if isinstance(node.value, str) else [unknown]
        if isinstance(node, ast.Name):
            if node.id not in memo:
                memo[node.id] = [unknown]  # also stops cycles
                found: list[Candidate] = []
                for assigned_value in assigned.get(node.id, ()):
                    found.extend(value(assigned_value))
                memo[node.id] = dedupe(found) or [unknown]
            return memo[node.id]
        if isinstance(node, ast.JoinedStr):
            acc: list[Candidate] = [("", True)]
            for part in node.values:
                acc = concat(acc, value(part), "")
            return acc
        if isinstance(node, ast.FormattedValue):
            return value(node.value)
        if isinstance(node, ast.BinOp):
            if isinstance(node.op, ast.Add):
                return concat(value(node.left), value(node.right), "")
            if isinstance(node.op, ast.Div):
                return concat(value(node.left), value(node.right), "/")
            if isinstance(node.op, ast.Mod):
                return dedupe([(t[: t.index("%")], False) if "%" in t else (t, d) for t, d in value(node.left)])
            return dedupe([*value(node.left), *value(node.right)])
        if isinstance(node, ast.Call):
            func = node.func
            name = func.id if isinstance(func, ast.Name) else func.attr if isinstance(func, ast.Attribute) else ""
            receiver = func.value if isinstance(func, ast.Attribute) else None
            if name == "join" and receiver is not None and not isinstance(receiver, (ast.Constant, ast.JoinedStr)):
                if isinstance(receiver, ast.Attribute) or (isinstance(receiver, ast.Name) and receiver.id in ("path", "posixpath", "ntpath")):
                    absolute = [c for arg in node.args for c in value(arg) if c[0].startswith(("/", "\\")) or c[0][1:2] == ":"]
                    return dedupe([*join_all(list(node.args)), *absolute])
            if name in _PY_PATH_CTORS:
                return join_all(list(node.args))
            if name == "joinpath" and receiver is not None:
                return join_all([receiver, *node.args])
            if name == "home" and isinstance(receiver, ast.Name) and receiver.id in _PY_PATH_CTORS:
                return [("~", True)]
            if name in ("cwd", "getcwd"):
                return [(".", True)]
            found = list(value(receiver)) if receiver is not None else []
            if name in _PY_PASS_THROUGH or (name == "join" and receiver is not None):
                for arg in node.args:
                    found.extend(value(arg))
            return dedupe(found) or [unknown]
        if isinstance(node, (ast.Attribute, ast.Subscript, ast.Starred)):
            return value(node.value)
        if isinstance(node, ast.IfExp):
            return dedupe([*value(node.body), *value(node.orelse)])
        if isinstance(node, ast.BoolOp):
            return dedupe([c for v in node.values for c in value(v)])
        if isinstance(node, (ast.List, ast.Tuple, ast.Set)):
            return dedupe([c for element in node.elts for c in value(element)]) or [unknown]
        if isinstance(node, ast.Dict):
            return dedupe([c for element in (*node.keys, *node.values) if element is not None for c in value(element)]) or [unknown]
        return [unknown]

    def pathlike(node: ast.AST) -> bool:
        if isinstance(node, ast.Call):
            func = node.func
            if (func.id if isinstance(func, ast.Name) else func.attr if isinstance(func, ast.Attribute) else "") in _PY_PATH_CTORS:
                return True
            return isinstance(func, ast.Attribute) and pathlike(func.value)
        if isinstance(node, ast.Name):
            if node.id in _PY_PATH_CTORS:
                return True
            if node.id not in pathlike_memo:
                pathlike_memo[node.id] = False
                pathlike_memo[node.id] = any(pathlike(v) for v in assigned.get(node.id, ()))
            return pathlike_memo[node.id]
        if isinstance(node, (ast.Attribute, ast.Subscript)):
            return pathlike(node.value)
        if isinstance(node, ast.BinOp):
            return pathlike(node.left) or pathlike(node.right)
        return False

    def writes_mode(call: ast.Call, index: int) -> bool:
        mode = call.args[index] if len(call.args) > index else next((k.value for k in call.keywords if k.arg == "mode"), None)
        if mode is None:
            return False
        if isinstance(mode, ast.Constant) and isinstance(mode.value, str):
            return any(c in mode.value for c in "wax+")
        return True  # a mode the script computes: assume it writes

    def path_args(call: ast.Call, indexes: Sequence[int]) -> list[ast.AST]:
        return [call.args[i] for i in indexes if i < len(call.args)] + [k.value for k in call.keywords if k.arg in _PY_PATH_KWARGS]

    written: list[ast.AST] = []
    for call in calls:
        func = call.func
        if isinstance(func, ast.Name):
            if func.id == "open" and writes_mode(call, 1):
                written.extend(path_args(call, (0,)))
            elif func.id in _PY_ARCHIVE_CTORS and writes_mode(call, 1):
                written.extend(path_args(call, (0,)))
        elif isinstance(func, ast.Attribute):
            attr, base = func.attr, func.value
            base_name = base.id if isinstance(base, ast.Name) else ""
            if (base_name, attr) in _PY_QUALIFIED_WRITES:
                written.extend(path_args(call, _PY_QUALIFIED_WRITES[(base_name, attr)]))
            elif attr == "open" and base_name == "os":
                flags = ast.dump(call.args[1]) if len(call.args) > 1 else ""
                if any(flag in flags for flag in ("O_WRONLY", "O_RDWR", "O_CREAT", "O_TRUNC", "O_APPEND")):
                    written.extend(path_args(call, (0,)))
            elif attr == "open" and base_name in _PY_OPEN_MODULES:
                if writes_mode(call, 1):
                    written.extend(path_args(call, (0,)))
            elif attr == "open":
                if writes_mode(call, 0):
                    written.append(base)
            elif attr in _PY_ARCHIVE_CTORS:
                if writes_mode(call, 1):
                    written.extend(path_args(call, (0,)))
            elif attr in _PY_PATH_METHODS_WRITING_RECEIVER:
                written.append(base)
            elif attr in _PY_PATH_METHODS_MOVING and pathlike(base):
                written.append(base)
                written.extend(path_args(call, (0,)))
            elif attr in _PY_TO_FILE_METHODS:
                written.extend(path_args(call, (0,)))

    targets: list[str] = []
    for expression in written:
        for text, _ in value(expression):
            text = text.strip()
            if text and not _ESCAPE_ONLY_LITERAL_RE.match(text) and text not in targets:
                targets.append(text)
    return targets


def _extract_shell_write_targets(command: str) -> list[str]:
    targets: list[str] = []
    shell_text, scripts = _split_heredocs(command)
    if _PIPED_SCRIPT_RE.search(shell_text) and _INLINE_WRITE_INDICATOR_RE.search(shell_text):
        targets.extend(_iter_quoted_literals(shell_text))
    for kind, body in scripts:
        parsed = _python_write_targets(body) if kind == "python" else None
        if parsed is not None:
            targets.extend(parsed)
        elif _INLINE_WRITE_INDICATOR_RE.search(body):
            targets.extend(_iter_quoted_literals(body))
    for segment in _split_shell_segments(shell_text):
        targets.extend(_extract_segment_write_targets(segment))
    return targets


def _evaluate_git_pre_push(event: HookEvent, policy: CompiledPolicy) -> PolicyDecision:
    protected_exact = {policy.default_base_branch, "main", "master"}
    for line in event.refs:
        parts = line.split()
        if len(parts) < 3:
            continue
        remote_ref = parts[2]
        if not remote_ref.startswith("refs/heads/"):
            continue
        branch = remote_ref[len("refs/heads/") :]
        if branch in protected_exact or branch.startswith("release"):
            return PolicyDecision(
                decision="deny",
                rule_id="AT.GIT.PROTECTED_BRANCH_PUSH",
                reason=(
                    f"Direct git push to protected branch '{branch}' is blocked. "
                    "Push a feature branch and open a pull request instead."
                ),
            )
    return PolicyDecision(decision="allow", rule_id=None, reason="Allowed by harness policy.")


def evaluate_policy(
    event: HookEvent,
    policy: CompiledPolicy,
    repo_root: Path,
) -> PolicyDecision:
    """Pure PreToolUse / Git policy evaluator returning PolicyDecision(allow|deny|ask)."""
    if event.agent == "git" and event.phase == "pre-push":
        return _evaluate_git_pre_push(event, policy)

    root = Path(repo_root).resolve()
    effective_immutable = _merge_immutable_floor(
        policy.immutable_paths,
        policy_rel_path=policy.policy_rel_path,
    )

    # 1. Secrets hygiene: deny BOTH reads and writes to secret/restricted paths.
    for raw_path in event.paths:
        norm = _normalize_target_path(raw_path, root, event.cwd)
        matched_secret = _matches_secret_path(norm, policy)
        if matched_secret is not None:
            return PolicyDecision(
                decision="deny",
                rule_id="AT.SECRETS.DENY_PATH",
                reason=(
                    f"Access to restricted secret path '{norm}' is blocked "
                    f"(matched '{matched_secret}'). Use environment variables or an approved example file."
                ),
            )

    # 2. Immutable & protected baseline paths: deny writes, allow read-only reads.
    if event.kind in ("write", "unknown"):
        for raw_path in event.paths:
            norm = _normalize_target_path(raw_path, root, event.cwd)
            matched_imm = _match_any_pattern(norm, effective_immutable)
            if matched_imm is not None:
                return PolicyDecision(
                    decision="deny",
                    rule_id="AT.IMMUTABLE.DENY_WRITE",
                    reason=(
                        f"Modifying immutable path '{norm}' is blocked (matched '{matched_imm}'). "
                        "Fix source code instead of modifying harness, hooks, or protected config."
                    ),
                )
            matched_base = _match_any_pattern(norm, policy.protected_baseline_paths)
            if matched_base is not None:
                return PolicyDecision(
                    decision="deny",
                    rule_id="AT.BASELINE.DENY_WRITE",
                    reason=(
                        f"Modifying protected baseline path '{norm}' is blocked (matched '{matched_base}'). "
                        "Do not alter baseline or golden artifacts."
                    ),
                )

    # 3. Shell / PowerShell commands: recursively unwrap nested shells and enforce all guards.
    if event.kind == "exec" and event.command:
        expanded_commands = _expand_shell_commands(event.command, max_depth=3)
        pending_ask: PolicyDecision | None = None

        for cmd in expanded_commands:
            for candidate in _extract_all_shell_path_candidates(cmd):
                norm = _normalize_target_path(candidate, root, event.cwd)
                matched_secret = _matches_secret_path(norm, policy)
                if matched_secret is not None:
                    return PolicyDecision(
                        decision="deny",
                        rule_id="AT.SECRETS.DENY_PATH",
                        reason=(
                            f"Shell command references restricted secret path '{norm}' "
                            f"(matched '{matched_secret}'). Do not read or modify secrets from the shell."
                        ),
                    )

            redacted_segments = [_redact_git_commit_message(seg) for seg in _split_shell_segments(cmd)]
            for pat in policy.deny_bash_patterns:
                try:
                    targets_to_match = redacted_segments
                    if r"\|" in pat:
                        targets_to_match = [*redacted_segments, cmd]
                    if any(re.search(pat, target_str, re.IGNORECASE) for target_str in targets_to_match):
                        return PolicyDecision(
                            decision="deny",
                            rule_id="AT.SHELL.DENY_BYPASS",
                            reason=(
                                f"Shell command blocked by anti_tamper.deny_bash_patterns ('{pat}'). "
                                "Do not bypass guardrails or git safety checks."
                            ),
                        )
                except re.error:
                    continue

            token_bypass = _check_git_bypass_tokens(cmd)
            if token_bypass is not None:
                return token_bypass

            pytest_bypass = _check_pytest_bypass_tokens(cmd)
            if pytest_bypass is not None:
                return pytest_bypass

            for pat, desc in _BUILTIN_DENY_BASH_PATTERNS:
                if any(re.search(pat, seg, re.IGNORECASE) for seg in redacted_segments):
                    return PolicyDecision(
                        decision="deny",
                        rule_id="AT.SHELL.DENY_BYPASS",
                        reason=desc,
                    )

            for target in _extract_shell_write_targets(cmd):
                norm = _normalize_target_path(target, root, event.cwd)
                matched_imm = _match_any_pattern(norm, effective_immutable)
                if matched_imm is not None:
                    return PolicyDecision(
                        decision="deny",
                        rule_id="AT.SHELL.IMMUTABLE_WRITE",
                        reason=(
                            f"Shell write/delete targeting immutable path '{norm}' is blocked "
                            f"(matched '{matched_imm}'). Fix source code instead of tampering with protected files."
                        ),
                    )
                matched_base = _match_any_pattern(norm, policy.protected_baseline_paths)
                if matched_base is not None:
                    return PolicyDecision(
                        decision="deny",
                        rule_id="AT.SHELL.BASELINE_WRITE",
                        reason=(
                            f"Shell write/delete targeting protected baseline path '{norm}' is blocked "
                            f"(matched '{matched_base}')."
                        ),
                    )

            if pending_ask is None:
                for pat in policy.confirm_bash_patterns:
                    try:
                        if any(re.search(pat, seg, re.IGNORECASE) for seg in redacted_segments):
                            pending_ask = PolicyDecision(
                                decision="ask",
                                rule_id="AT.SHELL.CONFIRM_REQUIRED",
                                reason=(
                                    f"One-way-door command matched confirm_bash_patterns ('{pat}'). "
                                    "Explicit human confirmation is required before running."
                                ),
                            )
                            break
                    except re.error:
                        continue

        if pending_ask is not None:
            return pending_ask

    return PolicyDecision(decision="allow", rule_id=None, reason="Allowed by harness policy.")


def emit_native_response(
    agent: AgentName,
    phase: HookPhase,
    decision: PolicyDecision,
) -> tuple[int, str, str]:
    """Serialize PolicyDecision into the native (exit_code, stdout, stderr) contract."""
    if agent == "git":
        if decision.decision == "deny":
            tag = f"[{decision.rule_id}] " if decision.rule_id else ""
            return 1, "", f"{tag}{decision.reason}\n"
        return 0, "", ""

    if agent == "claude":
        event_name = "PostToolUse" if phase == "post-tool-use" else (
            "Stop" if phase == "stop" else "PreToolUse"
        )
        payload: dict[str, Any] = {
            "decision": decision.decision,
            "rule_id": decision.rule_id,
            "reason": decision.reason,
            "hookSpecificOutput": {
                "hookEventName": event_name,
                "permissionDecision": decision.decision,
                "permissionDecisionReason": decision.reason,
            },
        }
        return 0, json.dumps(payload, ensure_ascii=False) + "\n", ""

    if agent == "cursor":
        payload = {
            "decision": decision.decision,
            "permission": decision.decision,
            "rule_id": decision.rule_id,
            "reason": decision.reason,
        }
        code = 2 if decision.decision == "deny" else 0
        err = f"{decision.reason}\n" if decision.decision == "deny" else ""
        return code, json.dumps(payload, ensure_ascii=False) + "\n", err

    if agent == "codex":
        payload = {
            "decision": decision.decision,
            "rule_id": decision.rule_id,
            "reason": decision.reason,
        }
        code = 2 if decision.decision == "deny" else 0
        err = f"{decision.reason}\n" if decision.decision == "deny" else ""
        return code, json.dumps(payload, ensure_ascii=False) + "\n", err

    # Default: antigravity strict JSON stdout with exit 0.
    payload = {
        "decision": decision.decision,
        "rule_id": decision.rule_id,
        "reason": decision.reason,
    }
    return 0, json.dumps(payload, ensure_ascii=False) + "\n", ""


def _read_git_staged_paths(repo_root: Path) -> tuple[str, ...]:
    """Read git staged paths only for git pre-commit hooks (never called during PreToolUse)."""
    import subprocess

    try:
        proc = subprocess.run(
            ["git", "-c", "core.quotepath=false", "diff", "--cached", "--name-only", "-z"],
            cwd=str(Path(repo_root).resolve()),
            capture_output=True,
            timeout=10,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return ()
    if proc.returncode != 0 or not proc.stdout:
        return ()
    decoded = proc.stdout.decode("utf-8", errors="replace")
    return tuple(item for item in decoded.split("\x00") if item)


def _retry_state_path(repo_root: Path, session_id: str, phase: str) -> Path:
    key = hashlib.sha256(
        f"{Path(repo_root).resolve()}::{session_id}::{phase}".encode("utf-8")
    ).hexdigest()[:16]
    state_dir = Path(tempfile.gettempdir()) / "harness-hook-state"
    state_dir.mkdir(parents=True, exist_ok=True)
    return state_dir / f"{key}.json"


def _read_retry_count(state_path: Path) -> int:
    if not state_path.is_file():
        return 0
    try:
        data = json.loads(state_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return 0
    count = data.get("retries", 0) if isinstance(data, Mapping) else 0
    return count if isinstance(count, int) and count >= 0 else 0


def _write_retry_count(state_path: Path, count: int) -> None:
    try:
        state_path.write_text(json.dumps({"retries": count}) + "\n", encoding="utf-8")
    except OSError:
        pass


def run_post_or_stop_hook(
    event: HookEvent,
    repo_root: Path,
    *,
    config_path: Path | None = None,
    max_retries: int = DEFAULT_STOP_MAX_RETRIES,
) -> tuple[int, str, str]:
    """Run fast changed-only checks on PostToolUse or Stop, staying silent when passing."""
    root = Path(repo_root).resolve()

    if event.phase == "post-tool-use":
        target_paths = tuple(
            norm
            for norm in (_normalize_target_path(p, root, event.cwd) for p in event.paths)
            if norm and (root / norm).is_file()
        )
        if not target_paths:
            return 0, "", ""
    else:
        target_paths = ()

    from harness.core.config import load_config
    from harness.core.runner import run_checks
    from harness.core.schema import render_text

    config = load_config(root, config_path=config_path, force_stdlib_yaml=True)
    result = run_checks(
        root,
        config,
        mode="fast",
        scope="all",
        tier="auto",
        changed_only=True,
        strict=False,
        changed_files=target_paths if event.phase == "post-tool-use" else None,
    )

    state_file = _retry_state_path(root, event.session_id, event.phase)
    if result.passed:
        _write_retry_count(state_file, 0)
        return 0, "", ""

    retries = _read_retry_count(state_file)
    rendered = render_text(result, max_per_rule=3)

    if retries >= max_retries:
        msg = (
            f"Harness {event.phase} check still failing after {retries}/{max_retries} retries. "
            "Stopping automatic retry loop; escalate to human review.\n"
            f"{rendered}\n"
        )
        return 0, "", msg

    _write_retry_count(state_file, retries + 1)
    remediation = (
        f"Harness {event.phase} check failed (attempt {retries + 1}/{max_retries}). "
        f"Fix the findings below:\n{rendered}\n"
    )
    if event.phase == "stop":
        return 2, "", remediation
    return 0, "", remediation


def evaluate_hook_request(
    *,
    agent: AgentName,
    phase: HookPhase,
    stdin_text: str,
    repo_root: Path,
    policy_path: Path | None = None,
    config_path: Path | None = None,
    cwd: str = "",
    remote: str = "",
    explicit_files: Sequence[str] = (),
    max_retries: int = DEFAULT_STOP_MAX_RETRIES,
) -> tuple[int, str, str, float]:
    """End-to-end hook handler returning (exit_code, stdout, stderr, eval_ms)."""
    started = time.perf_counter()
    event, boundary_decision = parse_native_event(
        agent,
        phase,
        stdin_text,
        cwd=cwd,
        remote=remote,
        explicit_files=explicit_files,
    )

    if boundary_decision is not None:
        code, out, err = emit_native_response(agent, phase, boundary_decision)
        return code, out, err, (time.perf_counter() - started) * 1000.0

    assert event is not None
    if phase in ("post-tool-use", "stop"):
        code, out, err = run_post_or_stop_hook(
            event,
            repo_root,
            config_path=config_path,
            max_retries=max_retries,
        )
        return code, out, err, (time.perf_counter() - started) * 1000.0

    if agent == "git" and phase == "pre-commit":
        policy = load_runtime_policy(repo_root, policy_path=policy_path, config_path=config_path)
        staged_paths = event.paths
        if not staged_paths:
            staged_paths = _read_git_staged_paths(repo_root)
        root = Path(repo_root).resolve()
        for raw_path in staged_paths:
            norm = _normalize_target_path(raw_path, root, event.cwd)
            matched_secret = _matches_secret_path(norm, policy)
            if matched_secret is not None:
                decision = PolicyDecision(
                    decision="deny",
                    rule_id="AT.SECRETS.DENY_PATH",
                    reason=(
                        f"Refusing to commit restricted secret path '{norm}' "
                        f"(matched '{matched_secret}'). Unstage it with `git reset HEAD -- {norm}`."
                    ),
                )
                code, out, err = emit_native_response(agent, phase, decision)
                return code, out, err, (time.perf_counter() - started) * 1000.0
        return 0, "", "", (time.perf_counter() - started) * 1000.0

    policy = load_runtime_policy(repo_root, policy_path=policy_path, config_path=config_path)
    decision = evaluate_policy(event, policy, repo_root)
    code, out, err = emit_native_response(agent, phase, decision)
    if policy.cache_warning and not err:
        err = f"harness hook warning: {policy.cache_warning}\n"
    return code, out, err, (time.perf_counter() - started) * 1000.0


class HookSubcommand:
    """CLI SubcommandPlugin for `python harness/cli.py hook`."""

    name: str = "hook"
    help: str = "Evaluate PreToolUse, PostToolUse, Stop, or Git hooks from stdin."

    def configure_parser(self, parser: argparse.ArgumentParser) -> None:
        parser.add_argument(
            "--agent",
            choices=("antigravity", "claude", "cursor", "codex", "git"),
            required=True,
            help="Agent or hook surface invoking this command.",
        )
        parser.add_argument(
            "--event",
            required=True,
            help="Lifecycle event (pre-tool-use, post-tool-use, stop, pre-commit, pre-push).",
        )
        parser.add_argument(
            "--policy",
            default=None,
            help="Optional explicit path to compiled policy.json.",
        )
        parser.add_argument(
            "--config",
            default=None,
            help="Optional explicit path to harness.yaml fallback.",
        )
        parser.add_argument(
            "--repo-root",
            default=None,
            dest="hook_repo_root",
            help="Repository root directory override.",
        )
        parser.add_argument(
            "--cwd",
            default="",
            help="Optional working directory override for relative path resolution.",
        )
        parser.add_argument(
            "--remote",
            default="",
            help="Remote name for git pre-push hooks.",
        )
        parser.add_argument(
            "--max-retries",
            type=int,
            default=DEFAULT_STOP_MAX_RETRIES,
            help="Maximum consecutive Stop/PostToolUse remediation blocks (default: 3).",
        )

    def run(self, args: argparse.Namespace, repo_root: Path) -> int:
        effective_root = (
            Path(args.hook_repo_root).resolve() if args.hook_repo_root else repo_root.resolve()
        )
        try:
            phase = normalize_phase(str(args.event))
        except ValueError as exc:
            print(f"hook error: {exc}", file=sys.stderr)
            return 2

        stdin_text = "" if sys.stdin.isatty() else sys.stdin.read()
        policy_path = Path(args.policy) if args.policy else None
        config_path = Path(args.config) if args.config else None
        effective_cwd = str(args.cwd) if args.cwd else os.getcwd()

        try:
            code, out, err, _ = evaluate_hook_request(
                agent=args.agent,
                phase=phase,
                stdin_text=stdin_text,
                repo_root=effective_root,
                policy_path=policy_path,
                config_path=config_path,
                cwd=effective_cwd,
                remote=str(args.remote or ""),
                max_retries=max(1, int(args.max_retries)),
            )
        except Exception as exc:  # noqa: BLE001 - exit 1 is non-blocking in Claude Code; fail closed with 2
            print(f"hook error ({type(exc).__name__}): {exc}", file=sys.stderr)
            return 2
        if out:
            sys.stdout.write(out)
            sys.stdout.flush()
        if err:
            sys.stderr.write(err)
            sys.stderr.flush()
        return code


CLI_COMMAND = HookSubcommand()
