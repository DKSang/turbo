"""Layer 2 offline Fabric BI static adapter (TMDL, PBIR, DAX, NAMEOF, bookmarks, doc symbols)."""

from __future__ import annotations

import importlib
import json
import os
import re
import shutil
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Literal, Sequence

from harness.core.layer2_static.adapters.base import enabled_layer2_section
from harness.core.schema import (
    DEFAULT_IGNORED_DIRS,
    CheckContext,
    FileScope,
    Finding,
    HarnessConfig,
    Layer,
    RiskTier,
    Scope,
    Severity,
    match_glob,
    normalize_posix_path,
)

DEFAULT_MODEL_ROOTS: tuple[str, ...] = ("models", "semantic_models", "fabric-items")
DEFAULT_DOC_SYMBOL_PATHS: tuple[str, ...] = ("docs/design/*.md",)
DEFAULT_DATE_OR_BRIDGE_REGEX = r"(?i)(calendar|date|bridge|dim_date|dimdate)"
DEFAULT_EXTERNAL_TOOLS: tuple[str, ...] = ("pbiplint", "ripbi", "te")
DEFAULT_EXTERNAL_TOOL_TIMEOUT_SEC = 30

_DECIMAL_TYPES: frozenset[str] = frozenset({"decimal", "currency"})
_IDENT_CHARS = r"A-Za-z0-9_\u3000-\u9FFF\uFF00-\uFFEF"
_IDENT_START = r"A-Za-z_\u3000-\u9FFF\uFF00-\uFFEF"
_QUOTED_OR_BARE_TABLE = rf"(?:'((?:[^']|'')+)'|([{_IDENT_START}][{_IDENT_CHARS}]*))"

_NAMEOF_RE = re.compile(
    rf"\bNAMEOF\s*\(\s*{_QUOTED_OR_BARE_TABLE}?\s*\[((?:[^\]]|\]\])+)\]\s*\)",
    re.IGNORECASE,
)
_AVERAGE_COL_RE = re.compile(
    rf"\bAVERAGE\s*\(\s*{_QUOTED_OR_BARE_TABLE}?\s*\[((?:[^\]]|\]\])+)\]\s*\)",
    re.IGNORECASE,
)
_TREATAS_RE = re.compile(r"\bTREATAS\s*\(", re.IGNORECASE)
_ISCROSSFILTERED_RE = re.compile(
    rf"\bISCROSSFILTERED\s*\(\s*{_QUOTED_OR_BARE_TABLE}(?:\s*\[(?:[^\]]|\]\])+\])?\s*\)",
    re.IGNORECASE,
)
_M_CURRENCY_COL_RE = re.compile(
    r'\{\s*"([^"]+)"\s*,\s*Currency\.Type\s*\}',
    re.IGNORECASE,
)
_LINGUISTIC_JSON_RE = re.compile(
    r"linguisticMetadata\s*=\s*(\{.*\})\s*contentType\s*:",
    re.DOTALL,
)
_DOC_QUALIFIED_RE = re.compile(
    rf"(?<![\.\u2026\*])(?:'([^'\n]+)'|(?<![{_IDENT_CHARS}])([{_IDENT_START}][{_IDENT_CHARS}]*))\[([^\[\]\n\"'`,:;=<>]+)\]"
)
_DOC_BACKTICK_MEASURE_RE = re.compile(
    r"`\[([^\[\]\n\"'`,:;=<>@]+)\]`"
)
_DOC_DAX_MEASURE_RE = re.compile(
    r"(?:^|[\s(,=+\-*/])\[([^\[\]\n\"'`,:;=<>@]+)\](?!\s*[\(\[])"
)
_FENCE_OPEN_RE = re.compile(r"^\s*(`{3,}|~{3,})\s*([A-Za-z0-9_+-]*)")
_DOC_IGNORED_TAG_RE = re.compile(
    r"^(?:[LlCc]\d+(?:[-–]\d+)?|[Ee]-\d+|[Vv]\d+(?:[.\-_A-Za-z0-9]*)?)$"
)
_LOWER_ASCII_IDENT_RE = re.compile(r"^[a-z][a-z0-9_]*$")

_DOC_IGNORED_TABLES: frozenset[str] = frozenset(
    {
        "list",
        "dict",
        "tuple",
        "set",
        "frozenset",
        "sequence",
        "mapping",
        "optional",
        "union",
        "callable",
        "iterable",
        "literal",
        "type",
        "any",
        "int",
        "str",
        "float",
        "bool",
        "table",
        "old",
        "new",
        "t",
        "ignore",
    }
)
_DOC_IGNORED_BRACKET_TOKENS: frozenset[str] = frozenset(
    {
        "x",
        "estimate",
        "cited",
        "todo",
        "tbd",
        "wip",
        "info",
        "warn",
        "warning",
        "error",
        "debug",
        "note",
        "waived",
        "pass",
        "fail",
        "ok",
        "column",
        "measure",
        "name",
        "col",
        "c",
        "n/a",
        "na",
        "none",
        "null",
    }
)
_DAX_FENCE_LANGS: frozenset[str] = frozenset({"dax", "tmdl"})
_NON_BI_FENCE_LANGS: frozenset[str] = frozenset(
    {
        "sql",
        "tsql",
        "m",
        "powerquery",
        "pq",
        "python",
        "py",
        "json",
        "yaml",
        "yml",
        "bash",
        "sh",
        "shell",
        "powershell",
        "ps1",
        "text",
        "txt",
        "md",
        "markdown",
        "diff",
        "log",
        "mermaid",
        "js",
        "javascript",
        "ts",
        "typescript",
        "html",
        "css",
        "toml",
        "ini",
        "xml",
        "csv",
        "console",
    }
)


@dataclass(frozen=True)
class FabricBiConfig:
    """Validated boundary configuration for Layer 2 Fabric BI checks."""

    enabled: bool = True
    model_roots: tuple[str, ...] = DEFAULT_MODEL_ROOTS
    dax_checks_enabled: bool = True
    nameof_checks_enabled: bool = True
    bookmark_checks_enabled: bool = True
    culture_qa_checks_enabled: bool = True
    doc_symbol_checks_enabled: bool = True
    doc_symbol_paths: tuple[str, ...] = DEFAULT_DOC_SYMBOL_PATHS
    doc_symbol_target_model: str | None = None
    doc_symbol_targets: tuple[tuple[str, str], ...] = ()
    doc_symbol_measure_regex: str | None = None
    date_or_bridge_table_regex: str = DEFAULT_DATE_OR_BRIDGE_REGEX
    treatas_allow_tables: tuple[str, ...] = ()
    emit_parser_warnings: bool = False
    external_tools_enabled: bool = True
    external_tools: tuple[str, ...] = DEFAULT_EXTERNAL_TOOLS
    external_tool_timeout_sec: int = DEFAULT_EXTERNAL_TOOL_TIMEOUT_SEC


@dataclass(frozen=True)
class _FabricAnalyzerModules:
    tmdl: Any
    pbir: Any
    field_parameters: Any
    resolver: Any


@dataclass(frozen=True)
class _CasefoldedInventory:
    """Case-insensitive lookup tables over a parsed semantic-model inventory."""

    tables: dict[str, str]
    columns: dict[tuple[str, str], tuple[str, str]]
    measures_by_table: dict[tuple[str, str], tuple[str, str]]
    measures_by_name: dict[str, tuple[str, ...]]
    columns_by_name: dict[str, tuple[str, ...]]

    @classmethod
    def build(cls, inventory: Any) -> _CasefoldedInventory:
        tables: dict[str, str] = {}
        columns: dict[tuple[str, str], tuple[str, str]] = {}
        measures_by_table: dict[tuple[str, str], tuple[str, str]] = {}
        measures_by_name_lists: dict[str, list[str]] = {}
        columns_by_name_lists: dict[str, list[str]] = {}

        for table in inventory.tables:
            t_cf = table.name.casefold()
            tables.setdefault(t_cf, table.name)
            for col in table.columns:
                c_cf = col.name.casefold()
                columns.setdefault((t_cf, c_cf), (table.name, col.name))
                columns_by_name_lists.setdefault(c_cf, []).append(table.name)
            for meas in table.measures:
                m_cf = meas.name.casefold()
                measures_by_table.setdefault((t_cf, m_cf), (table.name, meas.name))
                measures_by_name_lists.setdefault(m_cf, []).append(table.name)

        return cls(
            tables=tables,
            columns=columns,
            measures_by_table=measures_by_table,
            measures_by_name={k: tuple(v) for k, v in measures_by_name_lists.items()},
            columns_by_name={k: tuple(v) for k, v in columns_by_name_lists.items()},
        )


@dataclass(frozen=True)
class CultureQaBinding:
    """Single Q&A linguisticMetadata binding targeting a live model measure."""

    culture: str
    source_path: str
    entity_key: str
    conceptual_entity: str
    conceptual_property: str
    aliased: bool
    line: int | None


@dataclass(frozen=True)
class DocSymbolHit:
    """One BI symbol reference found in a governed design document."""

    symbol: str
    kind: Literal["qualified", "measure"]
    table: str | None
    name: str
    line: int
    present: bool
    resolved_kind: str | None


@dataclass(frozen=True)
class DocSymbolProbeResult:
    """Factual presence summary comparing design-doc BI symbols against a model."""

    doc_path: str
    model_root: str
    present: tuple[DocSymbolHit, ...]
    absent: tuple[DocSymbolHit, ...]

    def summary(self) -> dict[str, Any]:
        return {
            "doc_path": self.doc_path,
            "model_root": self.model_root,
            "present_count": len(self.present),
            "absent_count": len(self.absent),
            "present_symbols": [hit.symbol for hit in self.present],
            "absent_symbols": [hit.symbol for hit in self.absent],
        }


