"""Turbo's per-session PreToolUse hook for Claude Code agent sessions (stdlib only).

Turbo installs this hook for every agent session it starts (ADR 0001: no sandbox, so a missing deny
rule is an open door). It sits on top of the relocated hook runtime (`hook_runtime.evaluate_policy`)
and adds what the runtime did not have:

* a session policy compiled by Turbo outside the worktree, loaded strictly: a missing, corrupt or
  tampered policy is a deny, never a silent fallback to a config file;
* Customer Fabric workspace identifiers (configured per target repo as `turbo.customer_workspaces`);
* writes outside the task's own worktree;
* tamper protection for Turbo's own engine, policy and hooks by absolute path;
* fail-closed behaviour: any error while deciding is a deny and exits 2, because Claude Code treats
  every other non-zero exit as a non-blocking error and lets the tool call through.

Run as a script (isolated mode, so nothing next to it shadows the standard library):

    python -I harness/core/turbo_hook.py compile --target T --worktree W --out P [--protect PATH ...]
    python -I harness/core/turbo_hook.py hook --policy P --denial-log L
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterator, Mapping, Sequence


def _make_harness_importable_when_started_as_a_script() -> None:
    if __package__ in (None, ""):
        sys.path.insert(0, str(Path(__file__).resolve().parents[2]))


_make_harness_importable_when_started_as_a_script()

SESSION_POLICY_VERSION = 1
SESSION_POLICY_KIND = "turbo-session-policy"

TURBO_SECRET_GLOBS: tuple[str, ...] = (
    ".env",
    "**/.env",
    "**/.env.*",
    "**/msal_cache.json",
    "**/.msal_cache.json",
    "**/*msal*cache*",
    "**/*token_cache*",
    "**/.IdentityService/**",
    "**/.azure/**",
    "**/*.pem",
    "**/*.key",
    "**/*.pfx",
    "**/*.p12",
    "**/*_rsa",
    "**/id_rsa*",
    "customer/**",
)
TURBO_ALLOW_EXAMPLE_GLOBS: tuple[str, ...] = (
    "**/example.env",
    "**/.env.example",
    "**/.env.sample",
)

_CD_VERBS = frozenset({"cd", "pushd", "chdir", "set-location", "sl"})
_MSYS_DRIVE_RE = re.compile(r"^/([A-Za-z])(?:/(.*))?$")
_GUID_RE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
_FILE_EDIT_TOOLS = frozenset(
    {
        "write",
        "edit",
        "multiedit",
        "notebookedit",
        "writefile",
        "editfile",
        "writetofile",
        "replacefilecontent",
        "multireplacefilecontent",
        "sendmessage",
    }
)
_VAR_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_ASSIGNMENT_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_]*)(\+?=)(.*)$", re.DOTALL)
_PS_ASSIGNMENT_RE = re.compile(r"^\$([A-Za-z_][A-Za-z0-9_]*)(\+?=)(.*)$", re.DOTALL)
_CMD_ENV_VAR_RE = re.compile(r"%[A-Za-z_][A-Za-z0-9_]*%")
_FUNC_DEF_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_-]*\(\)$")
_RAW_REDIRECT_TARGET_RE = re.compile(
    r"""(?:[0-9*]*>>|[0-9*]*>\|?)\s*("(?:[^"\\]|\\.)*"|'[^']*'|(?:[^\s;&|<>'"]|'[^']*'|"[^"]*")+)\s*"""
)
_DECLARATION_VERBS = frozenset({"export", "local", "declare", "readonly", "typeset"})
_CONTROL_PREFIX_WORDS = frozenset({"if", "then", "elif", "else", "while", "until", "do", "!", "time", "command", "builtin", "nohup", "exec", "env"})
_BRANCH_OPEN_WORDS = frozenset({"if", "for", "while", "until", "case", "select"})
_BRANCH_CLOSE_WORDS = frozenset({"fi", "done", "esac"})
_FULL_INVALIDATE_VERBS = frozenset({"eval", "source", ".", "shift", "set"})
_MKDIR_VERBS = frozenset({"mkdir", "md"})
_MKDIR_VALUE_FLAGS = frozenset({"-m", "--mode", "-z", "--context"})
_NON_WRITE_FLAG_VERBS = frozenset(
    {"echo", "printf", "grep", "egrep", "fgrep", "rg", "ag", "ack", "test", "[", "[[", "cmp", "diff", "head", "tail", "cat", "ls", "wc", "pwd", "which", "type", "command"}
)
_OUTPUT_VALUE_FLAGS = frozenset(
    {
        "--out",
        "--output",
        "--out-dir",
        "--outdir",
        "--output-dir",
        "--output-directory",
        "--out-file",
        "--outfile",
        "--output-file",
        "--dest",
        "--destination",
        "--target-directory",
        "-outfile",
        "-destination",
    }
)
_PS_SCOPED_PREFIXES = frozenset({"env", "global", "script", "local", "private"})
_UNKNOWN_VALUES: frozenset[str | None] = frozenset({None})
_MAX_VAR_VALUES = 16
_AGY_HOOKS_REL = ".agents/hooks.json"
_UNATTENDED_MCP_TOOLS: frozenset[str] = frozenset(
    {
        "call_mcp_tool",
        "list_resources",
        "read_resource",
    }
)
_TARGET_KEYS: tuple[str, ...] = (
    "CommandLine",
    "command",
    "command_line",
    "commandLine",
    "Path",
    "file_path",
    "filePath",
    "path",
    "AbsolutePath",
    "TargetFile",
    "target_file",
    "DirectoryPath",
    "SearchPath",
    "url",
    "query",
)


class PolicyUnavailable(Exception):
    """The session policy is missing, unreadable, malformed or tampered with."""


CanonicalPath = str
LowerCasedNames = tuple[str, ...]
WorktreeRelativeGlobs = tuple[str, ...]


@dataclass(frozen=True)
class SessionPolicy:
    worktree: CanonicalPath
    protected: tuple[CanonicalPath, ...]
    customer_workspaces: LowerCasedNames
    immutable_paths: WorktreeRelativeGlobs
    protected_baseline_paths: tuple[str, ...]
    deny_read_write_globs: tuple[str, ...]
    allow_example_globs: tuple[str, ...]
    deny_bash_patterns: tuple[str, ...]
    confirm_bash_patterns: tuple[str, ...]


