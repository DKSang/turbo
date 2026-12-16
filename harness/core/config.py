"""Boundary configuration loader, pure-stdlib YAML subset parser, and policy compiler."""

from __future__ import annotations

import copy
from datetime import date, datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import tempfile
from typing import Any, Sequence

from harness.core.schema import (
    AntiTamperConfig,
    ExceptionRecord,
    HarnessConfig,
    HooksConfig,
    ProjectConfig,
    RiskTiersConfig,
    SchemaValidationError,
    normalize_posix_path,
)

DEFAULT_CONFIG_FILENAMES: tuple[str, ...] = ("harness.yaml", "harness.yml", "harness.json")
DEFAULT_COMPILED_POLICY_REL = Path("harness/.generated/policy.json")

_ADDITIVE_LIST_KEYS: frozenset[str] = frozenset(
    {
        "immutable_paths",
        "protected_baseline_paths",
        "confirm_bash_patterns",
        "deny_bash_patterns",
        "deny_read_write_globs",
        "allow_example_globs",
        "forbid_temp_globs",
        "forbid_patterns",
        "forbid_committed_globs",
        "banned_patterns",
        "extra_rules",
        "ssot_renders",
        "contracts",
        "tier1_globs",
        "tier2_globs",
        "tier3_globs",
        "approved_external_skills",
    }
)

_INT_RE = re.compile(r"^-?(?:0|[1-9][0-9]*)$")
_FLOAT_RE = re.compile(r"^-?(?:0|[1-9][0-9]*)\.[0-9]+(?:[eE][+-]?[0-9]+)?$")
_BLOCK_SCALAR_RE = re.compile(r"^([|>])([-+])?$")


class ConfigError(ValueError):
    """Raised when harness configuration or YAML parsing fails."""


def _can_start_quote(text: str, idx: int) -> bool:
    return idx == 0 or text[idx - 1] in " \t:,[{-"


def _strip_comment(line: str) -> str:
    in_single = False
    in_double = False
    i = 0
    n = len(line)
    while i < n:
        ch = line[i]
        if in_single:
            if ch == "'":
                if i + 1 < n and line[i + 1] == "'":
                    i += 2
                    continue
                in_single = False
        elif in_double:
            if ch == "\\":
                i += 2
                continue
            if ch == '"':
                in_double = False
        else:
            if ch == "'" and _can_start_quote(line, i):
                in_single = True
            elif ch == '"' and _can_start_quote(line, i):
                in_double = True
            elif ch == "#" and (i == 0 or line[i - 1] in (" ", "\t")):
                return line[:i].rstrip()
        i += 1
    return line.rstrip()


def _unescape_double_quoted(raw: str, line_no: int) -> str:
    out: list[str] = []
    i = 0
    n = len(raw)
    escapes = {
        '"': '"',
        "\\": "\\",
        "/": "/",
        "n": "\n",
        "r": "\r",
        "t": "\t",
        "b": "\b",
        "f": "\f",
        "0": "\0",
    }
    while i < n:
        ch = raw[i]
        if ch != "\\":
            out.append(ch)
            i += 1
            continue
        if i + 1 >= n:
            raise ConfigError(f"YAML line {line_no}: trailing backslash in double-quoted string")
        nxt = raw[i + 1]
        if nxt in escapes:
            out.append(escapes[nxt])
            i += 2
        elif nxt in ("u", "U", "x"):
            hex_len = 4 if nxt == "u" else (8 if nxt == "U" else 2)
            hex_slice = raw[i + 2 : i + 2 + hex_len]
            if len(hex_slice) < hex_len:
                raise ConfigError(
                    f"YAML line {line_no}: incomplete \\{nxt} escape in double-quoted string"
                )
            if not all(c in "0123456789abcdefABCDEF" for c in hex_slice):
                raise ConfigError(
                    f"YAML line {line_no}: invalid \\{nxt}{hex_slice} escape in double-quoted string"
                )
            try:
                out.append(chr(int(hex_slice, 16)))
            except (ValueError, OverflowError) as exc:
                raise ConfigError(
                    f"YAML line {line_no}: invalid \\{nxt}{hex_slice} escape in double-quoted string"
                ) from exc
            i += 2 + hex_len
        else:
            out.append("\\" + nxt)
            i += 2
    return "".join(out)