def _to_str_tuple(raw: Any, default: tuple[str, ...]) -> tuple[str, ...]:
    if raw is None:
        return default
    if isinstance(raw, (list, tuple)):
        return tuple(str(item) for item in raw if isinstance(item, str) and item.strip())
    return default


def _to_bool(raw: Any, default: bool) -> bool:
    if isinstance(raw, bool):
        return raw
    return default


def _parse_doc_symbol_targets(raw: Any) -> tuple[tuple[str, str], ...]:
    if not isinstance(raw, (list, tuple)):
        return ()
    pairs: list[tuple[str, str]] = []
    for entry in raw:
        if not isinstance(entry, dict):
            continue
        doc_glob = entry.get("doc_glob")
        model = entry.get("model")
        if isinstance(doc_glob, str) and doc_glob.strip() and isinstance(model, str) and model.strip():
            pairs.append((doc_glob.strip(), model.strip()))
    return tuple(pairs)


def _parse_fabric_bi_config(ctx: CheckContext) -> FabricBiConfig | None:
    raw = ctx.config.layer2_static.get("fabric_bi")
    if not isinstance(raw, dict) or not raw:
        return None
    enabled = _to_bool(raw.get("enabled"), True)
    if not enabled:
        return None

    target_model_raw = raw.get("doc_symbol_target_model")
    target_model = (
        target_model_raw.strip()
        if isinstance(target_model_raw, str) and target_model_raw.strip()
        else None
    )
    measure_regex_raw = raw.get("doc_symbol_measure_regex")
    measure_regex = (
        measure_regex_raw.strip()
        if isinstance(measure_regex_raw, str) and measure_regex_raw.strip()
        else None
    )
    bridge_regex_raw = raw.get("date_or_bridge_table_regex")
    bridge_regex = (
        bridge_regex_raw
        if isinstance(bridge_regex_raw, str) and bridge_regex_raw.strip()
        else DEFAULT_DATE_OR_BRIDGE_REGEX
    )
    timeout_raw = raw.get("external_tool_timeout_sec")
    timeout_sec = (
        timeout_raw
        if isinstance(timeout_raw, int) and not isinstance(timeout_raw, bool) and timeout_raw > 0
        else DEFAULT_EXTERNAL_TOOL_TIMEOUT_SEC
    )

    return FabricBiConfig(
        enabled=True,
        model_roots=_to_str_tuple(raw.get("model_roots"), DEFAULT_MODEL_ROOTS),
        dax_checks_enabled=_to_bool(raw.get("dax_checks_enabled"), True),
        nameof_checks_enabled=_to_bool(raw.get("nameof_checks_enabled"), True),
        bookmark_checks_enabled=_to_bool(raw.get("bookmark_checks_enabled"), True),
        culture_qa_checks_enabled=_to_bool(raw.get("culture_qa_checks_enabled"), True),
        doc_symbol_checks_enabled=_to_bool(raw.get("doc_symbol_checks_enabled"), True),
        doc_symbol_paths=_to_str_tuple(raw.get("doc_symbol_paths"), DEFAULT_DOC_SYMBOL_PATHS),
        doc_symbol_target_model=target_model,
        doc_symbol_targets=_parse_doc_symbol_targets(raw.get("doc_symbol_targets")),
        doc_symbol_measure_regex=measure_regex,
        date_or_bridge_table_regex=bridge_regex,
        treatas_allow_tables=_to_str_tuple(raw.get("treatas_allow_tables"), ()),
        emit_parser_warnings=_to_bool(raw.get("emit_parser_warnings"), False),
        external_tools_enabled=_to_bool(raw.get("external_tools_enabled"), True),
        external_tools=_to_str_tuple(raw.get("external_tools"), DEFAULT_EXTERNAL_TOOLS),
        external_tool_timeout_sec=timeout_sec,
    )


def _import_analyzer_bundle() -> _FabricAnalyzerModules | None:
    try:
        tmdl_mod = importlib.import_module("fabric_analyzer.tmdl")
        pbir_mod = importlib.import_module("fabric_analyzer.pbir")
        fp_mod = importlib.import_module("fabric_analyzer.dependency.field_parameters")
        resolver_mod = importlib.import_module("fabric_analyzer.dependency.resolver")
    except ModuleNotFoundError:
        return None
    return _FabricAnalyzerModules(
        tmdl=tmdl_mod,
        pbir=pbir_mod,
        field_parameters=fp_mod,
        resolver=resolver_mod,
    )


def _load_fabric_analyzer(repo_root: Path) -> _FabricAnalyzerModules | None:
    bundle = _import_analyzer_bundle()
    if bundle is not None:
        return bundle

    candidate_srcs = (
        repo_root / "src",
        Path(__file__).resolve().parents[4] / "src",
    )
    for src_dir in candidate_srcs:
        if (src_dir / "fabric_analyzer").is_dir():
            src_str = str(src_dir)
            if src_str not in sys.path:
                sys.path.insert(0, src_str)
            bundle = _import_analyzer_bundle()
            if bundle is not None:
                return bundle
    return None


def _is_model_dir(path: Path) -> bool:
    if not path.is_dir():
        return False
    if path.name.endswith(".SemanticModel"):
        return True
    definition = path / "definition"
    return definition.is_dir() and (
        (definition / "model.tmdl").is_file() or (definition / "tables").is_dir()
    )


def _is_report_dir(path: Path, pbir_mod: Any | None) -> bool:
    if not path.is_dir():
        return False
    if path.name.endswith(".Report"):
        return True
    if pbir_mod is not None:
        return bool(pbir_mod.detect_format(path))
    return (path / "definition.pbir").is_file() or (
        path / "definition" / "report.json"
    ).is_file()


def _discover_bi_artifacts(
    repo_root: Path,
    model_roots: Sequence[str],
    pbir_mod: Any | None,
) -> tuple[list[Path], list[Path]]:
    models: set[Path] = set()
    reports: set[Path] = set()

    for rel_root in model_roots:
        root_path = Path(rel_root)
        if not root_path.is_absolute():
            root_path = repo_root / root_path
        if not root_path.is_dir():
            continue

        if _is_model_dir(root_path):
            models.add(root_path.resolve())
            continue
        if _is_report_dir(root_path, pbir_mod):
            reports.add(root_path.resolve())
            continue

        for dirpath, dirnames, _filenames in os.walk(root_path):
            base = Path(dirpath)
            pruned: list[str] = []
            for dname in sorted(dirnames):
                if dname in DEFAULT_IGNORED_DIRS:
                    continue
                child = base / dname
                if dname.endswith(".SemanticModel"):
                    models.add(child.resolve())
                    continue
                if dname.endswith(".Report"):
                    reports.add(child.resolve())
                    continue
                if _is_model_dir(child):
                    models.add(child.resolve())
                    continue
                if _is_report_dir(child, pbir_mod):
                    reports.add(child.resolve())
                    continue
                pruned.append(dname)
            dirnames[:] = pruned

    return sorted(models), sorted(reports)


def _find_owning_bi_artifact(
    file_path: Path,
    repo_root: Path,
    pbir_mod: Any | None,
) -> tuple[Literal["model", "report"], Path] | None:
    resolved_root = repo_root.resolve()
    current = file_path.resolve()
    if current.is_file():
        current = current.parent

    while True:
        if current.name.endswith(".SemanticModel") and current.is_dir():
            return ("model", current)
        if current.name.endswith(".Report") and current.is_dir():
            return ("report", current)
        if current != resolved_root and _is_model_dir(current):
            return ("model", current)
        if current != resolved_root and _is_report_dir(current, pbir_mod):
            return ("report", current)
        if current == resolved_root or current.parent == current:
            return None
        current = current.parent


def _resolve_target_artifacts(
    ctx: CheckContext,
    cfg: FabricBiConfig,
    pbir_mod: Any | None,
) -> tuple[list[Path], list[Path]]:
    if ctx.changed_only or ctx.mode == "fast":
        changed = ctx.target_files if ctx.changed_only else ctx.changed_files
        if not changed:
            return [], []

        allowed_roots: list[Path] = []
        for rel_root in cfg.model_roots:
            root_path = Path(rel_root)
            if not root_path.is_absolute():
                root_path = ctx.repo_root / root_path
            if root_path.exists():
                allowed_roots.append(root_path.resolve())

        models: set[Path] = set()
        reports: set[Path] = set()
        for rel in changed:
            full = (ctx.repo_root / rel).resolve()
            if allowed_roots and not any(
                full == root or root in full.parents for root in allowed_roots
            ):
                continue
            owner = _find_owning_bi_artifact(full, ctx.repo_root, pbir_mod)
            if owner is None:
                continue
            kind, artifact_dir = owner
            if kind == "model":
                models.add(artifact_dir)
            else:
                reports.add(artifact_dir)
        return sorted(models), sorted(reports)

    return _discover_bi_artifacts(ctx.repo_root, cfg.model_roots, pbir_mod)


def _unquote_table(quoted: str | None, bare: str | None) -> str:
    if quoted is not None:
        return quoted.replace("''", "'")
    return bare or ""


def _unescape_bracket(name: str) -> str:
    return name.strip().replace("]]", "]")


def _valid_line(line: int | None) -> int | None:
    if isinstance(line, int) and not isinstance(line, bool) and line >= 1:
        return line
    return None


def _doc_lines_map(parse_result: Any) -> dict[str, list[str]]:
    mapping: dict[str, list[str]] = {}
    for doc in parse_result.source.documents:
        if not doc.relative_path.startswith("definition/cultures/"):
            mapping[doc.relative_path] = doc.text.splitlines()
    return mapping