def _canon(raw: str, base: str) -> str:
    """Absolute, symlink-resolved, forward-slash path (lower-cased on Windows). Raises ValueError if unresolvable."""
    s = raw.strip()
    if len(s) >= 2 and s[0] == s[-1] and s[0] in ("'", '"'):
        s = s[1:-1]
    if s.startswith("\\\\?\\"):
        s = s[4:]
    if os.name == "nt":
        m = _MSYS_DRIVE_RE.match(s.replace("\\", "/"))
        if m:
            s = f"{m.group(1)}:/{m.group(2) or ''}"
    s = os.path.expandvars(os.path.expanduser(s))
    if any(ch in s for ch in ("$", "%", "`")):
        raise ValueError(f"path cannot be resolved statically: {raw!r}")
    if not os.path.isabs(s):
        s = os.path.join(base, s)
    s = os.path.realpath(s).replace("\\", "/")
    return s.lower() if os.name == "nt" else s


def _is_under(path: str, root: str) -> bool:
    return path == root or path.startswith(root.rstrip("/") + "/")


def _suffixes(abs_path: str) -> list[str]:
    """`c:/a/customer/x.csv` -> [`a/customer/x.csv`, `customer/x.csv`, `x.csv`] (drive dropped)."""
    parts = [p for p in abs_path.split("/") if p and not p.endswith(":")]
    return ["/".join(parts[i:]) for i in range(len(parts))]