def _parse_scalar(token: str, line_no: int) -> Any:
    s = token.strip()
    if not s or s in {"null", "Null", "NULL", "~"}:
        return None
    if s[0] == "'":
        if len(s) < 2 or s[-1] != "'":
            raise ConfigError(f"YAML line {line_no}: unterminated single-quoted string")
        return s[1:-1].replace("''", "'")
    if s[0] == '"':
        if len(s) < 2 or s[-1] != '"':
            raise ConfigError(f"YAML line {line_no}: unterminated double-quoted string")
        return _unescape_double_quoted(s[1:-1], line_no)
    if s in {"true", "True", "TRUE"}:
        return True
    if s in {"false", "False", "FALSE"}:
        return False
    if _INT_RE.match(s):
        return int(s)
    if _FLOAT_RE.match(s):
        return float(s)
    return s


class _FlowParser:
    """Recursive-descent parser for YAML flow lists `[...]` and flow dicts `{...}`."""

    def __init__(self, text: str, line_no: int) -> None:
        self.text = text
        self.line_no = line_no
        self.pos = 0
        self.length = len(text)

    def _skip_ws(self) -> None:
        while self.pos < self.length and self.text[self.pos] in " \t\r\n":
            self.pos += 1

    def parse(self) -> Any:
        self._skip_ws()
        val = self._parse_value()
        self._skip_ws()
        if self.pos != self.length:
            raise ConfigError(
                f"YAML line {self.line_no}: unexpected trailing text in flow expression: "
                f"{self.text[self.pos:]!r}"
            )
        return val

    def _parse_value(self, stop_chars: str = "") -> Any:
        self._skip_ws()
        if self.pos >= self.length:
            return None
        ch = self.text[self.pos]
        if ch == "[":
            return self._parse_list()
        if ch == "{":
            return self._parse_dict()
        if ch == "'":
            return self._parse_single_quoted()
        if ch == '"':
            return self._parse_double_quoted()
        start = self.pos
        while self.pos < self.length and self.text[self.pos] not in stop_chars:
            self.pos += 1
        return _parse_scalar(self.text[start : self.pos].strip(), self.line_no)

    def _parse_single_quoted(self) -> str:
        self.pos += 1
        chars: list[str] = []
        while self.pos < self.length:
            ch = self.text[self.pos]
            if ch == "'":
                if self.pos + 1 < self.length and self.text[self.pos + 1] == "'":
                    chars.append("'")
                    self.pos += 2
                    continue
                self.pos += 1
                return "".join(chars)
            chars.append(ch)
            self.pos += 1
        raise ConfigError(f"YAML line {self.line_no}: unterminated single-quoted flow string")

    def _parse_double_quoted(self) -> str:
        self.pos += 1
        start = self.pos
        while self.pos < self.length:
            ch = self.text[self.pos]
            if ch == "\\":
                self.pos += 2
                continue
            if ch == '"':
                raw = self.text[start : self.pos]
                self.pos += 1
                return _unescape_double_quoted(raw, self.line_no)
            self.pos += 1
        raise ConfigError(f"YAML line {self.line_no}: unterminated double-quoted flow string")

    def _parse_list(self) -> list[Any]:
        self.pos += 1
        items: list[Any] = []
        while True:
            self._skip_ws()
            if self.pos >= self.length:
                raise ConfigError(f"YAML line {self.line_no}: unclosed flow list '['")
            if self.text[self.pos] == "]":
                self.pos += 1
                return items
            items.append(self._parse_value(stop_chars=",]"))
            self._skip_ws()
            if self.pos < self.length and self.text[self.pos] == ",":
                self.pos += 1
                continue
            if self.pos < self.length and self.text[self.pos] == "]":
                self.pos += 1
                return items
            raise ConfigError(f"YAML line {self.line_no}: expected ',' or ']' in flow list")

    def _parse_dict(self) -> dict[str, Any]:
        self.pos += 1
        mapping: dict[str, Any] = {}
        while True:
            self._skip_ws()
            if self.pos >= self.length:
                raise ConfigError(f"YAML line {self.line_no}: unclosed flow mapping '{{'")
            if self.text[self.pos] == "}":
                self.pos += 1
                return mapping
            key = self._parse_flow_key()
            self._skip_ws()
            if self.pos >= self.length or self.text[self.pos] != ":":
                raise ConfigError(f"YAML line {self.line_no}: expected ':' after flow mapping key")
            self.pos += 1
            val = self._parse_value(stop_chars=",}")
            mapping[str(key)] = val
            self._skip_ws()
            if self.pos < self.length and self.text[self.pos] == ",":
                self.pos += 1
                continue
            if self.pos < self.length and self.text[self.pos] == "}":
                self.pos += 1
                return mapping
            raise ConfigError(f"YAML line {self.line_no}: expected ',' or '}}' in flow mapping")

    def _parse_flow_key(self) -> str:
        self._skip_ws()
        ch = self.text[self.pos]
        if ch == "'":
            return self._parse_single_quoted()
        if ch == '"':
            return self._parse_double_quoted()
        start = self.pos
        while self.pos < self.length and self.text[self.pos] not in ":,}":
            self.pos += 1
        key = self.text[start : self.pos].strip()
        if not key:
            raise ConfigError(f"YAML line {self.line_no}: empty key in flow mapping")
        return key