def _find_line_in_tmdl(
    lines: list[str] | None,
    *,
    member_kind: str | None = None,
    member_name: str | None = None,
    needle: str | None = None,
    min_offset: int = 0,
    strip_noise_fn: Callable[[str], str] | None = None,
) -> int | None:
    if not lines:
        return None
    start_idx = 0
    end_idx = len(lines)
    header_line: int | None = None
    expr_start_idx = 0
    inline_tail_start = 0

    if member_kind and member_name:
        quoted_name = "'" + member_name.replace("'", "''") + "'"
        prefixes = (f"{member_kind} {member_name}", f"{member_kind} {quoted_name}")
        header_indent = -1
        matched_rest = ""
        for idx, raw_line in enumerate(lines):
            stripped = raw_line.lstrip(" \t")
            indent = len(raw_line) - len(stripped)
            for prefix in prefixes:
                if stripped.startswith(prefix):
                    rest = stripped[len(prefix) :]
                    if not rest or rest[0] in (" ", "\t", "="):
                        start_idx = idx
                        header_line = idx + 1
                        header_indent = indent
                        matched_rest = rest
                        inline_tail_start = indent + len(prefix)
                        break
            if header_line is not None:
                break

        if header_line is not None:
            for idx in range(start_idx + 1, len(lines)):
                raw_line = lines[idx]
                stripped = raw_line.lstrip(" \t")
                if not stripped or stripped.startswith("///"):
                    continue
                indent = len(raw_line) - len(stripped)
                if indent <= header_indent:
                    end_idx = idx
                    break

            eq_pos = matched_rest.find("=")
            if eq_pos >= 0:
                after_eq = matched_rest[eq_pos + 1 :].strip()
                if after_eq and after_eq != "```":
                    expr_start_idx = start_idx
                    inline_tail_start += eq_pos + 1
                else:
                    expr_start_idx = start_idx + 1
                    if expr_start_idx < end_idx and lines[expr_start_idx].strip() == "```":
                        expr_start_idx += 1
                    else:
                        while expr_start_idx < end_idx:
                            cand = lines[expr_start_idx].lstrip(" \t")
                            if not cand or cand.startswith("//"):
                                expr_start_idx += 1
                            else:
                                break
            else:
                expr_start_idx = start_idx

    if needle:
        needle_lower = needle.lower()
        body_lines = list(lines[expr_start_idx:end_idx])
        if body_lines and expr_start_idx == start_idx and header_line is not None:
            body_lines[0] = body_lines[0][inline_tail_start:]
        if strip_noise_fn is not None and body_lines:
            searchable = strip_noise_fn("\n".join(body_lines)).split("\n")
        else:
            searchable = body_lines

        rel_start = min(max(min_offset, 0), len(searchable))
        for rel_idx in range(rel_start, len(searchable)):
            if needle_lower in searchable[rel_idx].lower():
                return expr_start_idx + rel_idx + 1
        if rel_start > 0:
            for rel_idx in range(0, rel_start):
                if needle_lower in searchable[rel_idx].lower():
                    return expr_start_idx + rel_idx + 1

    return header_line


def _strip_m_comments(expression: str) -> str:
    """Blank Power Query M line/block comments while preserving quoted strings."""
    out: list[str] = []
    idx = 0
    length = len(expression)
    while idx < length:
        ch = expression[idx]
        if ch == '"':
            out.append(ch)
            idx += 1
            while idx < length:
                out.append(expression[idx])
                if expression[idx] == '"':
                    if expression.startswith('""', idx):
                        out.append(expression[idx + 1])
                        idx += 2
                        continue
                    idx += 1
                    break
                idx += 1
            continue
        if ch == "/" and expression.startswith("//", idx):
            while idx < length and expression[idx] not in "\r\n":
                out.append(" ")
                idx += 1
            continue
        if ch == "/" and expression.startswith("/*", idx):
            end = expression.find("*/", idx + 2)
            stop = length if end == -1 else end + 2
            for pos in range(idx, stop):
                out.append("\n" if expression[pos] in "\r\n" else " ")
            idx = stop
            continue
        out.append(ch)
        idx += 1
    return "".join(out)


def _model_subpath(ctx: CheckContext, model_dir: Path, source_path: str | None) -> str:
    if source_path:
        return ctx.rel_path(model_dir / source_path)
    return ctx.rel_path(model_dir)


def _collect_decimal_columns(inventory: Any) -> set[tuple[str, str]]:
    decimal_cols: set[tuple[str, str]] = set()
    for table in inventory.tables:
        m_currency_names: set[str] = set()
        for partition in table.partitions:
            expr = partition.source.expression or ""
            if partition.source.kind == "m" and "currency.type" in expr.lower():
                clean_m = _strip_m_comments(expr)
                for match in _M_CURRENCY_COL_RE.finditer(clean_m):
                    m_currency_names.add(match.group(1).casefold())
        for col in table.columns:
            dtype = (col.data_type or "").strip().lower()
            if dtype in _DECIMAL_TYPES or col.name.casefold() in m_currency_names:
                decimal_cols.add((table.name.casefold(), col.name.casefold()))
    return decimal_cols


def _collect_bridge_or_date_tables(
    inventory: Any,
    regex_pattern: str,
) -> dict[str, str]:
    reasons: dict[str, str] = {}
    auto_date_tables = {t.name for t in inventory.tables if t.is_auto_date_table}
    try:
        compiled = re.compile(regex_pattern)
    except re.error:
        compiled = re.compile(DEFAULT_DATE_OR_BRIDGE_REGEX)

    for rel in inventory.relationships:
        from_t = rel.from_table or ""
        to_t = rel.to_table or ""
        if not from_t or not to_t:
            continue
        if rel.is_active and to_t not in auto_date_tables:
            reasons.setdefault(
                from_t.casefold(),
                f"upstream-filtered bridge/child table ({from_t} -> {to_t})",
            )
        cross = (rel.cross_filtering_behavior or "").strip().lower()
        if cross in {"bothdirections", "both"}:
            reasons.setdefault(from_t.casefold(), f"bothDirections relationship with {to_t}")
            reasons.setdefault(to_t.casefold(), f"bothDirections relationship with {from_t}")

    for table in inventory.tables:
        if (table.data_category or "").strip().lower() == "time":
            reasons.setdefault(table.name.casefold(), "Time/Date table (dataCategory: Time)")
        elif compiled.search(table.name):
            reasons.setdefault(table.name.casefold(), "date/calendar/bridge table pattern")

    return reasons


def _find_nested_dax_calls(
    scrubbed: str,
    outer_fn: str,
    inner_fn: str,
) -> list[tuple[int, int]]:
    """Find (outer_pos, inner_pos) pairs where inner_fn(...) appears inside outer_fn(...)."""
    outer_upper = outer_fn.upper()
    inner_upper = inner_fn.upper()
    upper_text = scrubbed.upper()
    if outer_upper not in upper_text or inner_upper not in upper_text:
        return []

    hits: list[tuple[int, int]] = []
    flagged_outers: set[int] = set()
    call_stack: list[tuple[str, int] | None] = []
    pending_ident: tuple[str, int] | None = None

    idx = 0
    length = len(scrubbed)
    while idx < length:
        ch = scrubbed[idx]
        if ch.isspace():
            idx += 1
            continue
        if ch == "'":
            pending_ident = None
            idx += 1
            while idx < length:
                if scrubbed[idx] == "'":
                    if scrubbed.startswith("''", idx):
                        idx += 2
                        continue
                    idx += 1
                    break
                idx += 1
            continue
        if ch == "[":
            pending_ident = None
            idx += 1
            while idx < length:
                if scrubbed[idx] == "]":
                    if scrubbed.startswith("]]", idx):
                        idx += 2
                        continue
                    idx += 1
                    break
                idx += 1
            continue
        if ch.isalpha() or ch == "_":
            start = idx
            idx += 1
            while idx < length and (scrubbed[idx].isalnum() or scrubbed[idx] == "_"):
                idx += 1
            pending_ident = (scrubbed[start:idx].upper(), start)
            continue
        if ch == "(":
            if pending_ident is not None:
                fn_name, fn_pos = pending_ident
                if fn_name == inner_upper:
                    for frame in reversed(call_stack):
                        if frame is not None and frame[0] == outer_upper:
                            if frame[1] not in flagged_outers:
                                flagged_outers.add(frame[1])
                                hits.append((frame[1], fn_pos))
                            break
                call_stack.append((fn_name, fn_pos))
            else:
                call_stack.append(None)
            pending_ident = None
            idx += 1
            continue
        if ch == ")":
            pending_ident = None
            if call_stack:
                call_stack.pop()
            idx += 1
            continue

        pending_ident = None
        idx += 1

    return hits


def _mask_spans(text: str, spans: Sequence[tuple[int, int]]) -> str:
    if not spans:
        return text
    chars = list(text)
    for start, end in spans:
        for pos in range(start, min(end, len(chars))):
            if chars[pos] not in "\r\n":
                chars[pos] = " "
    return "".join(chars)


def _unresolved_token_resolves_casefold(token: str, cf_inv: _CasefoldedInventory) -> bool:
    if "[" in token and token.endswith("]"):
        table_part, _, rest = token.partition("[")
        name_part = rest[:-1]
        if table_part:
            t_cf = table_part.casefold()
            n_cf = name_part.casefold()
            return (t_cf, n_cf) in cf_inv.columns or (t_cf, n_cf) in cf_inv.measures_by_table
        return len(cf_inv.measures_by_name.get(name_part.casefold(), ())) == 1
    if len(token) >= 2 and token.startswith("'") and token.endswith("'"):
        return token[1:-1].replace("''", "'").casefold() in cf_inv.tables
    return token.casefold() in cf_inv.tables