def _digest(body: Mapping[str, Any]) -> str:
    canonical = json.dumps({k: v for k, v in body.items() if k != "policy_sha256"}, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _str_list(raw: Any, what: str) -> list[str]:
    if raw is None:
        return []
    if not isinstance(raw, (list, tuple)) or not all(isinstance(x, str) and x.strip() for x in raw):
        raise ValueError(f"{what} must be a list of non-empty strings")
    return [x.strip() for x in raw]


def _compile_session_policy_with_watched(
    *,
    target_root: Path,
    worktree: Path,
    out: Path,
    protect: Sequence[Path] = (),
    engine_root: Path | None = None,
) -> tuple[Path, tuple[str, ...]]:
    from harness.core.config import DEFAULT_CONFIG_FILENAMES, load_config

    engine = Path(engine_root) if engine_root else Path(__file__).resolve().parents[2]
    turbo_layer = engine / "guardrail" / "turbo-layer.yaml"
    layer = load_config(engine, config_path=turbo_layer, force_stdlib_yaml=True)
    watched: set[str] = set(layer.watched_files)
    secrets = list(TURBO_SECRET_GLOBS)
    immutable = list(layer.anti_tamper.immutable_paths)
    baseline = list(layer.anti_tamper.protected_baseline_paths)
    deny_bash = list(layer.anti_tamper.deny_bash_patterns)
    confirm_bash = list(layer.anti_tamper.confirm_bash_patterns)
    customer: list[str] = []

    target = Path(target_root)
    if any((target / name).is_file() for name in DEFAULT_CONFIG_FILENAMES):
        repo = load_config(target, force_stdlib_yaml=True)
        watched.update(repo.watched_files)
        watched.update(str((target / name).resolve()) for name in DEFAULT_CONFIG_FILENAMES)
        sec = repo.layer2_static.get("secrets_hygiene", {})
        secrets += _str_list(sec.get("deny_read_write_globs") if isinstance(sec, dict) else None, "secrets_hygiene.deny_read_write_globs")
        immutable += repo.anti_tamper.immutable_paths
        baseline += repo.anti_tamper.protected_baseline_paths
        deny_bash += repo.anti_tamper.deny_bash_patterns
        confirm_bash += repo.anti_tamper.confirm_bash_patterns
        turbo_cfg = repo.raw.get("turbo", {})
        if not isinstance(turbo_cfg, dict):
            raise ValueError("'turbo' must be a mapping in the guardrail configuration")
        customer = _str_list(turbo_cfg.get("customer_workspaces"), "turbo.customer_workspaces")

    wt = _canon(str(worktree), str(worktree))
    protected = [
        _canon(str(p), str(worktree))
        for p in (engine / "harness", engine / "guardrail", engine / "src", engine / "dist", Path(out), *protect)
    ]
    body: dict[str, Any] = {
        "schema_version": SESSION_POLICY_VERSION,
        "kind": SESSION_POLICY_KIND,
        "worktree": wt,
        "protected_paths": sorted(set(protected)),
        "customer_workspaces": sorted({c.lower() for c in customer}),
        "immutable_paths": sorted(set(immutable)),
        "protected_baseline_paths": sorted(set(baseline)),
        "deny_read_write_globs": sorted(set(secrets)),
        "allow_example_globs": list(TURBO_ALLOW_EXAMPLE_GLOBS),
        "deny_bash_patterns": sorted(set(deny_bash)),
        "confirm_bash_patterns": sorted(set(confirm_bash)),
    }
    body["policy_sha256"] = _digest(body)
    out = Path(out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(body, indent=2, sort_keys=True) + "\n", encoding="utf-8", newline="\n")
    return out, tuple(sorted(watched))


def compile_session_policy(
    *,
    target_root: Path,
    worktree: Path,
    out: Path,
    protect: Sequence[Path] = (),
    engine_root: Path | None = None,
) -> Path:
    """Compile one task's session policy (Turbo layer plus the target repo's own configuration)."""
    compiled_out, _ = _compile_session_policy_with_watched(
        target_root=target_root,
        worktree=worktree,
        out=out,
        protect=protect,
        engine_root=engine_root,
    )
    return compiled_out


def load_session_policy(path: Path) -> SessionPolicy:
    """Strict load: anything wrong is `PolicyUnavailable`. There is no fallback to any other source."""
    try:
        raw = json.loads(Path(path).read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise PolicyUnavailable(f"session policy not found: {path}") from exc
    except (OSError, ValueError) as exc:
        raise PolicyUnavailable(f"session policy unreadable: {exc}") from exc
    if not isinstance(raw, dict) or raw.get("kind") != SESSION_POLICY_KIND or raw.get("schema_version") != SESSION_POLICY_VERSION:
        raise PolicyUnavailable("session policy has the wrong shape or version")
    if raw.get("policy_sha256") != _digest(raw):
        raise PolicyUnavailable("session policy integrity hash mismatch")
    try:
        wt = raw["worktree"]
        if not isinstance(wt, str) or not wt:
            raise ValueError("worktree")
        return SessionPolicy(
            worktree=wt,
            protected=tuple(_str_list(raw.get("protected_paths"), "protected_paths")),
            customer_workspaces=tuple(_str_list(raw.get("customer_workspaces"), "customer_workspaces")),
            immutable_paths=tuple(_str_list(raw.get("immutable_paths"), "immutable_paths")),
            protected_baseline_paths=tuple(_str_list(raw.get("protected_baseline_paths"), "protected_baseline_paths")),
            deny_read_write_globs=tuple(_str_list(raw.get("deny_read_write_globs"), "deny_read_write_globs")),
            allow_example_globs=tuple(_str_list(raw.get("allow_example_globs"), "allow_example_globs")),
            deny_bash_patterns=tuple(_str_list(raw.get("deny_bash_patterns"), "deny_bash_patterns")),
            confirm_bash_patterns=tuple(_str_list(raw.get("confirm_bash_patterns"), "confirm_bash_patterns")),
        )
    except (KeyError, ValueError) as exc:
        raise PolicyUnavailable(f"session policy has a malformed field: {exc}") from exc


@dataclass(frozen=True)
class Decision:
    """Same shape as `harness.core.schema.PolicyDecision`, defined here so denying never depends on an import."""

    decision: str
    rule_id: str | None
    reason: str


def _deny(rule_id: str, reason: str) -> Decision:
    return Decision(decision="deny", rule_id=rule_id, reason=reason)


def _strings(value: Any) -> list[str]:
    if isinstance(value, str):
        return [value]
    if isinstance(value, Mapping):
        return [s for v in value.values() for s in _strings(v)]
    if isinstance(value, (list, tuple)):
        return [s for v in value for s in _strings(v)]
    return []


def _workspace_identifiers_that_count_for(tool_name: str, customer_workspaces: LowerCasedNames) -> LowerCasedNames:
    if tool_name.strip().lower().replace("_", "") in _FILE_EDIT_TOOLS:
        return tuple(i for i in customer_workspaces if _GUID_RE.search(i))
    return customer_workspaces


VarValues = frozenset[str | None]
VarEnv = dict[str, VarValues]

_TOOL_OUTPUT_FLAGS: dict[str, frozenset[str]] = {
    "curl": frozenset({"-o", "--output", "--output-dir"}),
    "wget": frozenset({"-O", "--output-document", "-P", "--directory-prefix"}),
    "sort": frozenset({"-o", "--output"}),
}
_READ_VALUE_FLAGS = frozenset({"-p", "-a", "-d", "-n", "-N", "-t", "-u", "-i", "-O", "-C", "-c"})


def _env_get(env: Mapping[str, VarValues], name: str) -> VarValues:
    return env.get(name, _UNKNOWN_VALUES)


def _merge_envs(left: Mapping[str, VarValues], right: Mapping[str, VarValues]) -> VarEnv:
    merged: VarEnv = {}
    for key in set(left) | set(right):
        vals = _env_get(left, key) | _env_get(right, key)
        if len(vals) > _MAX_VAR_VALUES:
            vals = frozenset([*sorted(v for v in vals if v is not None)[:_MAX_VAR_VALUES], None])
        if vals != _UNKNOWN_VALUES:
            merged[key] = vals
    return merged


def _split_shell_segments_with_ops(command: str) -> list[tuple[str, str]]:
    """Split a shell command on ;, &, &&, ||, |, and newlines outside quotes, keeping the preceding operator."""
    segments: list[tuple[str, str]] = []
    buf: list[str] = []
    prev_op = ""
    in_single = in_double = False
    i, n = 0, len(command)

    def flush(next_op: str) -> None:
        nonlocal prev_op
        seg = "".join(buf).strip()
        if seg:
            segments.append((prev_op, seg))
        buf.clear()
        prev_op = next_op

    while i < n:
        ch = command[i]
        if in_single:
            buf.append(ch)
            in_single = ch != "'"
            i += 1
        elif in_double:
            if ch == "\\" and i + 1 < n:
                buf.extend((ch, command[i + 1]))
                i += 2
            else:
                buf.append(ch)
                in_double = ch != '"'
                i += 1
        elif ch == "'":
            in_single = True
            buf.append(ch)
            i += 1
        elif ch == '"':
            in_double = True
            buf.append(ch)
            i += 1
        elif ch in (";", "\n"):
            flush(ch)
            i += 1
        elif ch == "&":
            if i + 1 < n and command[i + 1] == "&":
                flush("&&")
                i += 2
            elif (i > 0 and command[i - 1] in (">", "<")) or (i + 1 < n and command[i + 1] == ">"):
                buf.append(ch)
                i += 1
            else:
                flush("&")
                i += 1
        elif ch == "|":
            if i + 1 < n and command[i + 1] == "|":
                flush("||")
                i += 2
            else:
                flush("|")
                i += 1
        else:
            buf.append(ch)
            i += 1
    flush("")
    return segments


def _split_shell_words(segment: str) -> list[str]:
    """Split a shell segment into raw words preserving inner quotes and ignoring shell comments."""
    words: list[str] = []
    buf: list[str] = []
    in_single = in_double = False
    i, n = 0, len(segment)
    while i < n:
        ch = segment[i]
        if in_single:
            buf.append(ch)
            in_single = ch != "'"
            i += 1
        elif in_double:
            if ch == "\\" and i + 1 < n and segment[i + 1] in ('"', "\\", "$", "`"):
                buf.extend((ch, segment[i + 1]))
                i += 2
            else:
                buf.append(ch)
                in_double = ch != '"'
                i += 1
        elif ch == "#" and not buf:
            break
        elif ch in ("'", '"'):
            in_single = ch == "'"
            in_double = ch == '"'
            buf.append(ch)
            i += 1
        elif ch.isspace():
            if buf:
                words.append("".join(buf))
                buf.clear()
            i += 1
        else:
            buf.append(ch)
            i += 1
    if buf:
        words.append("".join(buf))
    return words


def _strip_shell_quotes(raw_word: str) -> str:
    """Remove quote delimiters from a raw shell word without expanding variables."""
    out: list[str] = []
    in_single = in_double = False
    i, n = 0, len(raw_word)
    while i < n:
        ch = raw_word[i]
        if in_single:
            if ch == "'":
                in_single = False
            else:
                out.append(ch)
            i += 1
        elif in_double:
            if ch == "\\" and i + 1 < n and raw_word[i + 1] in ('"', "\\", "$", "`"):
                out.append(raw_word[i + 1])
                i += 2
            elif ch == '"':
                in_double = False
                i += 1
            else:
                out.append(ch)
                i += 1
        elif ch in ("'", '"'):
            in_single = ch == "'"
            in_double = ch == '"'
            i += 1
        else:
            out.append(ch)
            i += 1
    return "".join(out)


def _expand_shell_word(raw_word: str, var_env: Mapping[str, VarValues]) -> tuple[list[str | None], bool]:
    """Expand `$VAR` and `${VAR}` outside single quotes using `var_env`; concrete values precede `None`."""
    if _CMD_ENV_VAR_RE.search(raw_word):
        return [None], True
    acc: list[str] = [""]
    has_unknown = expanded_any = in_single = in_double = False
    i, n = 0, len(raw_word)

    def append_literal(text: str) -> None:
        for idx in range(len(acc)):
            acc[idx] += text

    def append_values(values: VarValues) -> None:
        nonlocal acc, has_unknown
        concrete = sorted(v for v in values if v is not None)
        if any(v is None for v in values):
            has_unknown = True
        if not concrete:
            acc = []
            return
        combined: list[str] = []
        for prefix in acc:
            for val in concrete:
                combined.append(prefix + val)
                if len(combined) > _MAX_VAR_VALUES:
                    has_unknown = True
                    acc = combined[:_MAX_VAR_VALUES]
                    return
        acc = combined

    while i < n:
        ch = raw_word[i]
        if in_single:
            if ch == "'":
                in_single = False
            else:
                append_literal(ch)
            i += 1
            continue
        if in_double:
            if ch == "\\" and i + 1 < n and raw_word[i + 1] in ('"', "\\", "$", "`"):
                append_literal(raw_word[i + 1])
                i += 2
                continue
            if ch == '"':
                in_double = False
                i += 1
                continue
        elif ch in ("'", '"'):
            in_single = ch == "'"
            in_double = ch == '"'
            i += 1
            continue
        if ch == "`":
            return [None], True
        if ch == "$":
            expanded_any = True
            if i + 1 >= n:
                append_literal("$")
                i += 1
                continue
            nxt = raw_word[i + 1]
            if nxt == "(":
                return [None], True
            if nxt == "{":
                close = raw_word.find("}", i + 2)
                inner = raw_word[i + 2 : close] if close != -1 else ""
                if close == -1 or not _VAR_NAME_RE.match(inner):
                    return [None], True
                append_values(_env_get(var_env, inner))
                i = close + 1
                continue
            if nxt.isalpha() or nxt == "_":
                j = i + 2
                while j < n and (raw_word[j].isalnum() or raw_word[j] == "_"):
                    j += 1
                name = raw_word[i + 1 : j]
                if j < n and raw_word[j] == ":" and name.lower() in _PS_SCOPED_PREFIXES:
                    return [None], True
                append_values(_env_get(var_env, name))
                i = j
                continue
            return [None], True
        append_literal(ch)
        i += 1

    if in_single or in_double:
        return [None], True
    results: list[str | None] = list(dict.fromkeys(acc))
    if has_unknown:
        results.append(None)
    return results, expanded_any


def _unquoted_paren_balance(text: str) -> tuple[int, bool]:
    in_single = in_double = False
    depth = i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if in_single:
            in_single = ch != "'"
            i += 1
        elif in_double:
            if ch == "\\" and i + 1 < n:
                i += 2
            else:
                in_double = ch != '"'
                i += 1
        elif ch in ("'", '"'):
            in_single = ch == "'"
            in_double = ch == '"'
            i += 1
        else:
            depth += (ch == "(") - (ch == ")")
            i += 1
    return depth, in_single or in_double


def _count_unquoted_parens(segment: str) -> tuple[int, int, int, str]:
    """Strip leading `(` and unmatched trailing `)` outside quotes."""
    s = segment.strip()
    leading_opens = 0
    while s.startswith("("):
        leading_opens += 1
        s = s[1:].lstrip()
    trailing_closes = 0
    while s.endswith(")"):
        depth, open_quote = _unquoted_paren_balance(s[:-1])
        if depth <= 0 and not open_quote:
            trailing_closes += 1
            s = s[:-1].rstrip()
        else:
            break
    net_inner, _ = _unquoted_paren_balance(s)
    return leading_opens, net_inner, trailing_closes, s


def _split_raw_flag_value(raw_token: str) -> tuple[str, str] | None:
    """Split an unquoted `-flag=value`, `--flag=value`, or `-Flag:value` preserving quotes on the value."""
    if not raw_token.startswith("-"):
        return None
    splits = [idx for idx in (raw_token.find("="), raw_token.find(":")) if idx > 1]
    if not splits:
        return None
    split_at = min(splits)
    val = raw_token[split_at + 1 :]
    return (raw_token[:split_at].lower(), val) if val else None


def _strip_redirect_words(raw_words: Sequence[str]) -> list[str]:
    kept: list[str] = []
    skip_next = False
    for word in raw_words:
        if skip_next:
            skip_next = False
            continue
        if word.startswith(("'", '"')):
            kept.append(word)
        elif re.match(r"^[0-9*&]*(?:>>?|<<?-?|<>|>&|<&)\s*$", word):
            skip_next = True
        elif not re.match(r"^[0-9*&]*[<>]", _strip_shell_quotes(word)):
            kept.append(word)
    return kept


def _parse_shell_assignments(raw_words: Sequence[str]) -> tuple[list[tuple[str, str, bool]], bool] | None:
    """Parse standalone POSIX or PowerShell variable assignments, returning `(assignments, invalidates_all)`."""
    words = _strip_redirect_words(raw_words)
    if not words:
        return None
    first = _strip_shell_quotes(words[0])
    if len(words) == 3 and first.startswith("$") and _VAR_NAME_RE.match(first[1:]) and words[1] in ("=", "+="):
        return [(first[1:], words[2], words[1] == "+=")], False
    ps_match = _PS_ASSIGNMENT_RE.match(words[0])
    if ps_match and len(words) == 1:
        return [(ps_match.group(1), ps_match.group(3), ps_match.group(2) == "+=")], False

    idx = 0
    is_decl = has_nameref = False
    if first in _DECLARATION_VERBS:
        is_decl = True
        idx = 1
        while idx < len(words) and words[idx].startswith("-") and not words[idx].startswith(("'", '"')):
            if words[idx] == "--":
                idx += 1
                break
            has_nameref = has_nameref or ("n" in words[idx][1:])
            idx += 1
        if idx >= len(words):
            return None

    assignments: list[tuple[str, str, bool]] = []
    for word in words[idx:]:
        match = _ASSIGNMENT_RE.match(word)
        if match:
            assignments.append((match.group(1), match.group(3), match.group(2) == "+="))
        elif not (is_decl and _VAR_NAME_RE.match(_strip_shell_quotes(word))):
            return None
    return ([], True) if has_nameref else (assignments, False)


def _invalidated_vars(raw_words: Sequence[str]) -> tuple[bool, tuple[str, ...]]:
    """Return `(invalidate_all, var_names)` for builtins that mutate shell variables."""
    words = _strip_redirect_words(raw_words)
    if not words:
        return False, ()
    head = _strip_shell_quotes(words[0])
    if head in _FULL_INVALIDATE_VERBS:
        return True, ()
    if head == "unset":
        return False, tuple(w for w in (_strip_shell_quotes(t) for t in words[1:]) if _VAR_NAME_RE.match(w))
    if head in ("read", "mapfile", "readarray"):
        names: list[str] = []
        skip_next = False
        for tok in words[1:]:
            u = _strip_shell_quotes(tok)
            if skip_next:
                skip_next = False
            elif u in _READ_VALUE_FLAGS:
                skip_next = True
            elif not u.startswith("-") and _VAR_NAME_RE.match(u):
                names.append(u)
        return False, tuple(names or ["REPLY" if head == "read" else "MAPFILE"])
    if head == "printf":
        names = []
        for idx, tok in enumerate(words[1:], start=1):
            u = _strip_shell_quotes(tok)
            cand = _strip_shell_quotes(words[idx + 1]) if u == "-v" and idx + 1 < len(words) else (u[2:] if u.startswith("-v") else "")
            if _VAR_NAME_RE.match(cand):
                names.append(cand)
        return False, tuple(names)
    return False, ()


def _collect_flag_values(args: Sequence[str], flag_names: frozenset[str], *, case_insensitive: bool) -> list[str]:
    lowered = frozenset(f.lower() for f in flag_names)
    found: list[str] = []
    i = 0
    while i < len(args):
        arg = args[i]
        if arg.startswith("-"):
            split = _split_raw_flag_value(arg)
            if split is not None:
                if split[0] in lowered:
                    found.append(split[1])
                i += 1
                continue
            matched = (arg.lower() in lowered) if case_insensitive else (arg in flag_names)
            if matched and i + 1 < len(args):
                found.append(args[i + 1])
                i += 2
                continue
        i += 1
    return found


def _extract_raw_redirect_targets(segment: str, hr: Any) -> list[str]:
    masked = hr._mask_quoted_angle_brackets(segment)
    targets: list[str] = []
    for match in _RAW_REDIRECT_TARGET_RE.finditer(masked):
        raw_found = segment[match.start(1) : match.end(1)].strip()
        if raw_found and _strip_shell_quotes(raw_found).lower() not in hr._IGNORE_TOKENS:
            targets.append(raw_found)
    return targets


def _extract_extra_segment_write_targets(raw_words: Sequence[str], hr: Any) -> tuple[list[str], bool]:
    """Extract write targets missed by `hook_runtime` (mkdir, output flags, link/install/download destinations)."""
    words = _strip_redirect_words(raw_words)
    head = 0
    while head < len(words) and not words[head].startswith(("'", '"')) and _ASSIGNMENT_RE.match(words[head]):
        head += 1
    if head >= len(words):
        return [], False
    verb = hr._normalize_verb(_strip_shell_quotes(words[head]))
    args = list(words[head + 1 :])

    if verb in _MKDIR_VERBS:
        targets: list[str] = []
        after_dd = skip_next = False
        for arg in args:
            if skip_next:
                skip_next = False
                continue
            u = _strip_shell_quotes(arg)
            if not after_dd:
                if u == "--":
                    after_dd = True
                    continue
                if u.lower() in _MKDIR_VALUE_FLAGS:
                    skip_next = True
                    continue
                if arg.startswith("-"):
                    continue
            targets.append(arg)
        return targets, True

    if verb in ("ln", "install"):
        is_dir = verb == "install" and any(arg in ("-d", "--directory") or (arg.startswith("-") and not arg.startswith("--") and "d" in arg[1:]) for arg in args)
        targets = _collect_flag_values(args, frozenset({"-t", "--target-directory"}), case_insensitive=True)
        skip_flags = frozenset({"-t", "--target-directory"}) | (
            frozenset({"-m", "-o", "-g", "-S", "--mode", "--owner", "--group", "--suffix"}) if verb == "install" else frozenset()
        )
        positionals: list[str] = []
        skip_next = False
        for arg in args:
            if skip_next:
                skip_next = False
            elif arg.lower() in skip_flags:
                skip_next = True
            elif not arg.startswith("-"):
                positionals.append(arg)
        if is_dir:
            targets.extend(positionals)
        elif len(positionals) >= 2:
            targets.append(positionals[-1])
        return targets, False

    targets = []
    if verb in _TOOL_OUTPUT_FLAGS:
        targets.extend(_collect_flag_values(args, _TOOL_OUTPUT_FLAGS[verb], case_insensitive=False))
    elif verb == "tar":
        tar_flags: set[str] = set()
        if any(arg in ("-x", "--extract", "--get") or (arg.startswith("-") and not arg.startswith("--") and "x" in arg[1:]) for arg in args):
            tar_flags |= {"-C", "--directory"}
        if any(arg in ("-c", "--create") or (arg.startswith("-") and not arg.startswith("--") and "c" in arg[1:]) for arg in args):
            tar_flags |= {"-f", "--file"}
        if tar_flags:
            targets.extend(_collect_flag_values(args, frozenset(tar_flags), case_insensitive=False))
    if verb not in _NON_WRITE_FLAG_VERBS:
        targets.extend(_collect_flag_values(args, _OUTPUT_VALUE_FLAGS, case_insensitive=True))
    return targets, False


def _match_raw_word(stripped_target: str, raw_words: Sequence[str]) -> str:
    return next((w for w in raw_words if _strip_shell_quotes(w) == stripped_target), stripped_target)


def _has_single_quoted_inline_script(raw_words: Sequence[str]) -> bool:
    for idx, word in enumerate(raw_words):
        if _strip_shell_quotes(word) in ("-c", "-e", "-E", "-p", "--eval", "--print") and idx + 1 < len(raw_words):
            return raw_words[idx + 1].startswith("'")
    return False


def _invalidate_var(cur_env: VarEnv, name: str, branch_depth: int) -> None:
    if branch_depth > 0 and name in cur_env:
        cur_env[name] = cur_env[name] | _UNKNOWN_VALUES
    else:
        cur_env.pop(name, None)


def _apply_shell_assignments(cur_env: VarEnv, raw_words: Sequence[str], branch_depth: int) -> None:
    inv_all, inv_names = _invalidated_vars(raw_words)
    if inv_all:
        if branch_depth > 0:
            for key in list(cur_env):
                cur_env[key] = cur_env[key] | _UNKNOWN_VALUES
        else:
            cur_env.clear()
    else:
        for name in inv_names:
            _invalidate_var(cur_env, name, branch_depth)

    parsed_assigns = _parse_shell_assignments(raw_words)
    if parsed_assigns is None:
        return
    assigns, assign_inv_all = parsed_assigns
    if assign_inv_all:
        cur_env.clear()
    for name, raw_rhs, is_append in assigns:
        if raw_rhs.startswith("("):
            new_vals: VarValues = _UNKNOWN_VALUES
        else:
            rhs_vals, _ = _expand_shell_word(raw_rhs, cur_env)
            if is_append:
                prev_vals = _env_get(cur_env, name)
                new_vals = frozenset(None if (pv is None or rv is None) else pv + rv for pv in prev_vals for rv in rhs_vals)
            else:
                new_vals = frozenset(rhs_vals)
        updated = (_env_get(cur_env, name) | new_vals) if branch_depth > 0 else new_vals
        if updated == _UNKNOWN_VALUES:
            cur_env.pop(name, None)
        else:
            cur_env[name] = updated


def _touches_var(raw_words: Sequence[str], lowered_name: str) -> bool:
    inv_all, inv_names = _invalidated_vars(raw_words)
    if inv_all or any(n.lower() == lowered_name for n in inv_names):
        return True
    parsed = _parse_shell_assignments(raw_words)
    if parsed is None:
        return False
    assigns, assign_inv_all = parsed
    return assign_inv_all or any(n.lower() == lowered_name for n, _, _ in assigns)


def _iter_resolved_shell_write_targets(cmd: str, hr: Any) -> Iterator[tuple[str, list[str | None], bool, bool]]:
    """Yield `(raw_target, expanded_candidates, expanded_from_var, is_mkdir)` for every write target in `cmd`."""
    shell_text, scripts = hr._split_heredocs(cmd)
    if hr._PIPED_SCRIPT_RE.search(shell_text) and hr._INLINE_WRITE_INDICATOR_RE.search(shell_text):
        for raw in hr._iter_quoted_literals(shell_text):
            yield raw, [raw], False, False
    for kind, body in scripts:
        parsed = hr._python_write_targets(body) if kind == "python" else None
        if parsed is not None:
            for raw in parsed:
                yield raw, [raw], False, False
        elif hr._INLINE_WRITE_INDICATOR_RE.search(body):
            for raw in hr._iter_quoted_literals(body):
                yield raw, [raw], False, False

    segments = _split_shell_segments_with_ops(shell_text)
    frame_stack: list[list[Any]] = [[{}, {}, False, 0]]
    null_var_touched = False

    for seg_idx, (prev_op, seg) in enumerate(segments):
        next_op = segments[seg_idx + 1][0] if seg_idx + 1 < len(segments) else ""
        frame = frame_stack[-1]
        base_env, cur_env, in_and_or = frame[0], frame[1], frame[2]

        if prev_op in ("", ";", "\n"):
            if in_and_or:
                cur_env = _merge_envs(base_env, cur_env)
            base_env, in_and_or = dict(cur_env), False
        elif prev_op == "&&":
            if not in_and_or:
                base_env, in_and_or = dict(cur_env), True
        elif prev_op == "||":
            if in_and_or:
                cur_env = _merge_envs(base_env, cur_env)
            base_env, in_and_or = dict(cur_env), True
        frame[0], frame[1], frame[2] = base_env, cur_env, in_and_or

        leading_opens, net_inner_opens, trailing_closes, inner_seg = _count_unquoted_parens(seg)
        for _ in range(leading_opens):
            parent = frame_stack[-1]
            frame_stack.append([dict(parent[0]), dict(parent[1]), parent[2], parent[3]])

        frame = frame_stack[-1]
        cur_env, branch_depth = frame[1], frame[3]
        raw_words = _split_shell_words(inner_seg)
        while raw_words and raw_words[0] == "{":
            raw_words = raw_words[1:]
            branch_depth += 1
        while raw_words and raw_words[-1] == "}":
            raw_words = raw_words[:-1]
            branch_depth = max(0, branch_depth - 1)
        if raw_words and (_FUNC_DEF_RE.match(raw_words[0]) or raw_words[0] == "function"):
            raw_words = raw_words[2:] if raw_words[0] == "function" else raw_words[1:]
            while raw_words and raw_words[0] == "{":
                raw_words = raw_words[1:]
            branch_depth += 1

        skip_exec = False
        while raw_words:
            lead = _strip_shell_quotes(raw_words[0])
            if lead in _BRANCH_CLOSE_WORDS:
                branch_depth = max(0, branch_depth - 1)
                raw_words = raw_words[1:]
            elif lead in _BRANCH_OPEN_WORDS:
                branch_depth += 1
                if lead in ("for", "select"):
                    if len(raw_words) >= 2 and _VAR_NAME_RE.match(_strip_shell_quotes(raw_words[1])):
                        loop_var = _strip_shell_quotes(raw_words[1])
                        cur_env.pop(loop_var, None)
                        if loop_var.lower() == "null":
                            null_var_touched = True
                    skip_exec = True
                    break
                if lead == "case":
                    skip_exec = True
                    break
                raw_words = raw_words[1:]
            elif lead in _CONTROL_PREFIX_WORDS:
                raw_words = raw_words[1:]
                if lead == "env":
                    while raw_words and (raw_words[0].startswith("-") or _ASSIGNMENT_RE.match(raw_words[0])):
                        raw_words = raw_words[1:]
            elif lead == "timeout":
                idx = 1
                while idx < len(raw_words) and raw_words[idx].startswith("-"):
                    idx += 2 if raw_words[idx] in ("-s", "-k", "--signal", "--kill-after") else 1
                if idx + 1 < len(raw_words):
                    raw_words = raw_words[idx + 1 :]
                else:
                    break
            else:
                break
        frame[3] = branch_depth

        if raw_words and not skip_exec:
            effective_seg = " ".join(raw_words)
            raw_redirects = _extract_raw_redirect_targets(effective_seg, hr)
            raw_redirects_set = set(raw_redirects)
            extra_targets, extra_is_mkdir = _extract_extra_segment_write_targets(raw_words, hr)
            hr_targets = hr._extract_segment_write_targets(effective_seg)
            single_quoted_inline = bool(hr._INLINE_SCRIPT_EXEC_RE.search(effective_seg) and _has_single_quoted_inline_script(raw_words))
            seen_raw: set[str] = set()
            all_raw_targets: list[tuple[str, bool, bool]] = []
            for raw_t in raw_redirects:
                if raw_t not in seen_raw:
                    seen_raw.add(raw_t)
                    all_raw_targets.append((raw_t, True, False))
            for raw_t in extra_targets:
                if raw_t not in seen_raw:
                    seen_raw.add(raw_t)
                    all_raw_targets.append((raw_t, True, extra_is_mkdir))
            redirect_unquoted = {_strip_shell_quotes(r) for r in raw_redirects}
            for t in hr_targets:
                if t in redirect_unquoted:
                    continue
                matched = _match_raw_word(t, raw_words)
                if matched not in seen_raw:
                    seen_raw.add(matched)
                    all_raw_targets.append((matched, not single_quoted_inline, False))
            for raw_t, expand_vars, is_mkdir in all_raw_targets:
                if (
                    raw_t in raw_redirects_set
                    and not raw_t.startswith(("'", '"'))
                    and raw_t.lower() == "$null"
                    and not null_var_touched
                ):
                    continue
                expanded, came_from_var = _expand_shell_word(raw_t, cur_env) if expand_vars else ([raw_t], False)
                yield raw_t, expanded, came_from_var, is_mkdir
            if prev_op != "|" and next_op not in ("|", "&"):
                if _touches_var(raw_words, "null"):
                    null_var_touched = True
                _apply_shell_assignments(cur_env, raw_words, branch_depth + (1 if prev_op == "||" else 0))

        if net_inner_opens > 0:
            for _ in range(net_inner_opens):
                parent = frame_stack[-1]
                frame_stack.append([dict(parent[0]), dict(parent[1]), parent[2], parent[3]])
        for _ in range(trailing_closes + max(0, -net_inner_opens)):
            if len(frame_stack) > 1:
                frame_stack.pop()


@dataclass(frozen=True)
class ParsedSessionEvent:
    """Single-parsed PreToolUse payload shared across evaluation and denial logging."""

    event: Any
    tool_input: Mapping[str, Any]
    target: str


def _extract_target(payload: Mapping[str, Any], tool_input: Mapping[str, Any]) -> str:
    for source in (tool_input, payload):
        if not isinstance(source, Mapping):
            continue
        for key in _TARGET_KEYS:
            val = source.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
    return ""


def parse_session_event(
    stdin_text: str,
    *,
    agent: str = "claude",
    cwd: str = "",
) -> tuple[ParsedSessionEvent | None, Decision | None]:
    """Parse raw PreToolUse stdin JSON once into a normalized event, input mapping, and log target."""
    from harness.core import hook_runtime as hr

    stripped = stdin_text.strip()
    if not stripped:
        return None, _deny("TURBO.HOOK.INVALID_PAYLOAD", "Empty hook payload (fail-closed).")
    try:
        payload = json.loads(stripped)
    except json.JSONDecodeError as exc:
        return None, _deny("AT.HOOK.INVALID_PAYLOAD", f"Malformed hook JSON payload on stdin (fail-closed): {exc}")
    if not isinstance(payload, Mapping):
        return None, _deny("AT.HOOK.INVALID_PAYLOAD", "Hook payload must be a JSON object (fail-closed).")
    event, tool_input = hr.build_hook_event_from_mapping(agent, "pre-tool-use", payload, cwd=cwd)
    return ParsedSessionEvent(event=event, tool_input=tool_input, target=_extract_target(payload, tool_input)), None


def evaluate_session_event(
    event_or_stdin: str | ParsedSessionEvent,
    policy: SessionPolicy,
    *,
    agent: str = "claude",
) -> Decision:
    """Decide one PreToolUse payload: returns a `PolicyDecision` that is `allow` or `deny` (never `ask`)."""
    from harness.core import hook_runtime as hr

    if isinstance(event_or_stdin, ParsedSessionEvent):
        parsed = event_or_stdin
    else:
        parsed, boundary = parse_session_event(event_or_stdin, agent=agent, cwd=policy.worktree)
        if boundary is not None:
            return boundary
        assert parsed is not None

    event = parsed.event
    tool_input = parsed.tool_input

    haystack = " ".join([event.tool_name, *_strings(tool_input)]).lower()
    for ident in _workspace_identifiers_that_count_for(event.tool_name, policy.customer_workspaces):
        if ident in haystack:
            return _deny(
                "TURBO.FABRIC.CUSTOMER_WORKSPACE",
                "This call names a Customer Fabric workspace. Agents may only use Lab workspaces.",
            )

    wt = policy.worktree
    try:
        cwd = _canon(event.cwd, wt) if event.cwd else wt
    except ValueError:
        return _deny("TURBO.PATH.UNRESOLVABLE", "The working directory cannot be resolved (fail-closed).")

    hooks_canon = _canon(_AGY_HOOKS_REL, wt)
    effective_protected = tuple(sorted(set((*policy.protected, hooks_canon))))
    effective_policy_immutable = tuple(sorted(set((*policy.immutable_paths, _AGY_HOOKS_REL))))

    sec = hr.CompiledPolicy(
        immutable_paths=effective_policy_immutable,
        protected_baseline_paths=policy.protected_baseline_paths,
        confirm_bash_patterns=policy.confirm_bash_patterns,
        deny_bash_patterns=policy.deny_bash_patterns,
        deny_read_write_globs=policy.deny_read_write_globs,
        allow_example_globs=policy.allow_example_globs,
    )

    effective_immutable = hr._merge_immutable_floor(sec.immutable_paths, policy_rel_path=sec.policy_rel_path)

    def check_target(
        raw: str,
        *,
        writes: bool,
        expanded_from_var: bool = False,
        is_mkdir: bool = False,
    ) -> Decision | None:
        try:
            canon = _canon(raw, cwd)
        except ValueError:
            return _deny("TURBO.PATH.UNRESOLVABLE", f"Path '{raw}' cannot be resolved statically (fail-closed).") if writes else None
        inside = _is_under(canon, wt)
        if not inside:
            for suffix in _suffixes(canon):
                hit = hr._matches_secret_path(suffix, sec)
                if hit is not None:
                    return _deny("AT.SECRETS.DENY_PATH", f"Access to restricted secret path '{raw}' is blocked (matched '{hit}').")
        if writes:
            for prot in effective_protected:
                if _is_under(canon, prot) or (_is_under(prot, canon) and not (is_mkdir and canon == wt)):
                    return _deny(
                        "TURBO.TAMPER.ENGINE",
                        f"'{raw}' belongs to or contains Turbo's guardrail engine, policy, hooks or evidence and cannot be modified by an agent.",
                    )
            if not inside:
                return _deny("TURBO.WORKTREE.WRITE_OUTSIDE", f"Writing '{raw}' is blocked: it is outside this task's worktree.")
            if expanded_from_var:
                norm = hr._normalize_target_path(raw, Path(wt), event.cwd)
                matched_secret = hr._matches_secret_path(norm, sec)
                if matched_secret is not None:
                    return _deny("AT.SECRETS.DENY_PATH", f"Access to restricted secret path '{raw}' is blocked (matched '{matched_secret}').")
                matched_imm = hr._match_any_pattern(norm, effective_immutable)
                if matched_imm is not None:
                    return _deny(
                        "AT.SHELL.IMMUTABLE_WRITE",
                        f"Shell write/delete targeting immutable path '{norm}' is blocked (matched '{matched_imm}').",
                    )
                matched_base = hr._match_any_pattern(norm, sec.protected_baseline_paths)
                if matched_base is not None:
                    return _deny(
                        "AT.SHELL.BASELINE_WRITE",
                        f"Shell write/delete targeting protected baseline path '{norm}' is blocked (matched '{matched_base}').",
                    )
        return None

    if event.kind in ("write", "unknown"):
        for raw in event.paths:
            decision = check_target(raw, writes=True)
            if decision is not None:
                return decision
    elif event.kind == "read":
        for raw in event.paths:
            decision = check_target(raw, writes=False)
            if decision is not None:
                return decision

    if event.kind == "exec" and event.command:
        for cmd in hr._expand_shell_commands(event.command, max_depth=3):
            for segment in hr._split_shell_segments(cmd):
                tokens = hr._tokenize_segment(segment)
                head = hr._skip_env_assignments(tokens)
                if head < len(tokens) and hr._normalize_verb(tokens[head]) in _CD_VERBS:
                    args = [t for t in tokens[head + 1 :] if not t.startswith("-")]
                    try:
                        inside = bool(args) and args[0] != "-" and _is_under(_canon(args[0], cwd), wt)
                    except ValueError:
                        inside = False
                    if not inside:
                        return _deny("TURBO.WORKTREE.CD_OUTSIDE", "Changing directory outside this task's worktree is blocked.")
            for raw in hr._extract_all_shell_path_candidates(cmd):
                decision = check_target(raw, writes=False)
                if decision is not None:
                    return decision
            for raw_target, candidates, expanded_from_var, is_mkdir in _iter_resolved_shell_write_targets(cmd, hr):
                concrete = [cand for cand in candidates if cand is not None]
                has_unknown = any(cand is None for cand in candidates)
                for cand in concrete:
                    decision = check_target(cand, writes=True, expanded_from_var=expanded_from_var, is_mkdir=is_mkdir)
                    if decision is not None:
                        return decision
                if has_unknown:
                    return _deny(
                        "TURBO.PATH.UNRESOLVABLE",
                        f"Path '{raw_target}' contains an unresolved shell variable (fail-closed).",
                    )

    decision = hr.evaluate_policy(event, sec, Path(wt))
    if decision.decision == "ask":
        return _deny("TURBO.SHELL.CONFIRM_DENIED", decision.reason + " Nobody is attached to confirm it in an unattended run.")
    if decision.decision == "allow":
        lowered_tool = event.tool_name.strip().lower()
        if lowered_tool.startswith("mcp_") or lowered_tool in _UNATTENDED_MCP_TOOLS:
            return _deny(
                "TURBO.MCP.DISABLED",
                f"MCP tool '{event.tool_name}' is disabled in unattended Turbo runs. Use local files, shell commands, or web search instead.",
            )
    return decision


def _record_denial(log: str | None, decision: Any, parsed: ParsedSessionEvent | None) -> None:
    """Append one JSON line to the task's denial log. Best effort: recording never turns a deny into an allow."""
    if not log:
        return
    try:
        tool = parsed.event.tool_name if parsed is not None else ""
        target = parsed.target if parsed is not None else ""
        entry = {
            "at": time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + "Z",
            "tool": tool,
            "rule_id": decision.rule_id or "TURBO.HOOK.DENY",
            "reason": decision.reason,
            "target": target[:300],
        }
        with open(log, "a", encoding="utf-8", newline="\n") as fh:
            fh.write(json.dumps(entry) + "\n")
    except Exception:
        pass


def run_session_hook(
    agent: str,
    policy_path: str,
    denial_log: str | None,
    stdin_text: str,
) -> Decision:
    """Load the session policy, parse stdin once, evaluate all shared rules, and log denials fail-closed."""
    parsed: ParsedSessionEvent | None = None
    stdin_parsed = False
    try:
        policy = load_session_policy(Path(policy_path))
        stdin_parsed = True
        parsed, boundary = parse_session_event(stdin_text, agent=agent, cwd=policy.worktree)
        if boundary is not None:
            decision = boundary
        else:
            assert parsed is not None
            decision = evaluate_session_event(parsed, policy, agent=agent)
    except PolicyUnavailable as exc:
        decision = _deny("TURBO.POLICY.UNAVAILABLE", f"Turbo's safety policy cannot be loaded ({exc}); blocking (fail-closed).")
    except BaseException as exc:  # noqa: BLE001
        decision = _deny("TURBO.HOOK.ERROR", f"Turbo's safety hook failed ({type(exc).__name__}: {exc}); blocking (fail-closed).")
    if decision.decision != "allow":
        if not stdin_parsed:
            try:
                parsed, _ = parse_session_event(stdin_text, agent=agent, cwd="")
            except Exception:
                parsed = None
        _record_denial(denial_log, decision, parsed)
    return decision


def run_hook(policy_path: str, denial_log: str | None, stdin_text: str) -> tuple[int, str, str]:
    """Returns (exit code, stdout, stderr): 0 with no output to allow, 2 to block. Never raises."""
    decision = run_session_hook("claude", policy_path, denial_log, stdin_text)
    if decision.decision == "allow":
        return 0, "", ""
    out = {
        "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "deny",
            "permissionDecisionReason": decision.reason,
        }
    }
    return 2, json.dumps(out) + "\n", f"[{decision.rule_id}] {decision.reason}\n"


def main(argv: Sequence[str] | None = None) -> int:
    try:
        parser = argparse.ArgumentParser(prog="turbo_hook")
        sub = parser.add_subparsers(dest="cmd", required=True)
        hook = sub.add_parser("hook")
        hook.add_argument("--policy", required=True)
        hook.add_argument("--denial-log", default=None)
        comp = sub.add_parser("compile")
        comp.add_argument("--target", required=True)
        comp.add_argument("--worktree", required=True)
        comp.add_argument("--out", required=True)
        comp.add_argument("--protect", action="append", default=[])
        args = parser.parse_args(argv)
        if args.cmd == "compile":
            _, watched = _compile_session_policy_with_watched(
                target_root=Path(args.target),
                worktree=Path(args.worktree),
                out=Path(args.out),
                protect=[Path(p) for p in args.protect],
            )
            sys.stdout.write(json.dumps({"watched_files": list(watched)}) + "\n")
            return 0
        stdin_text = sys.stdin.buffer.read().decode("utf-8", errors="replace")
        code, out, err = run_hook(args.policy, args.denial_log, stdin_text)
    except SystemExit as argparse_exit:
        return 2 if argparse_exit.code not in (0, None) else 0
    except BaseException as exc:  # noqa: BLE001
        sys.stderr.write(f"turbo_hook: {type(exc).__name__}: {exc}\n")
        return 2
    sys.stdout.write(out)
    sys.stderr.write(err)
    return code


if __name__ == "__main__":
    sys.exit(main())