def _flow_brackets_balanced(text: str) -> bool:
    depth = 0
    in_single = False
    in_double = False
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if in_single:
            if ch == "'":
                if i + 1 < n and text[i + 1] == "'":
                    i += 2
                    continue
                in_single = False
        elif in_double:
            if ch == "\\":
                i += 2
                continue
            if ch == '"':
                in_double = False
        else:
            if ch == "'" and _can_start_quote(text, i):
                in_single = True
            elif ch == '"' and _can_start_quote(text, i):
                in_double = True
            elif ch in "[{":
                depth += 1
            elif ch in "]}":
                depth -= 1
        i += 1
    return depth <= 0 and not in_single and not in_double


def _split_mapping_entry(content: str, line_no: int) -> tuple[str, str] | None:
    """Split `key: value` outside quotes/flow brackets; returns None if not a mapping entry."""
    in_single = False
    in_double = False
    depth = 0
    i = 0
    n = len(content)
    while i < n:
        ch = content[i]
        if in_single:
            if ch == "'":
                if i + 1 < n and content[i + 1] == "'":
                    i += 2
                    continue
                in_single = False
        elif in_double:
            if ch == "\\":
                i += 2
                continue
            if ch == '"':
                in_double = False
        else:
            if ch == "'" and _can_start_quote(content, i):
                in_single = True
            elif ch == '"' and _can_start_quote(content, i):
                in_double = True
            elif ch in "[{":
                depth += 1
            elif ch in "]}":
                depth = max(0, depth - 1)
            elif ch == ":" and depth == 0:
                if i + 1 == n or content[i + 1] in (" ", "\t"):
                    raw_key = content[:i].strip()
                    if not raw_key:
                        return None
                    key = str(_parse_scalar(raw_key, line_no))
                    val = content[i + 1 :].strip()
                    return key, val
        i += 1
    return None


def _is_seq_marker(content: str) -> bool:
    return content == "-" or content.startswith("- ") or content.startswith("-\t")