def _check_tmdl_structure_and_nameof(
    ctx: CheckContext,
    cfg: FabricBiConfig,
    model_dir: Path,
    parse_result: Any,
    doc_lines: dict[str, list[str]],
    analyzer: _FabricAnalyzerModules,
    cf_inv: _CasefoldedInventory,
) -> list[Finding]:
    findings: list[Finding] = []
    summary = parse_result.summary
    inventory = parse_result.inventory

    for err in summary.errors:
        rel = _model_subpath(ctx, model_dir, err.source_path)
        findings.append(
            Finding(
                rule_id="BI-TMDL-001",
                layer="L2_STATIC",
                scope="code",
                severity="error",
                path=rel,
                line=_valid_line(err.line),
                message=f"[{err.code}] {err.message}",
                invariant="Semantic model TMDL definitions must parse cleanly with valid identifiers, relationships, sort/group columns, hierarchies, perspectives, and role permissions.",
                fix_hint=(
                    f"Fix TMDL structural error {err.code!r} in {rel}.\n"
                    "Re-run offline validation until parse_model reports zero errors."
                ),
            )
        )

    if cfg.emit_parser_warnings:
        for warn in summary.warnings:
            rel = _model_subpath(ctx, model_dir, warn.source_path)
            findings.append(
                Finding(
                    rule_id="BI-TMDL-001",
                    layer="L2_STATIC",
                    scope="code",
                    severity="warn",
                    path=rel,
                    line=_valid_line(warn.line),
                    message=f"[{warn.code}] {warn.message}",
                    invariant="TMDL definitions should parse without unresolved references or warnings.",
                    fix_hint=f"Inspect parser warning {warn.code!r} in {rel}.",
                )
            )

    if cfg.nameof_checks_enabled:
        index = analyzer.resolver.ResolutionIndex.build(inventory)
        for table in inventory.tables:
            if not table.is_field_parameter:
                continue
            resolved_ids = set(analyzer.field_parameters.resolve_field_parameter_targets(table, index))
            rel = _model_subpath(ctx, model_dir, table.source_path)
            lines = doc_lines.get(table.source_path or "")
            reported_tokens_cf: set[str] = set()

            for partition in table.partitions:
                expr = partition.source.expression or ""
                if not expr:
                    continue
                scrubbed = analyzer.tmdl.dax.strip_noise(expr)
                valid_nameof_spans: list[tuple[int, int]] = []
                resolved_nameof_tokens_cf: set[str] = set()
                resolved_bare_nonascii_brackets_cf: set[str] = set()

                for match in _NAMEOF_RE.finditer(scrubbed):
                    ref_table = _unquote_table(match.group(1), match.group(2))
                    ref_name = _unescape_bracket(match.group(3))
                    qualified = f"{ref_table}[{ref_name}]" if ref_table else f"[{ref_name}]"
                    qualified_cf = qualified.casefold()
                    is_bare_nonascii = match.group(2) is not None and not ref_table.isascii()

                    is_valid = False
                    if ref_table:
                        col_id, _ = index.column_id(ref_table, ref_name)
                        if col_id and col_id in resolved_ids:
                            is_valid = True
                        else:
                            meas_id, _ = index.measure_id(ref_name)
                            if (
                                meas_id
                                and meas_id in resolved_ids
                                and ref_table in index.measures_by_name.get(ref_name, ())
                            ):
                                is_valid = True
                            elif (ref_table.casefold(), ref_name.casefold()) in cf_inv.columns:
                                is_valid = True
                            elif (
                                ref_table.casefold(),
                                ref_name.casefold(),
                            ) in cf_inv.measures_by_table:
                                is_valid = True
                    else:
                        meas_id, _ = index.measure_id(ref_name)
                        if meas_id and meas_id in resolved_ids:
                            is_valid = True
                        elif len(cf_inv.measures_by_name.get(ref_name.casefold(), ())) == 1:
                            is_valid = True

                    if is_valid:
                        valid_nameof_spans.append(match.span())
                        resolved_nameof_tokens_cf.add(qualified_cf)
                        if is_bare_nonascii:
                            resolved_bare_nonascii_brackets_cf.add(f"[{ref_name}]".casefold())
                        continue

                    if qualified_cf in reported_tokens_cf:
                        continue
                    reported_tokens_cf.add(qualified_cf)
                    if is_bare_nonascii:
                        reported_tokens_cf.add(f"[{ref_name}]".casefold())
                    line = _find_line_in_tmdl(
                        lines,
                        needle=f"[{ref_name}]",
                        strip_noise_fn=analyzer.tmdl.dax.strip_noise,
                    )
                    findings.append(
                        Finding(
                            rule_id="BI-TMDL-001",
                            layer="L2_STATIC",
                            scope="code",
                            severity="error",
                            path=rel,
                            line=line,
                            message=(
                                f"Field parameter {table.name!r} has dangling NAMEOF target "
                                f"{qualified!r} that does not resolve in the semantic model."
                            ),
                            invariant="Every NAMEOF(...) entry in a field parameter partition must resolve to an existing column or measure.",
                            fix_hint=(
                                f"Update or remove NAMEOF({qualified}) in field parameter {table.name!r}.\n"
                                "Confirm the target column or measure exists on the referenced table."
                            ),
                        )
                    )

                if partition.references is not None and partition.references.unresolved:
                    remaining_scrubbed = _mask_spans(scrubbed, valid_nameof_spans)
                    remaining_cf = remaining_scrubbed.casefold()
                    for unresolved in partition.references.unresolved:
                        tok_cf = unresolved.token.casefold()
                        if tok_cf in reported_tokens_cf or tok_cf in resolved_nameof_tokens_cf:
                            continue
                        if _unresolved_token_resolves_casefold(unresolved.token, cf_inv):
                            continue
                        if tok_cf in resolved_bare_nonascii_brackets_cf and tok_cf not in remaining_cf:
                            continue
                        if (
                            unresolved.reason == "unrecognised_identifier"
                            and valid_nameof_spans
                            and not re.search(
                                rf"\b{re.escape(unresolved.token)}\b",
                                remaining_scrubbed,
                            )
                        ):
                            continue
                        reported_tokens_cf.add(tok_cf)
                        line = _find_line_in_tmdl(
                            lines,
                            needle=unresolved.token,
                            strip_noise_fn=analyzer.tmdl.dax.strip_noise,
                        )
                        findings.append(
                            Finding(
                                rule_id="BI-TMDL-001",
                                layer="L2_STATIC",
                                scope="code",
                                severity="error",
                                path=rel,
                                line=line,
                                message=(
                                    f"Field parameter {table.name!r} has unresolved reference "
                                    f"{unresolved.token!r} ({unresolved.reason})."
                                ),
                                invariant="Field parameter partitions must not reference missing tables, columns, or measures.",
                                fix_hint=f"Fix or remove unresolved reference {unresolved.token!r} in {rel}.",
                            )
                        )

    return findings