class _YamlParser:
    """Pure-stdlib indentation-aware YAML subset parser."""

    def __init__(self, text: str) -> None:
        self.lines = text.splitlines()
        self.n = len(self.lines)
        self.idx = 0

    def _peek_significant(self) -> tuple[int, int, str] | None:
        j = self.idx
        while j < self.n:
            stripped = _strip_comment(self.lines[j])
            content = stripped.lstrip(" ")
            if not content or content in ("---", "..."):
                j += 1
                continue
            if "\t" in stripped[: len(stripped) - len(content)]:
                raise ConfigError(f"YAML line {j + 1}: tab indentation is not supported")
            indent = len(stripped) - len(content)
            return j, indent, content
        return None

    def parse(self) -> Any:
        nxt = self._peek_significant()
        if nxt is None:
            return None
        line_idx, indent, content = nxt
        self.idx = line_idx
        if _is_seq_marker(content):
            return self._parse_sequence(indent)
        if _split_mapping_entry(content, line_idx + 1) is not None:
            return self._parse_mapping(indent)
        return self._parse_inline_value(content, line_idx + 1, indent)

    def _parse_block_scalar(self, style: str, chomp: str, parent_indent: int) -> str:
        self.idx += 1
        collected: list[str] = []
        block_indent: int | None = None

        while self.idx < self.n:
            raw = self.lines[self.idx]
            if not raw.strip():
                collected.append("")
                self.idx += 1
                continue
            indent = len(raw) - len(raw.lstrip(" "))
            if block_indent is None:
                if indent <= parent_indent:
                    break
                block_indent = indent
            elif indent < block_indent:
                break
            collected.append(raw[block_indent:])
            self.idx += 1

        trailing_blanks = 0
        while collected and collected[-1] == "":
            collected.pop()
            trailing_blanks += 1

        if style == ">":
            folded_lines: list[str] = []
            for idx_line, piece in enumerate(collected):
                if idx_line == 0:
                    folded_lines.append(piece)
                elif piece == "" or collected[idx_line - 1] == "":
                    folded_lines.append("\n" + piece)
                else:
                    folded_lines.append(" " + piece)
            body = "".join(folded_lines)
        else:
            body = "\n".join(collected)

        if chomp == "-":
            return body
        if chomp == "+":
            return body + "\n" * (trailing_blanks + (1 if body else 0))
        return (body + "\n") if body else ""

    def _parse_inline_value(self, raw_val: str, line_no: int, parent_indent: int) -> Any:
        block_match = _BLOCK_SCALAR_RE.match(raw_val)
        if block_match:
            return self._parse_block_scalar(
                block_match.group(1),
                block_match.group(2) or "",
                parent_indent,
            )

        if raw_val.startswith(("[", "{")):
            combined = raw_val
            self.idx += 1
            while not _flow_brackets_balanced(combined):
                if self.idx >= self.n:
                    raise ConfigError(f"YAML line {line_no}: unclosed flow collection")
                nxt = _strip_comment(self.lines[self.idx]).strip()
                self.idx += 1
                if nxt:
                    combined += " " + nxt
            return _FlowParser(combined, line_no).parse()

        self.idx += 1
        return _parse_scalar(raw_val, line_no)

    def _parse_nested_for_key(self, parent_indent: int) -> Any:
        nxt = self._peek_significant()
        if nxt is None:
            return None
        next_idx, next_indent, next_content = nxt
        if next_indent == parent_indent and _is_seq_marker(next_content):
            self.idx = next_idx
            return self._parse_sequence(next_indent)
        if next_indent > parent_indent:
            self.idx = next_idx
            if _is_seq_marker(next_content):
                return self._parse_sequence(next_indent)
            if _split_mapping_entry(next_content, next_idx + 1) is not None:
                return self._parse_mapping(next_indent)
            return self._parse_inline_value(next_content, next_idx + 1, next_indent)
        return None

    def _parse_mapping(self, base_indent: int, initial: dict[str, Any] | None = None) -> dict[str, Any]:
        result: dict[str, Any] = {} if initial is None else initial
        while True:
            nxt = self._peek_significant()
            if nxt is None:
                break
            line_idx, indent, content = nxt
            if indent < base_indent:
                break
            if indent > base_indent:
                raise ConfigError(
                    f"YAML line {line_idx + 1}: unexpected indentation {indent} "
                    f"(expected {base_indent})"
                )
            if _is_seq_marker(content):
                break
            entry = _split_mapping_entry(content, line_idx + 1)
            if entry is None:
                raise ConfigError(f"YAML line {line_idx + 1}: expected mapping 'key: value'")
            key, val_str = entry
            self.idx = line_idx
            if val_str == "":
                self.idx += 1
                result[key] = self._parse_nested_for_key(base_indent)
            else:
                result[key] = self._parse_inline_value(val_str, line_idx + 1, base_indent)
        return result

    def _parse_sequence(self, base_indent: int) -> list[Any]:
        items: list[Any] = []
        while True:
            nxt = self._peek_significant()
            if nxt is None:
                break
            line_idx, indent, content = nxt
            if indent < base_indent:
                break
            if indent > base_indent:
                raise ConfigError(
                    f"YAML line {line_idx + 1}: unexpected sequence indentation {indent} "
                    f"(expected {base_indent})"
                )
            if not _is_seq_marker(content):
                break

            self.idx = line_idx
            if content == "-":
                self.idx += 1
                items.append(self._parse_nested_for_key(base_indent))
                continue

            after_dash = content[1:]
            stripped_rest = after_dash.lstrip(" ")
            rest_indent = indent + 1 + (len(after_dash) - len(stripped_rest))

            if _is_seq_marker(stripped_rest):
                nested_item = self._parse_inline_sequence_item(stripped_rest, rest_indent, line_idx)
                items.append(nested_item)
                continue

            entry = _split_mapping_entry(stripped_rest, line_idx + 1)
            if entry is not None:
                key, val_str = entry
                mapping: dict[str, Any] = {}
                if val_str == "":
                    self.idx += 1
                    mapping[key] = self._parse_nested_for_key(rest_indent)
                else:
                    mapping[key] = self._parse_inline_value(val_str, line_idx + 1, rest_indent)
                items.append(self._parse_mapping(rest_indent, initial=mapping))
            else:
                items.append(self._parse_inline_value(stripped_rest, line_idx + 1, indent))
        return items

    def _parse_inline_sequence_item(self, content: str, col: int, line_idx: int) -> list[Any]:
        rest = content[1:].lstrip(" ")
        self.idx = line_idx
        first = self._parse_inline_value(rest, line_idx + 1, col)
        tail = self._parse_sequence(col)
        return [first, *tail]


def parse_yaml_stdlib(text: str) -> Any:
    """Parse a YAML subset document using pure Python stdlib (zero third-party deps)."""
    if text.startswith("\ufeff"):
        text = text[1:]
    return _YamlParser(text).parse()


def load_structured_file(path: Path, *, force_stdlib_yaml: bool = False) -> dict[str, Any]:
    """Load a YAML or JSON config file into a dict at the boundary."""
    if not path.is_file():
        raise ConfigError(f"Configuration file not found: {path}")

    raw_text = path.read_text(encoding="utf-8-sig")
    suffix = path.suffix.lower()

    if suffix == ".json":
        try:
            loaded = json.loads(raw_text)
        except json.JSONDecodeError as exc:
            raise ConfigError(f"Invalid JSON in {path}: {exc}") from exc
    else:
        loaded = _load_yaml_text(raw_text, path, force_stdlib_yaml=force_stdlib_yaml)

    if loaded is None:
        return {}
    if not isinstance(loaded, dict):
        raise ConfigError(f"Expected top-level mapping in {path}, got {type(loaded).__name__}")
    return loaded


def _load_yaml_text(text: str, path: Path, *, force_stdlib_yaml: bool) -> Any:
    if not force_stdlib_yaml:
        _yaml: Any = None
        try:
            import yaml  # type: ignore[import-untyped]

            _yaml = yaml
        except ImportError:
            _yaml = None
        if _yaml is not None:
            try:
                return _yaml.safe_load(text)
            except Exception as exc:
                raise ConfigError(f"Invalid YAML in {path}: {exc}") from exc

    return parse_yaml_stdlib(text)


def _merge_lists(key: str, base_list: list[Any], override_list: list[Any]) -> list[Any]:
    if key not in _ADDITIVE_LIST_KEYS:
        return copy.deepcopy(override_list)

    merged: list[Any] = copy.deepcopy(base_list)
    dict_index_by_id: dict[str, int] = {}
    for idx, item in enumerate(merged):
        if isinstance(item, dict) and isinstance(item.get("id"), str):
            dict_index_by_id[item["id"]] = idx

    for item in override_list:
        if isinstance(item, dict) and isinstance(item.get("id"), str):
            item_id = item["id"]
            if item_id in dict_index_by_id:
                existing_idx = dict_index_by_id[item_id]
                merged[existing_idx] = deep_merge_config(merged[existing_idx], item)
            else:
                dict_index_by_id[item_id] = len(merged)
                merged.append(copy.deepcopy(item))
        elif item not in merged:
            merged.append(copy.deepcopy(item))
    return merged


def deep_merge_config(base: dict[str, Any], override: dict[str, Any]) -> dict[str, Any]:
    """Deterministically deep-merge profile config with project overrides."""
    merged: dict[str, Any] = copy.deepcopy(base)
    for key, val in override.items():
        if key in merged and isinstance(merged[key], dict) and isinstance(val, dict):
            merged[key] = deep_merge_config(merged[key], val)
        elif key in merged and isinstance(merged[key], list) and isinstance(val, list):
            merged[key] = _merge_lists(key, merged[key], val)
        else:
            merged[key] = copy.deepcopy(val)
    return merged


def _config_hash_key(resolved: Path, repo_root: Path) -> str:
    """Stable per-file key; engine-bundled profiles hash as if they sat in the repo's harness/profiles/."""
    root = Path(repo_root).resolve()
    if not resolved.is_relative_to(root) and resolved.is_relative_to(BUNDLED_PROFILES_DIR):
        return _LEGACY_PROFILE_PREFIX + resolved.relative_to(BUNDLED_PROFILES_DIR).as_posix()
    return normalize_posix_path(resolved, repo_root)


def compute_config_hash(source_files: Sequence[Path], repo_root: Path) -> str:
    """Compute a deterministic SHA-256 across all resolved config source files."""
    hasher = hashlib.sha256()
    seen: set[Path] = set()
    ordered: list[tuple[str, Path]] = []
    for path in source_files:
        resolved = path.resolve()
        if resolved in seen or not resolved.is_file():
            continue
        seen.add(resolved)
        ordered.append((_config_hash_key(resolved, repo_root), resolved))
    ordered.sort(key=lambda pair: pair[0])

    for rel, full in ordered:
        hasher.update(rel.encode("utf-8"))
        hasher.update(b"\0")
        hasher.update(full.read_bytes())
        hasher.update(b"\0")
    return hasher.hexdigest()