def _check_dax_antipatterns(
    ctx: CheckContext,
    cfg: FabricBiConfig,
    model_dir: Path,
    inventory: Any,
    doc_lines: dict[str, list[str]],
    analyzer: _FabricAnalyzerModules,
) -> list[Finding]:
    if not cfg.dax_checks_enabled:
        return []

    findings: list[Finding] = []
    decimal_cols = _collect_decimal_columns(inventory)
    bridge_or_date = _collect_bridge_or_date_tables(inventory, cfg.date_or_bridge_table_regex)
    allow_treatas = {name.casefold() for name in cfg.treatas_allow_tables}
    strip_noise_fn = analyzer.tmdl.dax.strip_noise

    for table in inventory.tables:
        rel = _model_subpath(ctx, model_dir, table.source_path)
        lines = doc_lines.get(table.source_path or "")

        expressions: list[tuple[str, str, str]] = []
        for measure in table.measures:
            if measure.expression:
                expressions.append(("measure", measure.name, measure.expression))
        for col in table.columns:
            if col.is_calculated and col.expression:
                expressions.append(("column", col.name, col.expression))

        for member_kind, member_name, expr in expressions:
            scrubbed = strip_noise_fn(expr)
            owner = f"{table.name}[{member_name}]"

            for avg_match in _AVERAGE_COL_RE.finditer(scrubbed):
                ref_table = _unquote_table(avg_match.group(1), avg_match.group(2)) or table.name
                ref_col = _unescape_bracket(avg_match.group(3))
                if (ref_table.casefold(), ref_col.casefold()) in decimal_cols:
                    line = _find_line_in_tmdl(
                        lines,
                        member_kind=member_kind,
                        member_name=member_name,
                        needle="AVERAGE",
                        min_offset=scrubbed.count("\n", 0, avg_match.start()),
                        strip_noise_fn=strip_noise_fn,
                    )
                    findings.append(
                        Finding(
                            rule_id="BI-DAX-001",
                            layer="L2_STATIC",
                            scope="code",
                            severity="error",
                            path=rel,
                            line=line,
                            message=(
                                f"{owner} calls AVERAGE() directly on Fixed Decimal (Currency.Type) "
                                f"column {ref_table}[{ref_col}], causing 4-decimal rounding drift."
                            ),
                            invariant="DAX measures must not call AVERAGE() directly on decimal/Currency.Type columns.",
                            fix_hint=(
                                f"Change {ref_table}[{ref_col}] dataType to double (type number) if fractional precision is required.\n"
                                "Or rewrite as DIVIDE(CONVERT(SUM(...), DOUBLE), COUNT(...)) to prevent Currency 4dp truncation."
                            ),
                        )
                    )

            for _outer_pos, inner_pos in _find_nested_dax_calls(scrubbed, "COUNTROWS", "SUMMARIZE"):
                line = _find_line_in_tmdl(
                    lines,
                    member_kind=member_kind,
                    member_name=member_name,
                    needle="SUMMARIZE",
                    min_offset=scrubbed.count("\n", 0, inner_pos),
                    strip_noise_fn=strip_noise_fn,
                )
                findings.append(
                    Finding(
                        rule_id="BI-DAX-002",
                        layer="L2_STATIC",
                        scope="code",
                        severity="error",
                        path=rel,
                        line=line,
                        message=(
                            f"{owner} uses COUNTROWS(SUMMARIZE(...)), a single-threaded Formula "
                            "Engine materialization trap."
                        ),
                        invariant="DAX expressions must avoid COUNTROWS(SUMMARIZE(...)) Formula Engine traps.",
                        fix_hint=(
                            f"Replace COUNTROWS(SUMMARIZE(...)) in {owner} with DISTINCTCOUNT() or a Storage Engine pushdown pattern.\n"
                            "Validate FE/SE split and peak RAM via XMLA profiling before deploying."
                        ),
                    )
                )

            for outer_pos, _inner_pos in _find_nested_dax_calls(scrubbed, "ADDCOLUMNS", "VALUES"):
                line = _find_line_in_tmdl(
                    lines,
                    member_kind=member_kind,
                    member_name=member_name,
                    needle="ADDCOLUMNS",
                    min_offset=scrubbed.count("\n", 0, outer_pos),
                    strip_noise_fn=strip_noise_fn,
                )
                findings.append(
                    Finding(
                        rule_id="BI-DAX-002",
                        layer="L2_STATIC",
                        scope="code",
                        severity="error",
                        path=rel,
                        line=line,
                        message=(
                            f"{owner} uses ADDCOLUMNS(VALUES(...)), a Formula Engine row-by-row "
                            "iterator trap."
                        ),
                        invariant="DAX expressions must avoid ADDCOLUMNS(VALUES(...)) Formula Engine iterator traps.",
                        fix_hint=(
                            f"Rewrite ADDCOLUMNS(VALUES(...)) in {owner} using SUMMARIZECOLUMNS or pre-aggregated storage-engine measures.\n"
                            "Confirm zero FE spike on high-cardinality resets."
                        ),
                    )
                )

            if member_kind == "measure" and table.name.casefold() not in allow_treatas:
                for treatas_match in _TREATAS_RE.finditer(scrubbed):
                    line = _find_line_in_tmdl(
                        lines,
                        member_kind=member_kind,
                        member_name=member_name,
                        needle="TREATAS",
                        min_offset=scrubbed.count("\n", 0, treatas_match.start()),
                        strip_noise_fn=strip_noise_fn,
                    )
                    findings.append(
                        Finding(
                            rule_id="BI-DAX-003",
                            layer="L2_STATIC",
                            scope="code",
                            severity="error",
                            path=rel,
                            line=line,
                            message=(
                                f"{owner} uses TREATAS(...) inside a model measure, forcing "
                                "virtual-relationship Formula Engine overhead."
                            ),
                            invariant="Model/fact measures must use physical star-schema relationships instead of TREATAS(...).",
                            fix_hint=(
                                f"Replace TREATAS(...) in {owner} with a physical dimension table and active relationship.\n"
                                "Re-measure Interactive CU after removing virtual-relationship lineage."
                            ),
                        )
                    )

            for cross_match in _ISCROSSFILTERED_RE.finditer(scrubbed):
                ref_table = _unquote_table(cross_match.group(1), cross_match.group(2))
                reason = bridge_or_date.get(ref_table.casefold())
                if reason is None:
                    continue
                line = _find_line_in_tmdl(
                    lines,
                    member_kind=member_kind,
                    member_name=member_name,
                    needle="ISCROSSFILTERED",
                    min_offset=scrubbed.count("\n", 0, cross_match.start()),
                    strip_noise_fn=strip_noise_fn,
                )
                findings.append(
                    Finding(
                        rule_id="BI-DAX-003",
                        layer="L2_STATIC",
                        scope="code",
                        severity="error",
                        path=rel,
                        line=line,
                        message=(
                            f"{owner} calls ISCROSSFILTERED({ref_table!r}) on a {reason}; "
                            "upstream filters make this branch trigger unexpectedly."
                        ),
                        invariant="DAX routing must not guard on ISCROSSFILTERED() over bridge or date-filtered tables.",
                        fix_hint=(
                            f"Replace ISCROSSFILTERED({ref_table!r}) in {owner} with ISFILTERED() on the specific leaf attribute column.\n"
                            "Verify AGG vs fact routing under active store and calendar filters."
                        ),
                    )
                )

    return findings


def extract_culture_qa_live_bindings(
    model_root: Path | str,
    inventory: Any,
    doc_texts: dict[str, str] | None = None,
) -> list[CultureQaBinding]:
    """Extract cultures/*.tmdl ConceptualProperty entries binding to live model measures."""
    root = Path(model_root)
    measures_by_table: dict[str, set[str]] = {
        t.name: {m.name for m in t.measures} for t in inventory.tables
    }
    bindings: list[CultureQaBinding] = []

    culture_files: list[tuple[str, str, str]] = []
    if doc_texts is not None:
        for rel_path, text in sorted(doc_texts.items()):
            if rel_path.startswith("definition/cultures/") and rel_path.endswith(".tmdl"):
                culture_name = Path(rel_path).stem
                culture_files.append((culture_name, rel_path, text))
    else:
        cultures_dir = root / "definition" / "cultures"
        if cultures_dir.is_dir():
            for path in sorted(cultures_dir.glob("*.tmdl")):
                rel_path = f"definition/cultures/{path.name}"
                try:
                    text = path.read_text(encoding="utf-8-sig")
                except OSError:
                    continue
                culture_files.append((path.stem, rel_path, text))

    for culture_name, rel_path, text in culture_files:
        if "ConceptualProperty" not in text:
            continue
        match = _LINGUISTIC_JSON_RE.search(text)
        if not match:
            continue
        try:
            payload = json.loads(match.group(1))
        except json.JSONDecodeError:
            continue
        if not isinstance(payload, dict):
            continue
        entities = payload.get("Entities")
        if not isinstance(entities, dict):
            continue

        key_line_index: dict[str, int] = {}
        for idx, raw_line in enumerate(text.splitlines(), start=1):
            stripped = raw_line.strip()
            if stripped.startswith('"') and '": {' in stripped:
                key_part = stripped.split('": {', 1)[0][1:]
                key_line_index.setdefault(key_part, idx)

        for entity_key, entry in sorted(entities.items()):
            if not isinstance(entry, dict):
                continue
            definition = entry.get("Definition")
            if not isinstance(definition, dict):
                continue
            binding = definition.get("Binding")
            if not isinstance(binding, dict):
                continue
            ce = binding.get("ConceptualEntity")
            cp = binding.get("ConceptualProperty")
            if not isinstance(ce, str) or not isinstance(cp, str):
                continue
            if cp not in measures_by_table.get(ce, set()):
                continue
            aliased = entity_key != f"{ce}.{cp}"
            line = key_line_index.get(entity_key)
            bindings.append(
                CultureQaBinding(
                    culture=culture_name,
                    source_path=rel_path,
                    entity_key=entity_key,
                    conceptual_entity=ce,
                    conceptual_property=cp,
                    aliased=aliased,
                    line=line,
                )
            )

    return bindings


def _check_culture_qa_bindings(
    ctx: CheckContext,
    cfg: FabricBiConfig,
    model_dir: Path,
    inventory: Any,
    doc_texts: dict[str, str],
) -> list[Finding]:
    if not cfg.culture_qa_checks_enabled:
        return []

    bindings = extract_culture_qa_live_bindings(model_dir, inventory, doc_texts=doc_texts)
    if not bindings:
        return []

    by_file: dict[str, list[CultureQaBinding]] = {}
    for binding in bindings:
        by_file.setdefault(binding.source_path, []).append(binding)

    findings: list[Finding] = []
    for source_path, items in sorted(by_file.items()):
        aliased = [b for b in items if b.aliased]
        highlighted = aliased if aliased else items
        sample_pairs = [
            f"{b.entity_key} -> {b.conceptual_entity}[{b.conceptual_property}]"
            for b in highlighted[:5]
        ]
        suffix = f" (+{len(highlighted) - 5} more)" if len(highlighted) > 5 else ""
        rel = _model_subpath(ctx, model_dir, source_path)
        findings.append(
            Finding(
                rule_id="BI-TMDL-002",
                layer="L2_STATIC",
                scope="code",
                severity="info",
                path=rel,
                line=_valid_line(highlighted[0].line),
                message=(
                    f"{source_path} holds {len(items)} live Q&A ConceptualProperty measure "
                    f"binding(s) ({len(aliased)} aliased key(s)): "
                    f"{', '.join(sample_pairs)}{suffix}."
                ),
                invariant="Cleanup passes must preserve cultures/*.tmdl ConceptualProperty entries bound to live measures.",
                fix_hint=(
                    f"Do not delete live Q&A ConceptualProperty bindings in {rel} during dead-reference cleanup.\n"
                    "Verify ConceptualEntity + ConceptualProperty against live measures before pruning culture entries."
                ),
            )
        )

    return findings


def _build_visual_parent_map_enhanced(report_dir: Path) -> dict[str, str]:
    parents: dict[str, str] = {}
    pages_dir = report_dir / "definition" / "pages"
    if not pages_dir.is_dir():
        return parents
    for visual_json in pages_dir.rglob("visual.json"):
        try:
            data = json.loads(visual_json.read_text(encoding="utf-8-sig"))
        except (OSError, json.JSONDecodeError):
            continue
        if not isinstance(data, dict):
            continue
        vid = data.get("name") or visual_json.parent.name
        parent = data.get("parentGroupName")
        if isinstance(vid, str) and isinstance(parent, str) and vid and parent:
            parents[vid] = parent
    return parents