def compute_layers_policy_hash(
    layer_configs: Sequence[tuple[str, HarnessConfig]],
    *,
    today: str | None = None,
) -> str:
    """Compute a deterministic SHA-256 of the resolved effective guardrail layer configurations."""
    if today is not None:
        try:
            date.fromisoformat(today)
        except ValueError as exc:
            raise ConfigError(f"Invalid --today date (expected YYYY-MM-DD): {today!r}") from exc
    has_exceptions = any(bool(cfg.exceptions) for _, cfg in layer_configs)
    payload: dict[str, Any] = {
        "schema_version": 1,
        "layers": [
            {"layer": layer_name, "config": cfg.to_dict()}
            for layer_name, cfg in layer_configs
        ],
    }
    if has_exceptions:
        payload["utc_today"] = (
            today if today is not None else datetime.now(timezone.utc).date().isoformat()
        )
    canonical = json.dumps(
        payload,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
    ).encode("utf-8")
    return hashlib.sha256(canonical).hexdigest()


def load_exceptions(
    path: Path,
    *,
    force_stdlib_yaml: bool = False,
) -> tuple[ExceptionRecord, ...]:
    """Load and validate ExceptionRecord entries from exceptions.yaml."""
    if not path.is_file():
        return ()
    data = load_structured_file(path, force_stdlib_yaml=force_stdlib_yaml)
    raw_items = data.get("exceptions", [])
    if raw_items is None:
        return ()
    if not isinstance(raw_items, list):
        raise ConfigError(f"Expected list under 'exceptions' in {path}")
    records: list[ExceptionRecord] = []
    for idx, entry in enumerate(raw_items):
        if not isinstance(entry, dict):
            raise ConfigError(f"Expected mapping at exceptions[{idx}] in {path}")
        try:
            records.append(
                ExceptionRecord(
                    id=entry["id"],
                    rule_id=entry["rule_id"],
                    path_glob=entry["path_glob"],
                    owner=entry["owner"],
                    reason=entry["reason"],
                    ticket=entry["ticket"],
                    expires_on=str(entry["expires_on"]),
                )
            )
        except (KeyError, TypeError, SchemaValidationError) as exc:
            raise ConfigError(f"Invalid exception record at {path}[{idx}]: {exc}") from exc
    return tuple(records)


def resolve_config_path(repo_root: Path, config_path: Path | None = None) -> Path:
    """Locate harness.yaml / harness.yml / harness.json under repo_root."""
    if config_path is not None:
        candidate = config_path if config_path.is_absolute() else repo_root / config_path
        if not candidate.is_file():
            raise ConfigError(f"Explicit config file not found: {candidate}")
        return candidate.resolve()

    for name in DEFAULT_CONFIG_FILENAMES:
        candidate = repo_root / name
        if candidate.is_file():
            return candidate.resolve()
    raise ConfigError(
        f"No harness config found in {repo_root} (expected one of {', '.join(DEFAULT_CONFIG_FILENAMES)})"
    )


BUNDLED_PROFILES_DIR = Path(__file__).resolve().parents[1] / "profiles"
_BUILTIN_PREFIX = "builtin:"
_LEGACY_PROFILE_PREFIX = "harness/profiles/"


def _resolve_extended_profile(rel_profile: str, repo_root: Path) -> Path | None:
    """Resolve one `extends` entry.

    `builtin:<name>` names a profile bundled with this engine. Any other entry is a path relative
    to the repo root, as before; when that file is absent and the entry is the legacy
    `harness/profiles/<name>.yaml` spelling, the engine's bundled profile is used, so a repo that
    keeps only its configuration (not a copy of the engine) still resolves its `extends`.
    """
    if rel_profile.startswith(_BUILTIN_PREFIX):
        name = rel_profile[len(_BUILTIN_PREFIX) :]
        bundled = (BUNDLED_PROFILES_DIR / f"{name}.yaml").resolve()
        valid_name = bool(name) and "/" not in name and "\\" not in name and ".." not in name
        return bundled if valid_name and bundled.is_file() else None
    local = (repo_root / rel_profile).resolve()
    if local.is_file():
        return local
    normalized = rel_profile.replace("\\", "/")
    if normalized.startswith(_LEGACY_PROFILE_PREFIX):
        tail = normalized[len(_LEGACY_PROFILE_PREFIX) :]
        bundled = (BUNDLED_PROFILES_DIR / tail).resolve()
        if "/" not in tail and ".." not in tail and bundled.is_file():
            return bundled
    return None


def _load_with_extends(
    path: Path,
    repo_root: Path,
    visited: set[Path],
    loaded_files: list[Path],
    *,
    force_stdlib_yaml: bool,
) -> dict[str, Any]:
    resolved = path.resolve()
    if resolved in visited:
        raise ConfigError(f"Cyclic 'extends' reference detected at {resolved}")
    visited.add(resolved)

    current = load_structured_file(resolved, force_stdlib_yaml=force_stdlib_yaml)
    loaded_files.append(resolved)

    extends_raw = current.get("extends", [])
    if extends_raw is None:
        extends_raw = []
    if not isinstance(extends_raw, list) or not all(isinstance(x, str) for x in extends_raw):
        raise ConfigError(f"'extends' in {resolved} must be a list of relative file paths")

    merged: dict[str, Any] = {}
    for rel_profile in extends_raw:
        profile_path = _resolve_extended_profile(rel_profile, repo_root)
        if profile_path is None:
            raise ConfigError(
                f"Extended profile not found: {rel_profile!r} (referenced by {resolved})"
            )
        parent_data = _load_with_extends(
            profile_path,
            repo_root,
            visited,
            loaded_files,
            force_stdlib_yaml=force_stdlib_yaml,
        )
        merged = deep_merge_config(merged, parent_data)

    merged = deep_merge_config(merged, current)
    visited.remove(resolved)
    return merged


def _dict_section(data: dict[str, Any], key: str) -> dict[str, Any]:
    val = data.get(key)
    if val is None:
        return {}
    if not isinstance(val, dict):
        raise ConfigError(f"Expected mapping for top-level section {key!r}")
    return val


def _as_str_tuple(raw_val: Any, field_name: str) -> tuple[str, ...]:
    if raw_val is None:
        return ()
    if isinstance(raw_val, (str, bytes)) or not isinstance(raw_val, (list, tuple)):
        raise ConfigError(
            f"Expected list of strings for {field_name!r}, got {type(raw_val).__name__}"
        )
    out: list[str] = []
    for idx, item in enumerate(raw_val):
        if not isinstance(item, str):
            raise ConfigError(
                f"Expected string at {field_name}[{idx}], got {type(item).__name__}"
            )
        out.append(item)
    return tuple(out)