def _build_visual_parent_map_legacy(report_payload: dict[str, Any]) -> dict[str, str]:
    parents: dict[str, str] = {}
    sections = report_payload.get("sections")
    if not isinstance(sections, list):
        return parents
    for section in sections:
        if not isinstance(section, dict):
            continue
        containers = section.get("visualContainers")
        if not isinstance(containers, list):
            continue
        for container in containers:
            if not isinstance(container, dict):
                continue
            raw_cfg = container.get("config")
            cfg = raw_cfg if isinstance(raw_cfg, dict) else None
            if cfg is None and isinstance(raw_cfg, str) and raw_cfg.strip():
                try:
                    parsed = json.loads(raw_cfg)
                    if isinstance(parsed, dict):
                        cfg = parsed
                except json.JSONDecodeError:
                    cfg = None
            if not isinstance(cfg, dict):
                continue
            vid = cfg.get("name")
            parent = cfg.get("parentGroupName")
            if isinstance(vid, str) and isinstance(parent, str) and vid and parent:
                parents[vid] = parent
    return parents


def _is_visual_targeted(
    visual_id: str,
    target_names: set[str],
    parent_map: dict[str, str],
) -> bool:
    current: str | None = visual_id
    seen: set[str] = set()
    while current and current not in seen:
        if current in target_names:
            return True
        seen.add(current)
        current = parent_map.get(current)
    return False


def _audit_bookmark_payload(
    bookmark: dict[str, Any],
    rel_path: str,
    parent_map: dict[str, str],
) -> Finding | None:
    options = bookmark.get("options")
    if not isinstance(options, dict) or not options.get("applyOnlyToTargetVisuals"):
        return None

    raw_targets = options.get("targetVisualNames")
    target_names = (
        {str(name) for name in raw_targets if isinstance(name, str)}
        if isinstance(raw_targets, list)
        else set()
    )
    exploration = bookmark.get("explorationState")
    if not isinstance(exploration, dict):
        return None
    sections = exploration.get("sections")
    if not isinstance(sections, dict):
        return None

    untargeted_set: set[str] = set()
    for section in sections.values():
        if not isinstance(section, dict):
            continue
        for container_key in ("visualContainers", "visualContainerGroups"):
            containers = section.get(container_key)
            if not isinstance(containers, dict):
                continue
            for visual_id in containers.keys():
                vid_str = str(visual_id)
                if not _is_visual_targeted(vid_str, target_names, parent_map):
                    untargeted_set.add(vid_str)
    untargeted = sorted(untargeted_set)

    if not untargeted:
        return None

    bm_label = str(bookmark.get("displayName") or bookmark.get("name") or Path(rel_path).stem)
    sample = ", ".join(untargeted[:5])
    suffix = f" (+{len(untargeted) - 5} more)" if len(untargeted) > 5 else ""
    return Finding(
        rule_id="BI-PBIR-002",
        layer="L2_STATIC",
        scope="code",
        severity="error",
        path=rel_path,
        line=None,
        message=(
            f"Bookmark {bm_label!r} sets applyOnlyToTargetVisuals=true but stores "
            f"{len(untargeted)} NEVER-EFFECTIVE visual state(s) outside targetVisualNames: "
            f"{sample}{suffix}."
        ),
        invariant="Bookmarks with applyOnlyToTargetVisuals=true must not retain untargeted NEVER-EFFECTIVE visual states.",
        fix_hint=(
            f"Either add the intended visual IDs to targetVisualNames in {rel_path} (if UX change is approved), "
            "or remove untargeted visualContainers entries so bookmark state reflects actual runtime behavior."
        ),
    )


def _iter_legacy_bookmarks(entries: Any) -> list[dict[str, Any]]:
    flattened: list[dict[str, Any]] = []
    if not isinstance(entries, list):
        return flattened
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        flattened.append(entry)
        children = entry.get("children")
        if isinstance(children, list):
            flattened.extend(_iter_legacy_bookmarks(children))
    return flattened


def _check_report(
    ctx: CheckContext,
    cfg: FabricBiConfig,
    report_dir: Path,
    analyzer: _FabricAnalyzerModules,
) -> list[Finding]:
    findings: list[Finding] = []
    pbir_format: str | None = analyzer.pbir.detect_format(report_dir)
    parse_err: Exception | None = None
    parsed: Any = None
    try:
        parsed = analyzer.pbir.parse_report(report_dir)
    except Exception as exc:
        parse_err = exc

    if parsed is not None:
        pbir_format = parsed.inventory.pbir_format
        for err in parsed.summary.errors:
            rel = _model_subpath(ctx, report_dir, err.source_path or None)
            findings.append(
                Finding(
                    rule_id="BI-PBIR-001",
                    layer="L2_STATIC",
                    scope="code",
                    severity="error",
                    path=rel,
                    line=None,
                    message=f"[{err.code}] {err.message}",
                    invariant="PBIR reports must define non-empty pages, visuals, semantic model binding, and unique identifiers.",
                    fix_hint=f"Resolve PBIR validation error {err.code!r} in {rel}.",
                )
            )

        if cfg.emit_parser_warnings:
            for warn in parsed.summary.warnings:
                rel = _model_subpath(ctx, report_dir, warn.source_path or None)
                findings.append(
                    Finding(
                        rule_id="BI-PBIR-001",
                        layer="L2_STATIC",
                        scope="code",
                        severity="warn",
                        path=rel,
                        line=None,
                        message=f"[{warn.code}] {warn.message}",
                        invariant="PBIR report pages and visual references should resolve cleanly.",
                        fix_hint=f"Inspect PBIR parser warning {warn.code!r} in {rel}.",
                    )
                )

    broken_bookmark_names: list[str] = []
    if cfg.bookmark_checks_enabled:
        if pbir_format == analyzer.pbir.FORMAT_ENHANCED or (
            pbir_format is None and (report_dir / "definition" / "bookmarks").is_dir()
        ):
            bookmarks_dir = report_dir / "definition" / "bookmarks"
            if bookmarks_dir.is_dir():
                parent_map = _build_visual_parent_map_enhanced(report_dir)
                for bfile in sorted(bookmarks_dir.glob("*.bookmark.json")):
                    rel_bm = ctx.rel_path(bfile)
                    try:
                        bm_data = json.loads(bfile.read_text(encoding="utf-8-sig"))
                    except (OSError, json.JSONDecodeError) as exc:
                        broken_bookmark_names.append(bfile.name)
                        findings.append(
                            Finding(
                                rule_id="BI-PBIR-001",
                                layer="L2_STATIC",
                                scope="code",
                                severity="error",
                                path=rel_bm,
                                line=None,
                                message=f"Malformed bookmark JSON: {exc}",
                                invariant="Every PBIR bookmark JSON file must be valid UTF-8 JSON.",
                                fix_hint=f"Fix invalid JSON syntax in {rel_bm}.",
                            )
                        )
                        continue
                    if isinstance(bm_data, dict):
                        hit = _audit_bookmark_payload(bm_data, rel_bm, parent_map)
                        if hit is not None:
                            findings.append(hit)
        elif pbir_format == analyzer.pbir.FORMAT_LEGACY:
            report_json = report_dir / "report.json"
            if not report_json.is_file():
                candidates = sorted(report_dir.glob("*/report.json"))
                report_json = candidates[0] if candidates else report_json
            if report_json.is_file():
                rel_rep = ctx.rel_path(report_json)
                try:
                    payload = json.loads(report_json.read_text(encoding="utf-8-sig"))
                except (OSError, json.JSONDecodeError):
                    payload = None
                if isinstance(payload, dict):
                    parent_map = _build_visual_parent_map_legacy(payload)
                    raw_cfg = payload.get("config")
                    cfg_obj = raw_cfg if isinstance(raw_cfg, dict) else None
                    if cfg_obj is None and isinstance(raw_cfg, str) and raw_cfg.strip():
                        try:
                            decoded = json.loads(raw_cfg)
                            if isinstance(decoded, dict):
                                cfg_obj = decoded
                        except json.JSONDecodeError:
                            cfg_obj = None
                    bookmarks = cfg_obj.get("bookmarks") if isinstance(cfg_obj, dict) else None
                    for bm_entry in _iter_legacy_bookmarks(bookmarks):
                        hit = _audit_bookmark_payload(bm_entry, rel_rep, parent_map)
                        if hit is not None:
                            findings.append(hit)

    if parse_err is not None:
        err_text = str(parse_err)
        already_reported = any(name in err_text for name in broken_bookmark_names)
        if not already_reported:
            findings.append(
                Finding(
                    rule_id="BI-PBIR-001",
                    layer="L2_STATIC",
                    scope="code",
                    severity="error",
                    path=ctx.rel_path(report_dir),
                    line=None,
                    message=f"Failed to parse PBIR report: {parse_err}",
                    invariant="PBIR report definitions must be readable and structurally valid.",
                    fix_hint=f"Repair malformed PBIR JSON or missing definition structure under {ctx.rel_path(report_dir)}.",
                )
            )

    return findings


def _is_valid_doc_symbol(
    table: str | None,
    name: str,
    *,
    is_quoted_table: bool = False,
    in_dax_fence: bool = False,
    known_tables_cf: frozenset[str] = frozenset(),
) -> bool:
    cleaned_name = name.strip()
    if not cleaned_name:
        return False
    if cleaned_name.startswith("@") or cleaned_name.startswith("."):
        return False
    if cleaned_name.isdigit() or cleaned_name.startswith("-"):
        return False
    if "*" in cleaned_name or "..." in cleaned_name or "/" in cleaned_name:
        return False
    if cleaned_name.lower() in _DOC_IGNORED_BRACKET_TOKENS:
        return False
    if table is None and _DOC_IGNORED_TAG_RE.match(cleaned_name):
        return False
    if table is not None:
        cleaned_table = table.strip()
        table_lower = cleaned_table.lower()
        table_cf = cleaned_table.casefold()
        if (
            not cleaned_table
            or cleaned_table.startswith("\uff3f")
            or table_lower in _DOC_IGNORED_TABLES
        ):
            return False
        if not is_quoted_table and not in_dax_fence and table_cf not in known_tables_cf:
            if table_lower.startswith("test_"):
                return False
            if _LOWER_ASCII_IDENT_RE.match(cleaned_table) and _LOWER_ASCII_IDENT_RE.match(
                cleaned_name
            ):
                return False
    return True


def _extract_doc_bi_symbols(
    text: str,
    *,
    measure_name_regex: str | None = None,
    known_tables_cf: frozenset[str] = frozenset(),
) -> list[tuple[Literal["qualified", "measure"], str | None, str, int]]:
    results: list[tuple[Literal["qualified", "measure"], str | None, str, int]] = []
    seen: set[tuple[str, str | None, str]] = set()
    compiled_extra = re.compile(measure_name_regex) if measure_name_regex else None

    in_fence = False
    fence_marker = ""
    fence_lang = ""

    for line_no, line in enumerate(text.splitlines(), start=1):
        fence_match = _FENCE_OPEN_RE.match(line)
        if fence_match:
            marker = fence_match.group(1)
            lang = fence_match.group(2).strip().lower()
            if not in_fence:
                in_fence = True
                fence_marker = marker[0]
                fence_lang = lang
            elif marker[0] == fence_marker and not lang:
                in_fence = False
                fence_marker = ""
                fence_lang = ""
            continue

        if in_fence and fence_lang and (
            fence_lang in _NON_BI_FENCE_LANGS or fence_lang not in _DAX_FENCE_LANGS
        ):
            continue

        in_dax_fence = in_fence and fence_lang in _DAX_FENCE_LANGS

        for match in _DOC_QUALIFIED_RE.finditer(line):
            end_pos = match.end()
            if end_pos < len(line) and line[end_pos] in ("(", "["):
                continue
            is_quoted = match.group(1) is not None
            table = (match.group(1) or match.group(2) or "").strip()
            col_or_meas = match.group(3).strip()
            if not _is_valid_doc_symbol(
                table,
                col_or_meas,
                is_quoted_table=is_quoted,
                in_dax_fence=in_dax_fence,
                known_tables_cf=known_tables_cf,
            ):
                continue
            key = ("qualified", table.casefold(), col_or_meas.casefold())
            if key not in seen:
                seen.add(key)
                results.append(("qualified", table, col_or_meas, line_no))

        if in_dax_fence:
            for match in _DOC_DAX_MEASURE_RE.finditer(line):
                mname = match.group(1).strip()
                if not _is_valid_doc_symbol(
                    None,
                    mname,
                    in_dax_fence=True,
                    known_tables_cf=known_tables_cf,
                ):
                    continue
                key = ("measure", None, mname.casefold())
                if key not in seen:
                    seen.add(key)
                    results.append(("measure", None, mname, line_no))
        elif not in_fence:
            for match in _DOC_BACKTICK_MEASURE_RE.finditer(line):
                mname = match.group(1).strip()
                if not _is_valid_doc_symbol(
                    None,
                    mname,
                    in_dax_fence=False,
                    known_tables_cf=known_tables_cf,
                ):
                    continue
                key = ("measure", None, mname.casefold())
                if key not in seen:
                    seen.add(key)
                    results.append(("measure", None, mname, line_no))

        if compiled_extra is not None and (not in_fence or in_dax_fence):
            for match in compiled_extra.finditer(line):
                token = match.group(1) if match.lastindex else match.group(0)
                token = token.strip()
                if not _is_valid_doc_symbol(
                    None,
                    token,
                    in_dax_fence=in_dax_fence,
                    known_tables_cf=known_tables_cf,
                ):
                    continue
                key = ("measure", None, token.casefold())
                if key not in seen:
                    seen.add(key)
                    results.append(("measure", None, token, line_no))

    return results


def probe_doc_symbols(
    doc_path: Path | str,
    model_root: Path | str,
    *,
    repo_root: Path | None = None,
    inventory: Any | None = None,
    measure_name_regex: str | None = None,
) -> DocSymbolProbeResult:
    """Verify Table[Column] and measure symbols in a design doc against a target SemanticModel."""
    doc = Path(doc_path)
    model = Path(model_root)
    base_root = repo_root or Path(__file__).resolve().parents[4]

    if inventory is None:
        analyzer = _load_fabric_analyzer(base_root)
        if analyzer is None:
            raise RuntimeError(
                "fabric_analyzer is not importable; cannot parse semantic model for BI-DOC-001."
            )
        parsed = analyzer.tmdl.parse_model(model)
        inventory = parsed.inventory

    cf_inv = _CasefoldedInventory.build(inventory)
    text = doc.read_text(encoding="utf-8-sig")
    extracted = _extract_doc_bi_symbols(
        text,
        measure_name_regex=measure_name_regex,
        known_tables_cf=frozenset(cf_inv.tables),
    )

    present_hits: list[DocSymbolHit] = []
    absent_hits: list[DocSymbolHit] = []

    for kind, table, name, line_no in extracted:
        if kind == "qualified" and table is not None:
            symbol = f"{table}[{name}]"
            t_cf = table.casefold()
            n_cf = name.casefold()
            if (t_cf, n_cf) in cf_inv.columns:
                present_hits.append(
                    DocSymbolHit(
                        symbol=symbol,
                        kind="qualified",
                        table=table,
                        name=name,
                        line=line_no,
                        present=True,
                        resolved_kind="column",
                    )
                )
            elif (t_cf, n_cf) in cf_inv.measures_by_table:
                present_hits.append(
                    DocSymbolHit(
                        symbol=symbol,
                        kind="qualified",
                        table=table,
                        name=name,
                        line=line_no,
                        present=True,
                        resolved_kind="measure",
                    )
                )
            else:
                absent_hits.append(
                    DocSymbolHit(
                        symbol=symbol,
                        kind="qualified",
                        table=table,
                        name=name,
                        line=line_no,
                        present=False,
                        resolved_kind=None,
                    )
                )
        else:
            symbol = f"[{name}]"
            n_cf = name.casefold()
            if n_cf in cf_inv.measures_by_name:
                present_hits.append(
                    DocSymbolHit(
                        symbol=symbol,
                        kind="measure",
                        table=None,
                        name=name,
                        line=line_no,
                        present=True,
                        resolved_kind="measure",
                    )
                )
            elif n_cf in cf_inv.columns_by_name:
                present_hits.append(
                    DocSymbolHit(
                        symbol=symbol,
                        kind="measure",
                        table=None,
                        name=name,
                        line=line_no,
                        present=True,
                        resolved_kind="column",
                    )
                )
            else:
                absent_hits.append(
                    DocSymbolHit(
                        symbol=symbol,
                        kind="measure",
                        table=None,
                        name=name,
                        line=line_no,
                        present=False,
                        resolved_kind=None,
                    )
                )

    rel_doc = normalize_posix_path(doc, repo_root) if repo_root else normalize_posix_path(doc)
    rel_model = normalize_posix_path(model, repo_root) if repo_root else normalize_posix_path(model)
    return DocSymbolProbeResult(
        doc_path=rel_doc,
        model_root=rel_model,
        present=tuple(present_hits),
        absent=tuple(absent_hits),
    )