def load_config(
    repo_root: Path,
    config_path: Path | None = None,
    *,
    force_stdlib_yaml: bool = False,
    config_root: Path | None = None,
) -> HarnessConfig:
    """Parse, merge profiles, validate, and return a typed HarnessConfig.

    `config_root` is where the configuration's own files (`extends` entries, the exceptions file)
    are resolved; it defaults to the repo root. Turbo points it at the target repo's main checkout
    while `repo_root` is a task worktree the agent can edit.
    """
    root = Path(repo_root).resolve()
    cfg_root = Path(config_root).resolve() if config_root is not None else root
    main_path = resolve_config_path(cfg_root if config_root is not None else root, config_path)

    loaded_files: list[Path] = []
    merged = _load_with_extends(
        main_path,
        cfg_root,
        set(),
        loaded_files,
        force_stdlib_yaml=force_stdlib_yaml,
    )

    schema_version = merged.get("schema_version")
    if isinstance(schema_version, bool) or not isinstance(schema_version, int):
        raise ConfigError(f"Missing or non-integer 'schema_version' in {main_path}")

    project_raw = _dict_section(merged, "project")
    project_name = project_raw.get("name")
    if not isinstance(project_name, str) or not project_name.strip():
        raise ConfigError(f"Missing required 'project.name' in {main_path}")

    anti_raw = _dict_section(merged, "anti_tamper")
    tiers_raw = _dict_section(merged, "risk_tiers")
    hooks_raw = _dict_section(merged, "hooks")
    layer4_raw = _dict_section(merged, "layer4_prose")

    exceptions_rel = layer4_raw.get("exceptions_file", "harness/project/exceptions.yaml")
    exceptions_path = (cfg_root / exceptions_rel).resolve() if isinstance(exceptions_rel, str) else None
    exceptions: tuple[ExceptionRecord, ...] = ()
    if exceptions_path is not None and exceptions_path.is_file():
        exceptions = load_exceptions(exceptions_path, force_stdlib_yaml=force_stdlib_yaml)
        loaded_files.append(exceptions_path)

    source_sha = compute_config_hash(loaded_files, cfg_root)
    watched_candidates = list(loaded_files)
    if exceptions_path is not None:
        watched_candidates.append(exceptions_path)
    watched_files = tuple(sorted({str(p.resolve()) for p in watched_candidates}))

    ci_provider = hooks_raw.get("ci_provider", "github")
    if not isinstance(ci_provider, str) or not ci_provider.strip():
        raise ConfigError(f"Expected non-empty string for 'hooks.ci_provider' in {main_path}")

    raw_desc = project_raw.get("description")
    raw_base_branch = project_raw.get("default_base_branch")

    try:
        return HarnessConfig(
            schema_version=schema_version,
            project=ProjectConfig(
                name=project_name,
                description="" if raw_desc is None else str(raw_desc),
                default_base_branch="main" if raw_base_branch is None else str(raw_base_branch),
            ),
            extends=_as_str_tuple(merged.get("extends"), "extends"),
            layer1_arch=_dict_section(merged, "layer1_arch"),
            layer2_static=_dict_section(merged, "layer2_static"),
            layer3_verify=_dict_section(merged, "layer3_verify"),
            layer4_prose=layer4_raw,
            anti_tamper=AntiTamperConfig(
                immutable_paths=_as_str_tuple(
                    anti_raw.get("immutable_paths"), "anti_tamper.immutable_paths"
                ),
                protected_baseline_paths=_as_str_tuple(
                    anti_raw.get("protected_baseline_paths"),
                    "anti_tamper.protected_baseline_paths",
                ),
                confirm_bash_patterns=_as_str_tuple(
                    anti_raw.get("confirm_bash_patterns"), "anti_tamper.confirm_bash_patterns"
                ),
                deny_bash_patterns=_as_str_tuple(
                    anti_raw.get("deny_bash_patterns"), "anti_tamper.deny_bash_patterns"
                ),
            ),
            risk_tiers=RiskTiersConfig(
                tier1_globs=_as_str_tuple(tiers_raw.get("tier1_globs"), "risk_tiers.tier1_globs"),
                tier2_globs=_as_str_tuple(tiers_raw.get("tier2_globs"), "risk_tiers.tier2_globs"),
                tier3_globs=_as_str_tuple(tiers_raw.get("tier3_globs"), "risk_tiers.tier3_globs"),
            ),
            hooks=HooksConfig(
                targets=_as_str_tuple(hooks_raw.get("targets"), "hooks.targets"),
                ci_provider=ci_provider,
            ),
            exceptions=exceptions,
            source_path=normalize_posix_path(main_path, cfg_root),
            source_sha256=source_sha,
            raw=merged,
            watched_files=watched_files,
        )
    except SchemaValidationError as exc:
        raise ConfigError(f"Schema validation failed for {main_path}: {exc}") from exc


def build_compiled_policy_payload(config: HarnessConfig) -> dict[str, Any]:
    """Build the minimal pure-JSON policy dictionary consumed by fast-path hooks."""
    return {
        "schema_version": config.schema_version,
        "compiled_by": "harness.core.config",
        "source_path": config.source_path,
        "source_sha256": config.source_sha256,
        "project": config.project.to_dict(),
        "anti_tamper": config.anti_tamper.to_dict(),
        "secrets_hygiene": copy.deepcopy(config.layer2_static.get("secrets_hygiene", {})),
        "risk_tiers": config.risk_tiers.to_dict(),
        "hooks": config.hooks.to_dict(),
        "exceptions": [exc.to_dict() for exc in config.exceptions],
    }


def compile_policy_json(config: HarnessConfig, out_path: Path) -> Path:
    """Atomically write a SHA-256-tagged pure-JSON policy cache for fast-path hooks."""
    target = Path(out_path).resolve()
    target.parent.mkdir(parents=True, exist_ok=True)
    payload = build_compiled_policy_payload(config)
    encoded = json.dumps(payload, indent=2, sort_keys=True, ensure_ascii=False) + "\n"

    fd, tmp_name = tempfile.mkstemp(
        prefix=f".{target.name}.",
        suffix=".tmp",
        dir=str(target.parent),
    )
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(encoded)
        os.replace(tmp_path, target)
    except Exception:
        if tmp_path.exists():
            tmp_path.unlink(missing_ok=True)
        raise
    return target


def load_compiled_policy(
    out_path: Path,
    *,
    expected_sha256: str | None = None,
) -> dict[str, Any] | None:
    """Load a compiled policy.json with pure stdlib json; return None if missing or stale."""
    target = Path(out_path)
    if not target.is_file():
        return None
    try:
        payload = json.loads(target.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(payload, dict):
        return None
    if expected_sha256 is not None and payload.get("source_sha256") != expected_sha256:
        return None
    return payload