def _run_external_bi_tool(
    tool_name: str,
    target_path: Path,
    ctx: CheckContext,
    timeout_sec: int,
    *,
    resolved_binary: str | None = None,
) -> list[Finding]:
    binary = resolved_binary if resolved_binary is not None else shutil.which(tool_name)
    if not binary:
        return []

    if tool_name == "pbiplint":
        cmd = [binary, str(target_path)]
        rule_id = "BI-EXT-PBIPLINT"
    elif tool_name == "ripbi":
        cmd = [binary, "scan", str(target_path)]
        rule_id = "BI-EXT-RIPBI"
    elif tool_name == "te":
        cmd = [binary, "bpa", "run", str(target_path)]
        rule_id = "BI-EXT-TE"
    else:
        return []

    try:
        proc = subprocess.run(
            cmd,
            cwd=str(ctx.repo_root),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout_sec,
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        return [
            Finding(
                rule_id=rule_id,
                layer="L2_STATIC",
                scope="code",
                severity="info",
                path=ctx.rel_path(target_path),
                line=None,
                message=f"Optional BI tool {tool_name!r} failed to execute cleanly: {exc}",
                invariant=f"Optional external BI tool {tool_name!r} should complete within timeout when installed.",
                fix_hint=f"Verify {tool_name!r} installation or increase external_tool_timeout_sec.",
            )
        ]

    if proc.returncode == 0:
        return []

    snippet_lines = [
        ln.strip()
        for ln in (proc.stdout + "\n" + proc.stderr).splitlines()
        if ln.strip()
    ]
    preview = " | ".join(snippet_lines[:3]) if snippet_lines else f"exit code {proc.returncode}"
    severity: Severity = "warn" if proc.returncode == 1 else "info"
    return [
        Finding(
            rule_id=rule_id,
            layer="L2_STATIC",
            scope="code",
            severity=severity,
            path=ctx.rel_path(target_path),
            line=None,
            message=f"{tool_name} reported findings (exit {proc.returncode}): {preview[:240]}",
            invariant=f"Offline BI checks reported by {tool_name} should be resolved or waived.",
            fix_hint=f"Run {' '.join(cmd)} locally to inspect full {tool_name} output.",
        )
    ]


class FabricBiCodeCheck:
    """Layer 2 offline Fabric BI check plugin for TMDL, PBIR, DAX, NAMEOF, bookmarks, cultures."""

    id: str = "fabric_bi"
    layer: Layer = "L2_STATIC"
    scope: Scope = "code"
    fast: bool = True
    file_scope: FileScope = "repo_wide"

    def effective_config_key(self, config: HarnessConfig, risk_tier: RiskTier) -> Any:
        return enabled_layer2_section(config, "fabric_bi")

    def run(self, ctx: CheckContext) -> list[Finding]:
        cfg = _parse_fabric_bi_config(ctx)
        if cfg is None:
            return []

        analyzer = _load_fabric_analyzer(ctx.repo_root)
        if analyzer is None:
            resolved_ext: dict[str, str | None] = (
                {tool: shutil.which(tool) for tool in cfg.external_tools}
                if cfg.external_tools_enabled
                else {}
            )
            available_ext = [tool for tool, binary in resolved_ext.items() if binary]
            severity: Severity = "info" if available_ext else "error"
            findings: list[Finding] = [
                Finding(
                    rule_id="BI-PARSER-001",
                    layer="L2_STATIC",
                    scope="code",
                    severity=severity,
                    path="harness.yaml",
                    line=None,
                    message=(
                        "layer2_static.fabric_bi is enabled, but 'fabric_analyzer' could not be "
                        "imported from the active environment or repo src/."
                    ),
                    invariant="Enabled Fabric BI static checks require fabric_analyzer.tmdl and fabric_analyzer.pbir parsers.",
                    fix_hint=(
                        "Install fabric_analyzer (or ensure src/fabric_analyzer exists in repo_root).\n"
                        "Or disable layer2_static.fabric_bi in harness.yaml for non-Fabric repositories."
                    ),
                )
            ]
            if available_ext:
                models, reports = _resolve_target_artifacts(ctx, cfg, None)
                for model_dir in models:
                    for tool_name, binary in resolved_ext.items():
                        if binary:
                            findings.extend(
                                _run_external_bi_tool(
                                    tool_name,
                                    model_dir,
                                    ctx,
                                    cfg.external_tool_timeout_sec,
                                    resolved_binary=binary,
                                )
                            )
                for report_dir in reports:
                    for tool_name, binary in resolved_ext.items():
                        if binary and tool_name in {"pbiplint", "ripbi"}:
                            findings.extend(
                                _run_external_bi_tool(
                                    tool_name,
                                    report_dir,
                                    ctx,
                                    cfg.external_tool_timeout_sec,
                                    resolved_binary=binary,
                                )
                            )
            return findings

        models, reports = _resolve_target_artifacts(ctx, cfg, analyzer.pbir)
        findings = []
        resolved_tools: dict[str, str | None] = {}
        if ctx.mode == "full" and cfg.external_tools_enabled and (models or reports):
            resolved_tools = {tool: shutil.which(tool) for tool in cfg.external_tools}

        for model_dir in models:
            try:
                parsed = analyzer.tmdl.parse_model(model_dir)
            except Exception as exc:
                findings.append(
                    Finding(
                        rule_id="BI-TMDL-001",
                        layer="L2_STATIC",
                        scope="code",
                        severity="error",
                        path=ctx.rel_path(model_dir),
                        line=None,
                        message=f"Failed to parse semantic model root: {exc}",
                        invariant="Every .SemanticModel folder must contain a readable TMDL definition/ directory.",
                        fix_hint=f"Verify definition/ and .tmdl files exist under {ctx.rel_path(model_dir)}.",
                    )
                )
                continue

            doc_texts = {doc.relative_path: doc.text for doc in parsed.source.documents}
            doc_lines = _doc_lines_map(parsed)
            cf_inv = _CasefoldedInventory.build(parsed.inventory)
            findings.extend(
                _check_tmdl_structure_and_nameof(
                    ctx, cfg, model_dir, parsed, doc_lines, analyzer, cf_inv
                )
            )
            findings.extend(
                _check_dax_antipatterns(ctx, cfg, model_dir, parsed.inventory, doc_lines, analyzer)
            )
            findings.extend(
                _check_culture_qa_bindings(ctx, cfg, model_dir, parsed.inventory, doc_texts)
            )

            if resolved_tools:
                for tool_name, binary in resolved_tools.items():
                    if binary:
                        findings.extend(
                            _run_external_bi_tool(
                                tool_name,
                                model_dir,
                                ctx,
                                cfg.external_tool_timeout_sec,
                                resolved_binary=binary,
                            )
                        )

        for report_dir in reports:
            findings.extend(_check_report(ctx, cfg, report_dir, analyzer))
            if resolved_tools:
                for tool_name, binary in resolved_tools.items():
                    if binary and tool_name in {"pbiplint", "ripbi"}:
                        findings.extend(
                            _run_external_bi_tool(
                                tool_name,
                                report_dir,
                                ctx,
                                cfg.external_tool_timeout_sec,
                                resolved_binary=binary,
                            )
                        )

        return findings


class FabricBiDocSymbolsCheck:
    """Layer 2 check plugin verifying design-doc BI symbols against a target SemanticModel."""

    id: str = "fabric_bi_doc_symbols"
    layer: Layer = "L2_STATIC"
    scope: Scope = "docs"
    fast: bool = True
    file_scope: FileScope = "repo_wide"

    def effective_config_key(self, config: HarnessConfig, risk_tier: RiskTier) -> Any:
        return enabled_layer2_section(config, "fabric_bi")

    def _resolve_model_for_doc(self, rel_doc: str, cfg: FabricBiConfig) -> str | None:
        for doc_glob, model_rel in cfg.doc_symbol_targets:
            if match_glob(rel_doc, doc_glob):
                return model_rel
        return cfg.doc_symbol_target_model

    def run(self, ctx: CheckContext) -> list[Finding]:
        cfg = _parse_fabric_bi_config(ctx)
        if cfg is None or not cfg.doc_symbol_checks_enabled:
            return []
        if not cfg.doc_symbol_target_model and not cfg.doc_symbol_targets:
            return []

        doc_files = ctx.iter_files(include_globs=cfg.doc_symbol_paths)
        if not doc_files:
            return []

        analyzer = _load_fabric_analyzer(ctx.repo_root)
        if analyzer is None:
            return [
                Finding(
                    rule_id="BI-PARSER-001",
                    layer="L2_STATIC",
                    scope="docs",
                    severity="error",
                    path="harness.yaml",
                    line=None,
                    message=(
                        "BI-DOC-001 is configured with a target semantic model, but "
                        "'fabric_analyzer' is not importable."
                    ),
                    invariant="BI-DOC-001 requires fabric_analyzer.tmdl to verify documented symbols against the model.",
                    fix_hint="Install fabric_analyzer or clear doc_symbol_target_model in harness.yaml.",
                )
            ]

        inventory_cache: dict[Path, Any] = {}
        findings: list[Finding] = []

        for doc_path in doc_files:
            rel_doc = ctx.rel_path(doc_path)
            model_rel = self._resolve_model_for_doc(rel_doc, cfg)
            if not model_rel:
                continue
            model_dir = Path(model_rel)
            if not model_dir.is_absolute():
                model_dir = ctx.repo_root / model_dir
            resolved_model = model_dir.resolve()

            if not resolved_model.is_dir():
                findings.append(
                    Finding(
                        rule_id="BI-DOC-001",
                        layer="L2_STATIC",
                        scope="docs",
                        severity="error",
                        path=rel_doc,
                        line=None,
                        message=(
                            f"Configured doc_symbol_target_model {model_rel!r} does not exist on disk."
                        ),
                        invariant="BI-DOC-001 target SemanticModel directory must exist when configured.",
                        fix_hint="Fix doc_symbol_target_model in harness.yaml so it points to a real .SemanticModel folder.",
                    )
                )
                continue

            if resolved_model not in inventory_cache:
                try:
                    inventory_cache[resolved_model] = analyzer.tmdl.parse_model(
                        resolved_model
                    ).inventory
                except Exception as exc:
                    findings.append(
                        Finding(
                            rule_id="BI-DOC-001",
                            layer="L2_STATIC",
                            scope="docs",
                            severity="error",
                            path=rel_doc,
                            line=None,
                            message=f"Could not parse target model {model_rel!r}: {exc}",
                            invariant="BI-DOC-001 target SemanticModel must be parseable TMDL.",
                            fix_hint=f"Verify TMDL files under {model_rel!r}.",
                        )
                    )
                    continue

            probe = probe_doc_symbols(
                doc_path,
                resolved_model,
                repo_root=ctx.repo_root,
                inventory=inventory_cache[resolved_model],
                measure_name_regex=cfg.doc_symbol_measure_regex,
            )

            for hit in probe.absent:
                findings.append(
                    Finding(
                        rule_id="BI-DOC-001",
                        layer="L2_STATIC",
                        scope="docs",
                        severity="error",
                        path=rel_doc,
                        line=hit.line,
                        message=(
                            f"BI symbol {hit.symbol!r} is absent from target model "
                            f"{probe.model_root} (summary: present={len(probe.present)}, "
                            f"absent={len(probe.absent)})."
                        ),
                        invariant="Documented BI Table[Column] and measure symbols must match the configured target SemanticModel.",
                        fix_hint=(
                            f"Verify whether {hit.symbol!r} is unimplemented, renamed, or targets a different SemanticModel.\n"
                            "Update the design doc symbol or implementation status based on the live model probe."
                        ),
                    )
                )

            if probe.present and not probe.absent:
                findings.append(
                    Finding(
                        rule_id="BI-DOC-001",
                        layer="L2_STATIC",
                        scope="docs",
                        severity="info",
                        path=rel_doc,
                        line=None,
                        message=(
                            f"BI symbol probe against {probe.model_root}: "
                            f"present={len(probe.present)}, absent=0."
                        ),
                        invariant="Design docs report factual BI symbol presence against the target SemanticModel.",
                        fix_hint="No action required; all probed BI symbols exist in the target model.",
                    )
                )

        return findings


CHECKS = (
    FabricBiCodeCheck(),
    FabricBiDocSymbolsCheck(),
)
