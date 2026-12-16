"""Layer 2 pure-stdlib documentation evidence, register schema, math, and doc-class checks."""

from __future__ import annotations

import hashlib
import os
import re
import subprocess
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal, Mapping, Sequence

from harness.core.config import ConfigError, parse_yaml_stdlib
from harness.core.schema import (
    DEFAULT_IGNORED_DIRS,
    CheckContext,
    CheckPlugin,
    FileScope,
    Finding,
    HarnessConfig,
    Layer,
    RiskTier,
    Scope,
    Severity,
    match_glob,
    normalize_posix_path,
    path_is_file_safe,
    read_text_safe,
)

StatusKind = Literal["current", "superseded", "doubtful", "unknown", "invalid"]

_DEFAULT_DOC_PATHS: tuple[str, ...] = (
    "docs/reports/**/*.md",
    "docs/research/**/*.md",
    "docs/design/**/*.md",
)
_DEFAULT_EVIDENCE_ENTRIES_GLOB = "evidence/entries/*.yaml"
_DEFAULT_ALLOWED_STATUSES: tuple[str, ...] = (
    "current",
    "superseded",
    "doubtful",
    "chưa rõ",
    "unknown",
)
_DEFAULT_TAGS_PATTERN = (
    r"(\[n=\d+\]|\[ESTIMATE\]|\[HYPOTHESIS\]|\[TARGET\]|\[CONST\]|"
    r"\[EXTRAPOLATION\]|\[SPEC\]|\[cited\]|evidence/raw/|verify/runs/|tests/e2e/results/)"
)
_DEFAULT_ID_PATTERN = (
    r"(?<![A-Za-z0-9_./-])(L\d{3}|C\d{2}|[ELCPS]-\d{3,5})(?!(?:[A-Za-z0-9_/-]|\.[A-Za-z0-9_]))"
)
_DEFAULT_RFC_FORBID_LANGS: tuple[str, ...] = (
    "sql",
    "tsql",
    "sparksql",
    "duckdb",
    "plsql",
    "dax",
    "python",
    "py",
)
_DEFAULT_MISSING_RAW_MARKERS: tuple[str, ...] = (
    "chưa kèm file raw",
    "chưa kèm raw",
    "chưa có file raw",
    "chưa có raw",
    "không có raw",
    "chưa có dữ liệu thô",
    "chưa có file dữ liệu thô",
    "chưa có file đo thô",
    "missing raw",
    "no raw file",
    "no raw data",
)

_CONTROL_LINE_BREAKS: tuple[str, ...] = ("\x0c", "\x0b", "\x85", "\u2028", "\u2029")
_FENCE_OPEN_RE = re.compile(r"^[ \t]*(`{3,}|~{3,})([^\n]*)$")
_HEADING_RE = re.compile(r"^[ \t]*(#{1,6})\s+(.+?)\s*#*\s*$")
_TABLE_SEP_RE = re.compile(
    r"^[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)*\|?[ \t]*$"
)
_UNESCAPED_PIPE_RE = re.compile(r"(?<!\\)\|")
_STATUS_DELIM_CHARS = frozenset(" \t—–-(;,→:[/")
_REGISTER_ID_ROW_RE = re.compile(r"^(?:L\d{3}|C\d{2}|[ELCPS]-\d{3,5})$")
_CHECKLIST_C_SINGLE_RE = re.compile(r"(?<![A-Za-z0-9_-])C[1-9](?![A-Za-z0-9_-])")
_HISTORICAL_HEADING_RE = re.compile(
    r"\b(historical|superseded|appendix|deprecated|changelog)\b|"
    r"(lịch sử|mâu thuẫn)",
    re.IGNORECASE,
)
_EXPLICIT_CAVEAT_RE = re.compile(
    r"(?i)(\[(?:historical|superseded|doubtful)\b|\bsuperseded\b|\bdoubtful\b|"
    r"\bdeprecated\b|\binvalidated\b|\bdo not quote\b|\breplaced by\b|"
    r"đã thay thế|đã bị thay|nghi ngờ|đã hủy|đã huỷ)"
)
_DO_NOT_USE_PREFIX_RE = re.compile(
    r"(?i)không dùng\s+(?:(?:số|kết quả|dòng|mã|lượt|run|giá trị|bằng chứng)\s+)?"
    r"(?:(?:ở|tại|từ|của)\s+)?[*`'\"(\[]*$"
)
_DO_NOT_USE_SUFFIX_RE = re.compile(
    r"(?i)(?:^|[\s(\[—–:,/-])không dùng(?:\s+(?:nữa|được))?(?:[\s)\].;,!?:—–-]|$)"
)
_LEFT_CLAUSE_SPLIT_RE = re.compile(r"(?:[;!?|)\]]|,(?!\d)|\.(?:\s|$)|→|->)")
_RIGHT_CLAUSE_SPLIT_RE = re.compile(r"(?:[;!?|]|,(?!\d)|\.(?:\s|$))")
_SUPERSEDED_WORD_RE = re.compile(r"(?i)\bsuperseded\b")
_DOUBTFUL_WORD_RE = re.compile(r"(?i)\bdoubtful\b")
_AS_BUILT_HEADING_RE = re.compile(r"(?i)\bas[- ]built\b")

_HTTP_URL_RE = re.compile(r"https?://[^\s)\]>]+")
_INLINE_BACKTICK_RE = re.compile(r"`([^`\n]+)`")
_AFTER_MULT_RE = re.compile(r"^\s*(?:[A-Z0-9]|[\u3040-\u9fff])")
_EXTRAP_TAG_RE = re.compile(r"(?i)\[(?:estimate|extrapolation|hypothesis|ước lượng)\]")
_METRIC_HINTS: tuple[str, ...] = (
    "%",
    "×",
    "ms",
    "MB",
    "MiB",
    "GB",
    "GiB",
    "KB",
    "KiB",
    "TB",
    "TiB",
    "CU",
    "USD",
    "/s",
)
_EXTRAP_HINTS: tuple[str, ...] = (
    "prod",
    "customer",
    "khách",
    "scale",
    "savings",
    "save",
    "tiết kiệm",
)

_METRIC_CLAIM_RE = re.compile(
    r"(?<![A-Za-z0-9_./-])"
    r"(?P<prefix>[+\-−~≈])?"
    r"(?P<num>\d[\d,]*(?:\.\d+)?(?:\s*[–\-]\s*\d[\d,]*(?:\.\d+)?)?)"
    r"(?P<space>\s*)"
    r"(?P<unit>CU-s|CU\(s\)|CU-ms|mCU-s|ms|MB|MiB|GB|GiB|KB|KiB|TB|TiB|"
    r"req/s|rows/s|q/s|USD|%|×)"
    r"(?![A-Za-z0-9_])"
)
_QUOTED_LITERAL_RE = re.compile(r'"[^"\n]{1,32}"')
_MD_LINK_RE = re.compile(r"!?\[[^\]]*\]\(([^)\s]+)")
_REPO_DOC_REF_RE = re.compile(
    r"(?i)(?:\b(?:docs|evidence|verify/runs|verify/evidence_packets|tests/e2e/results)/[^\s`'\")]+|"
    r"\b(?:reports|research|design)/\d+[a-z0-9_.-]*|"
    r"\b(?:report|research|design)\s+\d+\b|"
    r"\b(?:commit|sha)\s+`?[0-9a-f]{7,40}`?)"
)
_EPISTEMIC_TAG_RE = re.compile(
    r"(?i)\[(?:estimate|hypothesis|target|const|extrapolation|spec|cited|ước lượng|n=\d+)\]"
)
_THRESHOLD_BEFORE_RE = re.compile(r"(?:<=|>=|≤|≥|<|>|±|=)\s*[*`]*$")
_EXACT_PARITY_PCT_RE = re.compile(
    r"(?i)(?:khớp|giữ nguyên|match(?:es|ed)?|identical|parity|accuracy|exact)\s*[*`]*$"
)
_ARITHMETIC_EXAMPLE_RE = re.compile(
    r"(?i)(?:\b(?:ví dụ|vd|e\.g\.|for example|example)\b.*=|"
    r"\d+\s*[×x*]\s*\d+\s*=)"
)
_ILLUSTRATIVE_TABLE_CAPTION_RE = re.compile(
    r"(?i)^\*?(?:minh họa|dải\s+\d+\s+bậc|kết quả trên cùng|example|illustration|sample)\b"
)
_VISUAL_SPEC_HEADER_RE = re.compile(r"(?i)(mã màu|độ đậm|opacity|color|hex|bậc)")

_DELTA_NUM_PAT = r"[+\-−]?\d[\d,]*(?:\.\d+)?"
_DELTA_UNIT_PAT = r"(?i:CU-s|CU\(s\)|CU-ms|mCU-s)|ms|s|min|MB|MiB|GB|GiB|KB|KiB|TB|TiB|B"
_DELTA_TRAILING_RE = re.compile(
    r"(?<![A-Za-z0-9_./-])"
    rf"(?P<a>{_DELTA_NUM_PAT})\s*"
    rf"(?P<ua>{_DELTA_UNIT_PAT})?"
    r"[*`]*\s*(?:->|→)\s*[*`]*"
    rf"(?P<b>{_DELTA_NUM_PAT})\s*"
    rf"(?P<ub>{_DELTA_UNIT_PAT})?"
    r"[*`]*\s*\(\s*"
    r"(?:[^()|;]{0,36}?,\s*)?"
    r"[*`]*(?P<pct>[+\-−]\d+(?:\.\d+)?)\s*%[*`]*"
    r"(?:\s|[,;)])"
)
_DELTA_LEADING_RE = re.compile(
    r"[*`]*(?P<pct>[+\-−]\d+(?:\.\d+)?)\s*%[*`]*\s*\(\s*[*`]*"
    rf"(?P<a>{_DELTA_NUM_PAT})\s*"
    rf"(?P<ua>{_DELTA_UNIT_PAT})?"
    r"[*`]*\s*(?:->|→)\s*[*`]*"
    rf"(?P<b>{_DELTA_NUM_PAT})\s*"
    rf"(?P<ub>{_DELTA_UNIT_PAT})?"
    r"[*`]*\s*\)"
)
_MIXED_UNIT_COMPARE_RE = re.compile(
    r"(?<![A-Za-z0-9_./-])"
    r"(?P<a>\d[\d,]*(?:\.\d+)?)\s*"
    r"(?P<ua>CU-s|CU\(s\)|CU-ms|mCU-s|MB|MiB|GB|GiB|KB|KiB|TB|TiB)"
    r"[*`]*\s*(?:->|→|\bvs\.?\b|\bto\b)\s*[*`]*"
    r"(?P<b>\d[\d,]*(?:\.\d+)?)\s*"
    r"(?P<ub>CU-s|CU\(s\)|CU-ms|mCU-s|MB|MiB|GB|GiB|KB|KiB|TB|TiB)"
    r"(?![A-Za-z0-9_])",
    re.IGNORECASE,
)
_CU_S_VAL_RE = re.compile(
    r"(?<![A-Za-z0-9_])\d[\d,]*(?:\.\d+)?\s*(?:CU-s|CU\(s\))(?![A-Za-z0-9_])",
    re.IGNORECASE,
)
_CU_MS_VAL_RE = re.compile(
    r"(?<![A-Za-z0-9_])\d[\d,]*(?:\.\d+)?\s*(?:CU-ms|mCU-s)(?![A-Za-z0-9_])",
    re.IGNORECASE,
)
_UNIT_CONVERSION_EQ_RE = re.compile(
    r"(?i)1\s*(?:CU-s|CU\(s\))\s*[=≈]\s*1[,.]?000\s*(?:CU-ms|mCU-s)"
)

_LAB_CONTEXT_RE = re.compile(r"(?i)\b(?:lab|dummy|local|prototype)\b")
_PROD_EXTRAP_TARGET_RE = re.compile(
    r"(?i)("
    r"\bin\s+production\b|\bprod(?:uction)?\s+(?:capacity|tenant|savings|workload|environment)\b|"
    r"\bcustomer\s+(?:tenant|prod|production|capacity|savings)\b|"
    r"\bat\s+F\d+\s+scale\b|\bmonthly\s+savings\b|\bwill\s+save\s+(?:\$|USD|\d)|"
    r"\b(?:sav(?:e|es|ing|ings)|reduc(?:e|es|ing|tion)|cut(?:s|ting)?)\b[^\n.;]{0,40}?"
    r"\b(?:for|on|in)\s+(?:the\s+)?(?:customers?|prod(?:uction)?)\b|"
    r"tiết kiệm\s+(?:[^\n.;]{0,40}?\s+)?(?:ở|tại|trên|cho)\s+(?:khách|prod|production|dev/prod)|"
    r"(?:giảm|cắt)\s+[^\n.;]{0,40}?(?:ở|tại|trên|cho)\s+(?:khách|prod|production)|"
    r"(?:chuyển|đưa)\s+sang\s+(?:khách|prod)[^\n.;]{0,40}?(?:tiết kiệm|giảm)"
    r")"
)
_SAVINGS_CLAIM_RE = re.compile(
    r"(?i)(?:\bsav(?:e|es|ing|ings)\b|\breduc(?:e|es|tion)\b|\bcut(?:s|ting)?\b|"
    r"tiết kiệm|giảm|cắt|\$|USD|%|\bCU-s\b|\bCU\(s\)\b)"
)
_EXTRAP_NEGATION_RE = re.compile(
    r"(?i)(?:không bao giờ|không chứng minh|không tác động|không phải|không chuyển|"
    r"không so được|chưa chứng minh|chỉ đo ở lab|chỉ triển khai và kiểm chứng trên môi trường lab|"
    r"\bdo not extrapolate\b|\bcannot prove\b|\bnever proves?\b|\bnot prove\b|\blab[- ]only\b)"
)

_UNIT_SCALES: dict[str, tuple[str, float]] = {
    "cu-s": ("cu", 1.0),
    "cu(s)": ("cu", 1.0),
    "cu-ms": ("cu", 0.001),
    "mcu-s": ("cu", 0.001),
    "ms": ("time", 0.001),
    "s": ("time", 1.0),
    "min": ("time", 60.0),
    "b": ("bytes_dec", 1.0),
    "kb": ("bytes_dec", 1_000.0),
    "mb": ("bytes_dec", 1_000_000.0),
    "gb": ("bytes_dec", 1_000_000_000.0),
    "tb": ("bytes_dec", 1_000_000_000_000.0),
    "kib": ("bytes_bin", 1024.0),
    "mib": ("bytes_bin", 1024.0**2),
    "gib": ("bytes_bin", 1024.0**3),
    "tib": ("bytes_bin", 1024.0**4),
}


@dataclass(frozen=True)
class AppendOnlyRule:
    path: str
    immutable_columns: tuple[str, ...]
    supersede_token: str = "superseded →"


@dataclass(frozen=True)
class DocEvidenceConfig:
    paths: tuple[str, ...] = _DEFAULT_DOC_PATHS
    register_paths: tuple[str, ...] = ()
    evidence_entries_glob: str = _DEFAULT_EVIDENCE_ENTRIES_GLOB
    allowed_statuses: tuple[str, ...] = _DEFAULT_ALLOWED_STATUSES
    canonical_register_path: str | None = None
    allowed_models: tuple[str, ...] = ()
    forbid_abbreviations_in_model_col: tuple[str, ...] = ()
    append_only_tables: tuple[AppendOnlyRule, ...] = ()
    require_tags_pattern: re.Pattern[str] = field(
        default_factory=lambda: re.compile(_DEFAULT_TAGS_PATTERN)
    )
    id_pattern: re.Pattern[str] = field(default_factory=lambda: re.compile(_DEFAULT_ID_PATTERN))
    lab_paths: tuple[str, ...] = ("docs/reports/**/*.md",)
    forbid_lab_savings_without_estimate: bool = True
    math_pct_tolerance_pp: float = 0.2
    missing_raw_markers: tuple[str, ...] = _DEFAULT_MISSING_RAW_MARKERS
    rfc_forbid_code_langs: frozenset[str] = frozenset(_DEFAULT_RFC_FORBID_LANGS)
    enforce_accepted_adr_immutable: bool = True
    bare_numeric_exclude_globs: tuple[str, ...] = ()
    check_doc_class: bool = True


@dataclass(frozen=True)
class CodeFence:
    start_line: int
    end_line: int
    language: str
    lines: tuple[str, ...]


@dataclass(frozen=True)
class TableRow:
    line: int
    raw_line: str
    cells: tuple[str, ...]
    has_control_break: bool
    cols_before_control_break: int | None


@dataclass(frozen=True)
class MarkdownTable:
    header_line: int
    headers: tuple[str, ...]
    rows: tuple[TableRow, ...]
    caption_line: str


@dataclass(frozen=True)
class ParsedMarkdown:
    rel_path: str
    lines: tuple[str, ...]
    frontmatter: dict[str, Any]
    frontmatter_error: str | None
    frontmatter_end_line: int
    code_fences: tuple[CodeFence, ...]
    fence_lines: frozenset[int]
    headings: tuple[tuple[int, int, str], ...]
    tables: tuple[MarkdownTable, ...]
    table_header_lines: frozenset[int]
    table_sep_lines: frozenset[int]
    table_row_lines: dict[int, tuple[MarkdownTable, TableRow]]


@dataclass(frozen=True)
class RegisterEntry:
    entry_id: str
    source_path: str
    line: int
    status_raw: str
    status_kind: StatusKind
    model_raw: str
    source_cell: str
    has_missing_raw: bool
    missing_raw_reason: str
    environment: str
    superseded_by: str | None = None
    raw_artifact_paths: tuple[str, ...] = ()


def _str_tuple(raw: Any, default: Sequence[str] = ()) -> tuple[str, ...]:
    if raw is None:
        return tuple(default)
    if isinstance(raw, (list, tuple)):
        return tuple(str(x) for x in raw if isinstance(x, (str, int, float)))
    return tuple(default)


def parse_doc_evidence_config(layer2_static: dict[str, Any]) -> DocEvidenceConfig:
    """Parse layer2_static.doc_evidence into a typed DocEvidenceConfig at the boundary."""
    section = layer2_static.get("doc_evidence")
    if not isinstance(section, dict):
        return DocEvidenceConfig()

    paths = _str_tuple(section.get("paths"), _DEFAULT_DOC_PATHS)
    allowed_statuses = _str_tuple(section.get("allowed_statuses"), _DEFAULT_ALLOWED_STATUSES)
    evidence_entries_glob = str(
        section.get("evidence_entries_glob") or _DEFAULT_EVIDENCE_ENTRIES_GLOB
    )

    canonical_raw = section.get("canonical_model_names")
    canonical_register_path: str | None = None
    allowed_models: tuple[str, ...] = ()
    forbid_abbrs: tuple[str, ...] = ()
    if isinstance(canonical_raw, dict):
        reg_p = canonical_raw.get("register_path")
        if isinstance(reg_p, str) and reg_p.strip():
            canonical_register_path = normalize_posix_path(reg_p.strip())
        allowed_models = _str_tuple(canonical_raw.get("allowed_models"))
        forbid_abbrs = _str_tuple(canonical_raw.get("forbid_abbreviations_in_model_col"))

    append_rules: list[AppendOnlyRule] = []
    raw_append = section.get("append_only_tables")
    if isinstance(raw_append, list):
        for item in raw_append:
            if not isinstance(item, dict):
                continue
            item_path = item.get("path")
            if not isinstance(item_path, str) or not item_path.strip():
                continue
            append_rules.append(
                AppendOnlyRule(
                    path=normalize_posix_path(item_path.strip()),
                    immutable_columns=_str_tuple(item.get("immutable_columns")),
                    supersede_token=str(item.get("supersede_token") or "superseded →"),
                )
            )

    register_paths_list: list[str] = []
    for candidate in _str_tuple(section.get("register_paths")):
        norm = normalize_posix_path(candidate)
        if norm and norm not in register_paths_list:
            register_paths_list.append(norm)
    if canonical_register_path and canonical_register_path not in register_paths_list:
        register_paths_list.append(canonical_register_path)
    for rule in append_rules:
        if rule.path and rule.path not in register_paths_list:
            register_paths_list.append(rule.path)

    tags_pat_str = section.get("require_tags_pattern")
    try:
        tags_re = re.compile(
            tags_pat_str if isinstance(tags_pat_str, str) and tags_pat_str else _DEFAULT_TAGS_PATTERN
        )
    except re.error:
        tags_re = re.compile(_DEFAULT_TAGS_PATTERN)

    id_pat_str = section.get("id_pattern")
    try:
        id_re = re.compile(
            id_pat_str if isinstance(id_pat_str, str) and id_pat_str else _DEFAULT_ID_PATTERN
        )
    except re.error:
        id_re = re.compile(_DEFAULT_ID_PATTERN)

    lab_guard = section.get("lab_vs_customer_guard")
    lab_paths: tuple[str, ...] = ("docs/reports/**/*.md",)
    forbid_lab_savings = True
    if isinstance(lab_guard, dict):
        lab_paths = _str_tuple(lab_guard.get("lab_paths"), lab_paths)
        if "forbid_lab_savings_claim_without_estimate_tag" in lab_guard:
            forbid_lab_savings = bool(lab_guard["forbid_lab_savings_claim_without_estimate_tag"])

    tol_raw = section.get("math_pct_tolerance_pp", 0.2)
    try:
        math_tol = float(tol_raw)
    except (TypeError, ValueError):
        math_tol = 0.2

    missing_raw_markers = _str_tuple(
        section.get("missing_raw_markers"), _DEFAULT_MISSING_RAW_MARKERS
    )
    bare_numeric_exclude_globs = _str_tuple(section.get("bare_numeric_exclude_globs"))

    doc_class_raw = section.get("doc_class_guard")
    check_doc_class = True
    rfc_langs = frozenset(_DEFAULT_RFC_FORBID_LANGS)
    adr_immutable = True
    if isinstance(doc_class_raw, dict):
        if "enabled" in doc_class_raw:
            check_doc_class = bool(doc_class_raw["enabled"])
        if "rfc_forbid_code_langs" in doc_class_raw:
            rfc_langs = frozenset(
                lang.lower() for lang in _str_tuple(doc_class_raw.get("rfc_forbid_code_langs"))
            )
        if "enforce_accepted_adr_immutable" in doc_class_raw:
            adr_immutable = bool(doc_class_raw["enforce_accepted_adr_immutable"])

    return DocEvidenceConfig(
        paths=paths,
        register_paths=tuple(register_paths_list),
        evidence_entries_glob=evidence_entries_glob,
        allowed_statuses=allowed_statuses,
        canonical_register_path=canonical_register_path,
        allowed_models=allowed_models,
        forbid_abbreviations_in_model_col=forbid_abbrs,
        append_only_tables=tuple(append_rules),
        require_tags_pattern=tags_re,
        id_pattern=id_re,
        lab_paths=lab_paths,
        forbid_lab_savings_without_estimate=forbid_lab_savings,
        math_pct_tolerance_pp=math_tol,
        missing_raw_markers=missing_raw_markers,
        rfc_forbid_code_langs=rfc_langs,
        enforce_accepted_adr_immutable=adr_immutable,
        bare_numeric_exclude_globs=bare_numeric_exclude_globs,
        check_doc_class=check_doc_class,
    )


def _split_md_row(line: str) -> tuple[str, ...]:
    stripped = line.strip()
    if stripped.startswith("|"):
        stripped = stripped[1:]
    if stripped.endswith("|") and not stripped.endswith(r"\|"):
        stripped = stripped[:-1]
    esc_parts = _UNESCAPED_PIPE_RE.split(stripped)
    return tuple(part.replace(r"\|", "|").strip() for part in esc_parts)


def _match_fence_open(line: str) -> tuple[str, int, str] | None:
    """Match a CommonMark §4.5 code fence opener; backtick fences disallow backticks in info."""
    m = _FENCE_OPEN_RE.match(line)
    if not m:
        return None
    marker = m.group(1)
    info = m.group(2)
    if marker[0] == "`" and "`" in info:
        return None
    return marker[0], len(marker), info.strip()


def _parse_frontmatter(lines: Sequence[str]) -> tuple[dict[str, Any], int, str | None]:
    if not lines:
        return {}, 0, None
    first = lines[0].lstrip("\ufeff").strip()
    if first != "---":
        return {}, 0, None
    for idx in range(1, len(lines)):
        if lines[idx].strip() in ("---", "..."):
            body = "\n".join(lines[1:idx])
            try:
                parsed = parse_yaml_stdlib(body)
            except ConfigError as exc:
                return {}, idx + 1, str(exc)
            if parsed is None:
                return {}, idx + 1, None
            if not isinstance(parsed, dict):
                return {}, idx + 1, f"Frontmatter must be a YAML mapping, got {type(parsed).__name__}"
            return parsed, idx + 1, None
    return {}, 0, None


def parse_markdown(text: str, rel_path: str) -> ParsedMarkdown:
    """Parse frontmatter, code fences, headings, and GFM tables in one linear pass."""
    if text.startswith("\ufeff"):
        text = text[1:]
    raw_lines = tuple(line.rstrip("\r") for line in text.split("\n"))
    frontmatter, fm_end_line, fm_error = _parse_frontmatter(raw_lines)

    code_fences: list[CodeFence] = []
    fence_lines_set: set[int] = set()
    headings: list[tuple[int, int, str]] = []

    n = len(raw_lines)
    idx = fm_end_line
    while idx < n:
        line = raw_lines[idx]
        fence_open = _match_fence_open(line)
        if fence_open is not None:
            fence_char, fence_len, info = fence_open
            lang = info.split()[0].lower() if info else ""
            start_line = idx + 1
            fence_lines_set.add(start_line)
            content: list[str] = []
            idx += 1
            end_line = start_line
            while idx < n:
                end_line = idx + 1
                fence_lines_set.add(end_line)
                cur = raw_lines[idx]
                cur_s = cur.strip()
                if (
                    len(cur_s) >= fence_len
                    and set(cur_s) == {fence_char}
                ):
                    idx += 1
                    break
                content.append(cur)
                idx += 1
            code_fences.append(
                CodeFence(
                    start_line=start_line,
                    end_line=end_line,
                    language=lang,
                    lines=tuple(content),
                )
            )
            continue

        m_head = _HEADING_RE.match(line)
        if m_head:
            headings.append((idx + 1, len(m_head.group(1)), m_head.group(2).strip()))
        idx += 1

    tables: list[MarkdownTable] = []
    table_header_lines: set[int] = set()
    table_sep_lines: set[int] = set()
    table_row_lines: dict[int, tuple[MarkdownTable, TableRow]] = {}

    idx = fm_end_line
    while idx + 1 < n:
        line_no = idx + 1
        if line_no in fence_lines_set or (line_no + 1) in fence_lines_set:
            idx += 1
            continue
        cur = raw_lines[idx]
        nxt = raw_lines[idx + 1]
        if "|" in cur and "|" in nxt and _TABLE_SEP_RE.match(nxt):
            headers = _split_md_row(cur)
            caption = ""
            for back in range(idx - 1, max(fm_end_line - 1, idx - 4), -1):
                prev = raw_lines[back].strip()
                if prev:
                    caption = prev
                    break
            table_header_lines.add(line_no)
            table_sep_lines.add(line_no + 1)
            rows: list[TableRow] = []
            j = idx + 2
            while j < n:
                r_line_no = j + 1
                if r_line_no in fence_lines_set:
                    break
                r_raw = raw_lines[j]
                if not r_raw.strip() or "|" not in r_raw:
                    break
                if _TABLE_SEP_RE.match(r_raw):
                    break
                cells = _split_md_row(r_raw)
                ctrl_positions = [r_raw.find(ch) for ch in _CONTROL_LINE_BREAKS if ch in r_raw]
                has_ctrl = bool(ctrl_positions)
                cols_before: int | None = None
                if has_ctrl:
                    first_pos = min(ctrl_positions)
                    prefix_cells = _split_md_row(r_raw[:first_pos])
                    cols_before = len(prefix_cells)
                rows.append(
                    TableRow(
                        line=r_line_no,
                        raw_line=r_raw,
                        cells=cells,
                        has_control_break=has_ctrl,
                        cols_before_control_break=cols_before,
                    )
                )
                j += 1
            table = MarkdownTable(
                header_line=line_no,
                headers=headers,
                rows=tuple(rows),
                caption_line=caption,
            )
            tables.append(table)
            for row in table.rows:
                table_row_lines[row.line] = (table, row)
            idx = j
            continue
        idx += 1

    return ParsedMarkdown(
        rel_path=rel_path,
        lines=raw_lines,
        frontmatter=frontmatter,
        frontmatter_error=fm_error,
        frontmatter_end_line=fm_end_line,
        code_fences=tuple(code_fences),
        fence_lines=frozenset(fence_lines_set),
        headings=tuple(headings),
        tables=tuple(tables),
        table_header_lines=frozenset(table_header_lines),
        table_sep_lines=frozenset(table_sep_lines),
        table_row_lines=table_row_lines,
    )


def _classify_status(status_raw: str, allowed_statuses: Sequence[str]) -> StatusKind:
    s = status_raw.strip().lower()
    if not s:
        return "invalid"
    for allowed in allowed_statuses:
        token = allowed.strip().lower()
        if not token:
            continue
        if s == token or (s.startswith(token) and s[len(token)] in _STATUS_DELIM_CHARS):
            if token == "current":
                return "current"
            if token == "superseded":
                return "superseded"
            if token == "doubtful":
                return "doubtful"
            return "unknown"
    return "invalid"


def _find_missing_raw_marker(text: str, markers: Sequence[str]) -> str | None:
    lower = text.lower()
    for marker in markers:
        if marker.lower() in lower:
            return marker
    return None


def _col_index(headers: Sequence[str], names: frozenset[str]) -> int | None:
    for idx, header in enumerate(headers):
        if header.strip().lower() in names:
            return idx
    return None


def _is_register_id_table(table: MarkdownTable) -> bool:
    if not table.headers:
        return False
    first = table.headers[0].strip().lower()
    return first == "id"


def _row_env_from_id(entry_id: str, heading: str) -> str:
    if entry_id.startswith("L"):
        return "lab"
    if entry_id.startswith("C") and not entry_id.startswith("C-"):
        return "customer"
    low = heading.lower()
    if "customer" in low or "khách" in low:
        return "customer"
    if "lab" in low:
        return "lab"
    return "unknown"


def _active_heading_for_line(headings: Sequence[tuple[int, int, str]], line_no: int) -> str:
    active = ""
    for h_line, _level, text in headings:
        if h_line > line_no:
            break
        active = text
    return active


def _iter_glob_files(
    ctx: CheckContext,
    globs: Sequence[str],
    *,
    respect_changed_only: bool = True,
) -> list[Path]:
    """Walk only concrete glob prefixes when possible to keep full-repo doc checks fast."""
    if not globs:
        return []
    if respect_changed_only and ctx.changed_only:
        return ctx.iter_files(include_globs=globs)

    prefixes: list[Path] = []
    fallback_full = False
    for pat in globs:
        norm = pat.replace("\\", "/").lstrip("./")
        parts = norm.split("/")
        concrete: list[str] = []
        for part in parts:
            if any(ch in part for ch in "*?["):
                break
            concrete.append(part)
        if not concrete:
            fallback_full = True
            break
        prefixes.append(ctx.repo_root.joinpath(*concrete))

    if fallback_full:
        return ctx.iter_files(include_globs=globs)

    seen: set[str] = set()
    matched: list[Path] = []
    for base in prefixes:
        if base.is_file():
            rel = normalize_posix_path(base, ctx.repo_root)
            if rel not in seen and any(match_glob(rel, g) for g in globs):
                seen.add(rel)
                matched.append(base)
        elif base.is_dir():
            for dirpath, dirnames, filenames in os.walk(base):
                dirnames[:] = sorted(d for d in dirnames if d not in DEFAULT_IGNORED_DIRS)
                cur = Path(dirpath)
                for fname in sorted(filenames):
                    full = cur / fname
                    rel = normalize_posix_path(full, ctx.repo_root)
                    if rel not in seen and any(match_glob(rel, g) for g in globs):
                        seen.add(rel)
                        matched.append(full)
    matched.sort(key=lambda p: normalize_posix_path(p, ctx.repo_root))
    return matched


def _git_modified_paths(repo_root: Path) -> frozenset[str]:
    if not (repo_root / ".git").exists():
        return frozenset()
    try:
        proc = subprocess.run(
            ["git", "-c", "core.quotepath=false", "diff", "--name-only", "--relative", "--no-renames", "HEAD"],
            cwd=str(repo_root),
            capture_output=True,
            timeout=10,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return frozenset()
    if proc.returncode != 0:
        return frozenset()
    text = proc.stdout.decode("utf-8", errors="replace")
    return frozenset(normalize_posix_path(line.strip()) for line in text.splitlines() if line.strip())


def _git_show_head(repo_root: Path, rel_path: str) -> str | None:
    if not (repo_root / ".git").exists():
        return None
    posix = normalize_posix_path(rel_path)
    try:
        proc = subprocess.run(
            ["git", "show", f"HEAD:{posix}"],
            cwd=str(repo_root),
            capture_output=True,
            timeout=10,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0:
        return None
    return proc.stdout.decode("utf-8", errors="replace")


def _load_registry_and_check_registers(
    ctx: CheckContext,
    cfg: DocEvidenceConfig,
    *,
    git_modified: frozenset[str] | None = None,
) -> tuple[dict[str, RegisterEntry], list[Finding], dict[str, ParsedMarkdown]]:
    """Load Markdown registers + YAML entries and emit DOC-REG-001..004 & ledger DOC-EV-003."""
    registry: dict[str, RegisterEntry] = {}
    findings: list[Finding] = []
    parsed_registers: dict[str, ParsedMarkdown] = {}

    target_set = set(ctx.target_files) if ctx.changed_only else None

    for rel_reg in cfg.register_paths:
        reg_file = ctx.repo_root / rel_reg
        if not reg_file.is_file():
            continue
        text = read_text_safe(reg_file)
        parsed = parse_markdown(text, rel_reg)
        parsed_registers[rel_reg] = parsed
        emit_for_reg = target_set is None or rel_reg in target_set

        for table in parsed.tables:
            if not _is_register_id_table(table):
                continue
            expected_cols = len(table.headers)
            model_idx = _col_index(table.headers, frozenset({"model"}))
            status_idx = _col_index(table.headers, frozenset({"trạng thái", "status"}))
            source_idx = _col_index(
                table.headers, frozenset({"nguồn", "nguồn doc", "source", "raw", "raw_artifacts"})
            )

            for row in table.rows:
                row_id = row.cells[0] if row.cells else ""
                if not _REGISTER_ID_ROW_RE.match(row_id):
                    continue

                if emit_for_reg:
                    if row.has_control_break:
                        cols_seen = (
                            row.cols_before_control_break
                            if row.cols_before_control_break is not None
                            else len(row.cells)
                        )
                        findings.append(
                            Finding(
                                rule_id="DOC-REG-001",
                                layer="L2_STATIC",
                                scope="docs",
                                severity="error",
                                path=rel_reg,
                                line=row.line,
                                message=(
                                    f"Register row '{row_id}' contains an embedded control line-break "
                                    f"character (splits line-oriented parsers into {cols_seen} cols; "
                                    f"expected {expected_cols})."
                                ),
                                invariant="Every Markdown register row must be a single line with exact header column count.",
                                fix_hint=(
                                    f"Remove the control character (e.g. \\x0c form feed) in row '{row_id}'.\n"
                                    "Replace local backslash paths with repo-relative POSIX paths."
                                ),
                            )
                        )
                    elif len(row.cells) != expected_cols:
                        findings.append(
                            Finding(
                                rule_id="DOC-REG-001",
                                layer="L2_STATIC",
                                scope="docs",
                                severity="error",
                                path=rel_reg,
                                line=row.line,
                                message=(
                                    f"Register row '{row_id}' has {len(row.cells)} column(s), "
                                    f"expected {expected_cols}."
                                ),
                                invariant="Every Markdown register row must match the table header column count.",
                                fix_hint=(
                                    f"Fix unescaped '|' separators or extra cells in row '{row_id}' "
                                    f"so it has exactly {expected_cols} columns."
                                ),
                            )
                        )

                status_raw = ""
                if status_idx is not None and row.cells:
                    if len(row.cells) == expected_cols:
                        status_raw = row.cells[status_idx]
                    else:
                        status_raw = row.cells[-1]
                status_kind = _classify_status(status_raw, cfg.allowed_statuses)

                if emit_for_reg and status_idx is not None and status_kind == "invalid":
                    allowed_str = ", ".join(cfg.allowed_statuses)
                    findings.append(
                        Finding(
                            rule_id="DOC-REG-002",
                            layer="L2_STATIC",
                            scope="docs",
                            severity="error",
                            path=rel_reg,
                            line=row.line,
                            message=(
                                f"Register row '{row_id}' uses non-canonical status '{status_raw}' "
                                f"(allowed prefixes: {allowed_str})."
                            ),
                            invariant="Register status values must use the canonical allowed enum.",
                            fix_hint=(
                                f"Update the Status cell of '{row_id}' to start with one of: {allowed_str}."
                            ),
                        )
                    )

                model_raw = ""
                if model_idx is not None and len(row.cells) > model_idx:
                    model_raw = row.cells[model_idx]

                if (
                    emit_for_reg
                    and model_idx is not None
                    and (cfg.allowed_models or cfg.forbid_abbreviations_in_model_col)
                    and (
                        cfg.canonical_register_path is None
                        or rel_reg == cfg.canonical_register_path
                    )
                ):
                    model_issue = _check_canonical_model_cell(
                        model_raw,
                        cfg.allowed_models,
                        cfg.forbid_abbreviations_in_model_col,
                    )
                    if model_issue is not None:
                        findings.append(
                            Finding(
                                rule_id="DOC-REG-003",
                                layer="L2_STATIC",
                                scope="docs",
                                severity="error",
                                path=rel_reg,
                                line=row.line,
                                message=f"Register row '{row_id}' Model column violation: {model_issue}.",
                                invariant="Register Model cells must use full canonical model names, never abbreviations or shorthands.",
                                fix_hint=(
                                    f"Replace abbreviated/shorthand model text in '{row_id}' with full "
                                    f"canonical name(s): {', '.join(cfg.allowed_models)}."
                                ),
                            )
                        )

                source_cell = ""
                if source_idx is not None and row.cells:
                    if len(row.cells) == expected_cols:
                        source_cell = row.cells[source_idx]
                    elif len(row.cells) >= 2:
                        source_cell = row.cells[-2]

                missing_marker = _find_missing_raw_marker(source_cell, cfg.missing_raw_markers)
                has_missing_raw = missing_marker is not None
                if emit_for_reg and has_missing_raw and status_kind == "current":
                    findings.append(
                        Finding(
                            rule_id="DOC-EV-003",
                            layer="L2_STATIC",
                            scope="docs",
                            severity="error",
                            path=rel_reg,
                            line=row.line,
                            message=(
                                f"Current register entry '{row_id}' is missing raw evidence "
                                f"(marker: '{missing_marker}')."
                            ),
                            invariant="Every current evidence register entry must reference reproducible raw artifact files.",
                            fix_hint=(
                                f"Attach the raw benchmark/measurement file for '{row_id}' in the Source column "
                                "or downgrade status to 'doubtful' / 'chưa rõ'."
                            ),
                        )
                    )

                heading = _active_heading_for_line(parsed.headings, row.line)
                registry[row_id] = RegisterEntry(
                    entry_id=row_id,
                    source_path=rel_reg,
                    line=row.line,
                    status_raw=status_raw,
                    status_kind=status_kind,
                    model_raw=model_raw,
                    source_cell=source_cell,
                    has_missing_raw=has_missing_raw,
                    missing_raw_reason=missing_marker or "",
                    environment=_row_env_from_id(row_id, heading),
                )

    for rule in cfg.append_only_tables:
        emit_for_rule = target_set is None or rule.path in target_set
        if not emit_for_rule:
            continue
        if git_modified is not None and rule.path not in git_modified:
            continue
        cur_parsed = parsed_registers.get(rule.path)
        if cur_parsed is None:
            full_path = ctx.repo_root / rule.path
            if not full_path.is_file():
                continue
            cur_parsed = parse_markdown(read_text_safe(full_path), rule.path)
            parsed_registers[rule.path] = cur_parsed
        findings.extend(_check_append_only_diff(ctx.repo_root, rule, cur_parsed))

    yaml_files = _iter_glob_files(ctx, (cfg.evidence_entries_glob,), respect_changed_only=False)
    for yfile in yaml_files:
        rel_y = normalize_posix_path(yfile, ctx.repo_root)
        emit_for_y = target_set is None or rel_y in target_set
        entry, y_findings = _load_and_validate_yaml_entry(ctx.repo_root, yfile, rel_y, cfg)
        if entry is not None:
            registry[entry.entry_id] = entry
        if emit_for_y:
            findings.extend(y_findings)

    return registry, findings, parsed_registers


def _check_canonical_model_cell(
    model_raw: str,
    allowed_models: Sequence[str],
    forbid_abbreviations: Sequence[str],
) -> str | None:
    stripped = model_raw.strip()
    if not stripped or stripped in ("-", "—"):
        return None
    low = stripped.lower()
    if low.startswith(("chưa rõ", "unknown", "n/a")):
        return None

    remainder = stripped
    for full in sorted(allowed_models, key=len, reverse=True):
        remainder = remainder.replace(full, " ")

    found_abbr: list[str] = []
    for abbr in forbid_abbreviations:
        if not abbr:
            continue
        if abbr.isascii():
            if re.search(rf"(?<![A-Za-z0-9_]){re.escape(abbr)}(?![A-Za-z0-9_])", remainder):
                found_abbr.append(abbr)
        elif abbr in remainder:
            found_abbr.append(abbr)

    if found_abbr:
        return f"abbreviated model token(s) {', '.join(repr(a) for a in found_abbr)} in '{stripped[:60]}'"

    if allowed_models and not any(full in stripped for full in allowed_models):
        return f"shorthand '{stripped[:60]}' omits canonical model name(s)"

    return None


def _extract_id_column_map(parsed: ParsedMarkdown) -> dict[str, tuple[int, dict[str, str]]]:
    rows_by_id: dict[str, tuple[int, dict[str, str]]] = {}
    for table in parsed.tables:
        if not _is_register_id_table(table):
            continue
        headers = [h.strip() for h in table.headers]
        for row in table.rows:
            if not row.cells:
                continue
            rid = row.cells[0]
            if not _REGISTER_ID_ROW_RE.match(rid):
                continue
            col_map: dict[str, str] = {}
            for idx, header in enumerate(headers):
                if idx < len(row.cells):
                    col_map[header.lower()] = row.cells[idx]
            rows_by_id[rid] = (row.line, col_map)
    return rows_by_id


def _check_append_only_diff(
    repo_root: Path,
    rule: AppendOnlyRule,
    cur_parsed: ParsedMarkdown,
) -> list[Finding]:
    head_text = _git_show_head(repo_root, rule.path)
    if head_text is None:
        return []
    head_parsed = parse_markdown(head_text, rule.path)
    head_rows = _extract_id_column_map(head_parsed)
    cur_rows = _extract_id_column_map(cur_parsed)
    if not head_rows:
        return []

    findings: list[Finding] = []
    immut_cols = [c.strip() for c in rule.immutable_columns if c.strip()]
    for rid, (head_line, head_cols) in head_rows.items():
        cur_entry = cur_rows.get(rid)
        if cur_entry is None:
            findings.append(
                Finding(
                    rule_id="DOC-REG-004",
                    layer="L2_STATIC",
                    scope="docs",
                    severity="error",
                    path=rule.path,
                    line=head_line,
                    message=f"Historical register row '{rid}' was deleted from append-only table.",
                    invariant="Append-only evidence registers must never delete historical rows.",
                    fix_hint=(
                        f"Restore row '{rid}' and mark its Status cell '{rule.supersede_token} <NEW_ID>' instead."
                    ),
                )
            )
            continue
        cur_line, cur_cols = cur_entry
        for col in immut_cols:
            key = col.lower()
            if key in head_cols and key in cur_cols and head_cols[key] != cur_cols[key]:
                findings.append(
                    Finding(
                        rule_id="DOC-REG-004",
                        layer="L2_STATIC",
                        scope="docs",
                        severity="error",
                        path=rule.path,
                        line=cur_line,
                        message=(
                            f"Immutable column '{col}' of historical row '{rid}' was modified in place."
                        ),
                        invariant="Historical numeric and identity cells in append-only registers are immutable.",
                        fix_hint=(
                            f"Revert edits to '{col}' on row '{rid}', append a new row with the updated measurement, "
                            f"and set row '{rid}' Status to '{rule.supersede_token} <NEW_ID>'."
                        ),
                    )
                )
    return findings


def _load_and_validate_yaml_entry(
    repo_root: Path,
    file_path: Path,
    rel_path: str,
    cfg: DocEvidenceConfig,
) -> tuple[RegisterEntry | None, list[Finding]]:
    findings: list[Finding] = []
    try:
        raw_data = parse_yaml_stdlib(read_text_safe(file_path, encoding="utf-8-sig"))
    except ConfigError as exc:
        return None, [
            Finding(
                rule_id="DOC-REG-001",
                layer="L2_STATIC",
                scope="docs",
                severity="error",
                path=rel_path,
                line=1,
                message=f"Failed to parse YAML evidence entry: {exc}",
                invariant="Sharded evidence entries must be valid YAML mappings.",
                fix_hint="Fix the YAML syntax error in this evidence entry file.",
            )
        ]

    if not isinstance(raw_data, dict):
        return None, [
            Finding(
                rule_id="DOC-REG-001",
                layer="L2_STATIC",
                scope="docs",
                severity="error",
                path=rel_path,
                line=1,
                message=f"Evidence entry must be a YAML mapping, got {type(raw_data).__name__}.",
                invariant="Sharded evidence entries must be top-level YAML mappings.",
                fix_hint="Provide key: value fields (id, status, metric, value, unit, raw_artifacts).",
            )
        ]

    required = ("id", "status", "metric", "value", "unit")
    missing_fields = [k for k in required if k not in raw_data or raw_data[k] is None or raw_data[k] == ""]
    if missing_fields:
        findings.append(
            Finding(
                rule_id="DOC-REG-001",
                layer="L2_STATIC",
                scope="docs",
                severity="error",
                path=rel_path,
                line=1,
                message=f"Evidence YAML entry missing required field(s): {', '.join(missing_fields)}.",
                invariant="Sharded evidence entries must declare id, status, metric, value, and unit.",
                fix_hint=f"Add missing field(s) {', '.join(missing_fields)} to {rel_path}.",
            )
        )

    entry_id = str(raw_data.get("id") or file_path.stem).strip()
    status_raw = str(raw_data.get("status") or "").strip()
    status_kind = _classify_status(status_raw, cfg.allowed_statuses)
    if status_raw and status_kind == "invalid":
        findings.append(
            Finding(
                rule_id="DOC-REG-002",
                layer="L2_STATIC",
                scope="docs",
                severity="error",
                path=rel_path,
                line=1,
                message=(
                    f"Evidence entry '{entry_id}' uses non-canonical status '{status_raw}' "
                    f"(allowed: {', '.join(cfg.allowed_statuses)})."
                ),
                invariant="Evidence entry status must belong to the canonical enum.",
                fix_hint=f"Set 'status' in {rel_path} to one of: {', '.join(cfg.allowed_statuses)}.",
            )
        )

    superseded_by_raw = raw_data.get("superseded_by")
    superseded_by = str(superseded_by_raw).strip() if isinstance(superseded_by_raw, str) and superseded_by_raw.strip() else None
    if status_kind == "superseded" and not superseded_by:
        findings.append(
            Finding(
                rule_id="DOC-REG-002",
                layer="L2_STATIC",
                scope="docs",
                severity="error",
                path=rel_path,
                line=1,
                message=f"Superseded entry '{entry_id}' must declare a non-empty 'superseded_by' ID.",
                invariant="Superseded ledger entries must link to their replacement entry.",
                fix_hint=f"Set 'superseded_by: <REPLACEMENT_ID>' in {rel_path}.",
            )
        )
    if status_kind == "current" and superseded_by is not None:
        findings.append(
            Finding(
                rule_id="DOC-REG-002",
                layer="L2_STATIC",
                scope="docs",
                severity="error",
                path=rel_path,
                line=1,
                message=f"Current entry '{entry_id}' cannot have non-null 'superseded_by' ({superseded_by}).",
                invariant="Current ledger entries must have superseded_by: null.",
                fix_hint=f"Set 'superseded_by: null' or change 'status' to 'superseded' in {rel_path}.",
            )
        )

    n_val = raw_data.get("n")
    if status_kind == "current" and n_val is not None:
        if isinstance(n_val, bool) or not isinstance(n_val, int) or n_val < 1:
            findings.append(
                Finding(
                    rule_id="DOC-REG-001",
                    layer="L2_STATIC",
                    scope="docs",
                    severity="error",
                    path=rel_path,
                    line=1,
                    message=f"Current entry '{entry_id}' must have sample count n >= 1 (got {n_val!r}).",
                    invariant="Current benchmark entries must record at least one run (n >= 1).",
                    fix_hint=f"Set integer 'n >= 1' in {rel_path}.",
                )
            )

    raw_artifacts = raw_data.get("raw_artifacts")
    artifact_paths: list[str] = []
    has_missing_raw = False
    missing_reason = ""

    if status_kind == "current":
        if not isinstance(raw_artifacts, list) or not raw_artifacts:
            has_missing_raw = True
            missing_reason = "empty raw_artifacts"
            findings.append(
                Finding(
                    rule_id="DOC-EV-003",
                    layer="L2_STATIC",
                    scope="docs",
                    severity="error",
                    path=rel_path,
                    line=1,
                    message=f"Current YAML evidence entry '{entry_id}' has no raw_artifacts attached.",
                    invariant="Current evidence entries must reference at least one existing raw artifact.",
                    fix_hint=f"Add a 'raw_artifacts' entry with an existing repo-relative 'path' in {rel_path}.",
                )
            )
        else:
            for item in raw_artifacts:
                if not isinstance(item, dict) or not isinstance(item.get("path"), str):
                    continue
                art_rel = normalize_posix_path(item["path"])
                artifact_paths.append(art_rel)
                art_full = repo_root / art_rel
                if not art_full.is_file():
                    has_missing_raw = True
                    missing_reason = f"missing file {art_rel}"
                    findings.append(
                        Finding(
                            rule_id="DOC-EV-003",
                            layer="L2_STATIC",
                            scope="docs",
                            severity="error",
                            path=rel_path,
                            line=1,
                            message=(
                                f"Evidence entry '{entry_id}' references missing raw artifact '{art_rel}'."
                            ),
                            invariant="Every raw_artifacts[].path must exist on disk.",
                            fix_hint=f"Commit '{art_rel}' or update the raw_artifacts path in {rel_path}.",
                        )
                    )
                else:
                    expected_sha = item.get("sha256")
                    if isinstance(expected_sha, str) and expected_sha.strip():
                        actual_sha = hashlib.sha256(art_full.read_bytes()).hexdigest()
                        if actual_sha.lower() != expected_sha.strip().lower():
                            findings.append(
                                Finding(
                                    rule_id="DOC-EV-003",
                                    layer="L2_STATIC",
                                    scope="docs",
                                    severity="error",
                                    path=rel_path,
                                    line=1,
                                    message=(
                                        f"SHA-256 mismatch for raw artifact '{art_rel}' in '{entry_id}' "
                                        f"(expected {expected_sha[:12]}..., got {actual_sha[:12]}...)."
                                    ),
                                    invariant="Recorded raw artifact SHA-256 digests must match file bytes on disk.",
                                    fix_hint=(
                                        f"Verify '{art_rel}' was not tampered with or regenerate the ledger entry."
                                    ),
                                )
                            )

    env = str(raw_data.get("environment") or "unknown").strip().lower()
    entry = RegisterEntry(
        entry_id=entry_id,
        source_path=rel_path,
        line=1,
        status_raw=status_raw,
        status_kind=status_kind,
        model_raw=str(raw_data.get("subject") or ""),
        source_cell=", ".join(artifact_paths),
        has_missing_raw=has_missing_raw,
        missing_raw_reason=missing_reason,
        environment=env,
        superseded_by=superseded_by,
        raw_artifact_paths=tuple(artifact_paths),
    )
    return entry, findings


def _strip_urls_and_code_paths(line: str) -> str:
    if "http" not in line:
        return line
    return _HTTP_URL_RE.sub(" ", line)


def _ev002_status_for_entry(entry: RegisterEntry) -> Literal["superseded", "doubtful"] | None:
    """Return conservative citation status for DOC-EV-002 (including compound/split statuses)."""
    if entry.status_kind == "superseded":
        return "superseded"
    if entry.status_kind == "doubtful":
        return "doubtful"
    if _SUPERSEDED_WORD_RE.search(entry.status_raw):
        return "superseded"
    if _DOUBTFUL_WORD_RE.search(entry.status_raw):
        return "doubtful"
    return None


def _has_local_caveat(
    cleaned: str,
    matches: Sequence[re.Match[str]],
    match_idx: int,
) -> bool:
    """Check whether an explicit historical/caveat marker is tightly scoped to matches[match_idx]."""
    match = matches[match_idx]
    id_start = match.start(1)
    id_end = match.end(1)
    prev_bound = matches[match_idx - 1].end(1) if match_idx > 0 else 0
    next_bound = matches[match_idx + 1].start(1) if match_idx + 1 < len(matches) else len(cleaned)

    left_raw = cleaned[max(prev_bound, id_start - 40) : id_start]
    left_splits = list(_LEFT_CLAUSE_SPLIT_RE.finditer(left_raw))
    left_clause = left_raw[left_splits[-1].end() :] if left_splits else left_raw
    if _EXPLICIT_CAVEAT_RE.search(left_clause) or _DO_NOT_USE_PREFIX_RE.search(left_clause):
        return True

    after_pos = id_end
    while after_pos < next_bound and cleaned[after_pos] in "`*_\"' \t":
        after_pos += 1
    if after_pos < next_bound and cleaned[after_pos] in ("(", "["):
        close_ch = ")" if cleaned[after_pos] == "(" else "]"
        paren_limit = min(next_bound, after_pos + 60)
        close_idx = cleaned.find(close_ch, after_pos + 1, paren_limit)
        paren_slice = cleaned[after_pos : (close_idx + 1 if close_idx != -1 else paren_limit)]
        if _EXPLICIT_CAVEAT_RE.search(paren_slice) or _DO_NOT_USE_SUFFIX_RE.search(paren_slice):
            return True

    right_raw = cleaned[id_end : min(next_bound, id_end + 40)]
    m_right_split = _RIGHT_CLAUSE_SPLIT_RE.search(right_raw)
    right_clause = right_raw[: m_right_split.start()] if m_right_split else right_raw
    if _EXPLICIT_CAVEAT_RE.search(right_clause):
        return True
    if len(right_clause) <= 24 and _DO_NOT_USE_SUFFIX_RE.search(right_clause):
        return True
    return False


def _check_evidence_provenance(
    doc: ParsedMarkdown,
    registry: dict[str, RegisterEntry],
    cfg: DocEvidenceConfig,
) -> list[Finding]:
    """Check DOC-EV-001 (unknown ID), DOC-EV-002 (superseded/doubtful), DOC-EV-003 (missing raw)."""
    if not registry:
        return []

    findings: list[Finding] = []
    full_body = "\n".join(
        line
        for idx, line in enumerate(doc.lines, start=1)
        if idx > doc.frontmatter_end_line and idx not in doc.fence_lines
    )
    doc_has_c_checklist = _CHECKLIST_C_SINGLE_RE.search(full_body) is not None

    for idx, raw_line in enumerate(doc.lines, start=1):
        if idx <= doc.frontmatter_end_line or idx in doc.fence_lines:
            continue
        if not any(ch.isdigit() for ch in raw_line):
            continue
        cleaned = _strip_urls_and_code_paths(raw_line)
        matches = list(cfg.id_pattern.finditer(cleaned))
        if not matches:
            continue
        seen_ev1: set[str] = set()
        seen_ev2: set[str] = set()
        seen_ev3: set[str] = set()
        heading = _active_heading_for_line(doc.headings, idx)
        under_historical_heading = _HISTORICAL_HEADING_RE.search(heading) is not None

        for m_idx, match in enumerate(matches):
            cid = match.group(1)

            if (
                len(cid) == 3
                and cid.startswith("C")
                and cid[1] != "0"
                and cid not in registry
                and doc_has_c_checklist
            ):
                start_pos = match.start(1)
                end_pos = match.end(1)
                is_bracketed = (
                    start_pos > 0
                    and end_pos < len(cleaned)
                    and cleaned[start_pos - 1] == "["
                    and cleaned[end_pos] == "]"
                )
                if not is_bracketed:
                    continue

            entry = registry.get(cid)
            if entry is None:
                if cid not in seen_ev1:
                    seen_ev1.add(cid)
                    findings.append(
                        Finding(
                            rule_id="DOC-EV-001",
                            layer="L2_STATIC",
                            scope="docs",
                            severity="error",
                            path=doc.rel_path,
                            line=idx,
                            message=(
                                f"Cited evidence ID '{cid}' does not exist in any configured register."
                            ),
                            invariant="Every cited evidence ID must exist in the repository evidence register.",
                            fix_hint=(
                                f"Log '{cid}' in the register with its raw evidence file, "
                                "or remove/correct the unverified ID citation."
                            ),
                        )
                    )
                continue

            ev002_status = _ev002_status_for_entry(entry)
            if ev002_status is not None and cid not in seen_ev2:
                if not under_historical_heading and not _has_local_caveat(cleaned, matches, m_idx):
                    seen_ev2.add(cid)
                    findings.append(
                        Finding(
                            rule_id="DOC-EV-002",
                            layer="L2_STATIC",
                            scope="docs",
                            severity="error",
                            path=doc.rel_path,
                            line=idx,
                            message=(
                                f"Cited evidence ID '{cid}' has status '{ev002_status}' "
                                f"in {entry.source_path}:{entry.line} without an explicit historical/caveat marker."
                            ),
                            invariant="Superseded or doubtful evidence IDs must not be cited as current truth.",
                            fix_hint=(
                                f"Replace '{cid}' with its current superseding ID, or move it under a "
                                "'## Historical' section with an explicit [HISTORICAL] / 'superseded' caveat."
                            ),
                        )
                    )

            if entry.has_missing_raw and cid not in seen_ev3:
                seen_ev3.add(cid)
                findings.append(
                    Finding(
                        rule_id="DOC-EV-003",
                        layer="L2_STATIC",
                        scope="docs",
                        severity="error",
                        path=doc.rel_path,
                        line=idx,
                        message=(
                            f"Cited evidence ID '{cid}' lacks raw evidence in {entry.source_path}:{entry.line} "
                            f"({entry.missing_raw_reason})."
                        ),
                        invariant="Design docs and reports must not rely on evidence entries missing raw artifacts.",
                        fix_hint=(
                            f"Attach the raw measurement file to '{cid}' in {entry.source_path} "
                            "or tag the claim as [ESTIMATE] / [HYPOTHESIS] until raw data is committed."
                        ),
                    )
                )

    return findings


def _strip_code_identifier_backticks(line: str) -> str:
    """Mask backtick spans that are code expressions/paths while keeping backticked metrics."""
    if "`" not in line:
        return line

    def _replace(match: re.Match[str]) -> str:
        inner = match.group(1)
        if _METRIC_CLAIM_RE.search(inner):
            if any(ch in inner for ch in ("=", "(", ")", "[", "]", "/", "\\", "::")):
                if "CU(s)" not in inner:
                    return " " * len(match.group(0))
            if inner.startswith('"') and inner.endswith('"'):
                return " " * len(match.group(0))
            return " " + inner + " "
        return " " * len(match.group(0))

    return _INLINE_BACKTICK_RE.sub(_replace, line)


def _line_has_grounding(
    raw_line: str,
    cfg: DocEvidenceConfig,
    registry: dict[str, RegisterEntry],
) -> bool:
    if cfg.require_tags_pattern.search(raw_line):
        return True
    if _EPISTEMIC_TAG_RE.search(raw_line):
        return True
    if _REPO_DOC_REF_RE.search(raw_line):
        return True
    for m_link in _MD_LINK_RE.finditer(raw_line):
        target = m_link.group(1)
        if not target.startswith(("http://", "https://", "mailto:", "#")):
            return True
    for m_id in cfg.id_pattern.finditer(_strip_urls_and_code_paths(raw_line)):
        cid = m_id.group(1)
        if cid in registry or cid.startswith("L") or "-" in cid:
            return True
    return False


def _is_illustrative_table(table: MarkdownTable) -> bool:
    if _ILLUSTRATIVE_TABLE_CAPTION_RE.search(table.caption_line):
        return True
    if any(_VISUAL_SPEC_HEADER_RE.search(h) for h in table.headers):
        return True
    return False


def _extract_bare_metrics(line: str) -> list[str]:
    if not any(ch.isdigit() for ch in line):
        return []
    if not any(hint in line for hint in _METRIC_HINTS):
        return []
    no_urls = _strip_urls_and_code_paths(line)
    no_quotes = (
        _QUOTED_LITERAL_RE.sub(lambda m: " " * len(m.group(0)), no_urls)
        if '"' in no_urls
        else no_urls
    )
    scannable = _strip_code_identifier_backticks(no_quotes)

    found: list[str] = []
    for m in _METRIC_CLAIM_RE.finditer(scannable):
        unit = m.group("unit")
        num_str = m.group("num")
        space = m.group("space")
        start = m.start()
        end = m.end()

        if unit == "×":
            if space:
                continue
            after = scannable[end:]
            if _AFTER_MULT_RE.match(after):
                continue

        before_slice = scannable[max(0, start - 20) : start]
        if _THRESHOLD_BEFORE_RE.search(before_slice):
            continue
        if unit == "%" and num_str == "100" and _EXACT_PARITY_PCT_RE.search(before_slice):
            continue
        if unit == "CU(s)" and _ARITHMETIC_EXAMPLE_RE.search(scannable[:end]):
            continue

        found.append(m.group(0).strip())
    return found


def _check_bare_numbers(
    doc: ParsedMarkdown,
    registry: dict[str, RegisterEntry],
    cfg: DocEvidenceConfig,
) -> list[Finding]:
    """Check DOC-NUM-001: measured metric claims lacking a ledger ID, raw link, or epistemic tag."""
    if any(match_glob(doc.rel_path, pat) for pat in cfg.bare_numeric_exclude_globs):
        return []

    doc_class = str(doc.frontmatter.get("doc_class") or "").strip().lower()
    severity: Severity = "warn" if doc_class == "rfc" else "error"
    findings: list[Finding] = []

    for idx, raw_line in enumerate(doc.lines, start=1):
        if idx <= doc.frontmatter_end_line or idx in doc.fence_lines:
            continue
        if idx in doc.table_header_lines or idx in doc.table_sep_lines:
            continue
        stripped = raw_line.strip()
        if not stripped or stripped.startswith(("#", "<!--", "---")):
            continue

        table_pair = doc.table_row_lines.get(idx)
        if table_pair is not None and _is_illustrative_table(table_pair[0]):
            continue

        metrics = _extract_bare_metrics(raw_line)
        if not metrics:
            continue
        if _line_has_grounding(raw_line, cfg, registry):
            continue

        preview = ", ".join(metrics[:4])
        if len(metrics) > 4:
            preview += f" (+{len(metrics) - 4} more)"
        findings.append(
            Finding(
                rule_id="DOC-NUM-001",
                layer="L2_STATIC",
                scope="docs",
                severity=severity,
                path=doc.rel_path,
                line=idx,
                message=(
                    f"Ungrounded measured metric claim ({preview}) lacks a register ID, "
                    "raw artifact path, or epistemic tag."
                ),
                invariant="Measured metrics in docs/reports must link to a register ID, raw artifact, or [ESTIMATE]/[HYPOTHESIS] tag.",
                fix_hint=(
                    "Cite the register ID (e.g. L125 / E-002), link the raw artifact path, "
                    "or mark projections explicitly with [ESTIMATE] or [HYPOTHESIS]."
                ),
            )
        )

    return findings


def _parse_float(raw: str) -> float:
    return float(raw.replace(",", "").replace("−", "-"))


def _normalize_to_common_unit(
    a_val: float,
    ua: str | None,
    b_val: float,
    ub: str | None,
) -> tuple[float, float] | None:
    if not ua and not ub:
        return a_val, b_val
    eff_ua = (ua or ub or "").lower()
    eff_ub = (ub or ua or "").lower()
    info_a = _UNIT_SCALES.get(eff_ua)
    info_b = _UNIT_SCALES.get(eff_ub)
    if info_a is None or info_b is None:
        return a_val, b_val
    if info_a[0] != info_b[0]:
        return None
    return a_val * info_a[1], b_val * info_b[1]


def _check_math_and_units(
    doc: ParsedMarkdown,
    registry: dict[str, RegisterEntry],
    cfg: DocEvidenceConfig,
) -> list[Finding]:
    """Check DOC-MATH-001 (delta arithmetic), DOC-MATH-002 (mixed units), DOC-MATH-003 (lab->prod)."""
    findings: list[Finding] = []
    is_lab_doc = any(match_glob(doc.rel_path, pat) for pat in cfg.lab_paths)

    for idx, raw_line in enumerate(doc.lines, start=1):
        if idx <= doc.frontmatter_end_line or idx in doc.fence_lines:
            continue
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("#"):
            continue

        # DOC-MATH-001: A -> B (X%) and X% (A -> B)
        if "%" in raw_line and ("->" in raw_line or "→" in raw_line):
            seen_spans: set[tuple[int, int]] = set()
            for pattern in (_DELTA_TRAILING_RE, _DELTA_LEADING_RE):
                for m in pattern.finditer(raw_line):
                    span = (m.start(), m.end())
                    if any(not (span[1] <= s[0] or span[0] >= s[1]) for s in seen_spans):
                        continue
                    seen_spans.add(span)

                    a_raw = m.group("a")
                    b_raw = m.group("b")
                    ua = m.group("ua")
                    ub = m.group("ub")
                    pct_raw = m.group("pct")
                    a_val = _parse_float(a_raw)
                    b_val = _parse_float(b_raw)
                    stated_pct = _parse_float(pct_raw)

                    norm_pair = _normalize_to_common_unit(a_val, ua, b_val, ub)
                    if norm_pair is None:
                        continue
                    na, nb = norm_pair
                    eff_tol = (
                        max(cfg.math_pct_tolerance_pp, 0.5)
                        if "." not in pct_raw
                        else cfg.math_pct_tolerance_pp
                    )
                    if na == 0.0:
                        if nb == 0.0 and abs(stated_pct) <= eff_tol:
                            continue
                        findings.append(
                            Finding(
                                rule_id="DOC-MATH-001",
                                layer="L2_STATIC",
                                scope="docs",
                                severity="error",
                                path=doc.rel_path,
                                line=idx,
                                message=(
                                    f"Undefined percentage delta from zero baseline for "
                                    f"{a_raw}{(' ' + ua) if ua else ''} -> {b_raw}{(' ' + ub) if ub else ''}: "
                                    f"stated {stated_pct:+.1f}% (division by zero)."
                                ),
                                invariant="Percentage deltas are undefined from a zero baseline; report absolute change instead.",
                                fix_hint=(
                                    "Replace the percentage delta with an absolute delta or mark as N/A from zero baseline."
                                ),
                            )
                        )
                        continue
                    true_pct = (nb - na) / abs(na) * 100.0
                    if abs(true_pct - stated_pct) > eff_tol:
                        findings.append(
                            Finding(
                                rule_id="DOC-MATH-001",
                                layer="L2_STATIC",
                                scope="docs",
                                severity="error",
                                path=doc.rel_path,
                                line=idx,
                                message=(
                                    f"Percentage delta mismatch for {a_raw}{(' ' + ua) if ua else ''} -> "
                                    f"{b_raw}{(' ' + ub) if ub else ''}: stated {stated_pct:+.1f}%, "
                                    f"computed {true_pct:+.1f}% (tolerance ±{eff_tol:.1f} pp)."
                                ),
                                invariant="Explicit before -> after percentage deltas must match arithmetic within tolerance.",
                                fix_hint=(
                                    f"Update the stated percentage to {true_pct:+.1f}% or verify the before/after values."
                                ),
                            )
                        )

        # DOC-MATH-002: Mixed CU-s vs CU-ms or decimal vs binary bytes in same comparison
        low_line = raw_line.lower()
        has_cu = "cu" in low_line
        has_bin_byte = "iB" in raw_line or "IB" in raw_line
        if has_cu or has_bin_byte:
            mixed_reported = False
            if "->" in raw_line or "→" in raw_line or "vs" in low_line or " to " in low_line:
                for m_mix in _MIXED_UNIT_COMPARE_RE.finditer(raw_line):
                    ua_l = m_mix.group("ua").lower()
                    ub_l = m_mix.group("ub").lower()
                    if ua_l == ub_l:
                        continue
                    is_cu_mix = (ua_l in ("cu-s", "cu(s)") and ub_l in ("cu-ms", "mcu-s")) or (
                        ub_l in ("cu-s", "cu(s)") and ua_l in ("cu-ms", "mcu-s")
                    )
                    fam_a = _UNIT_SCALES.get(ua_l, ("", 1.0))[0]
                    fam_b = _UNIT_SCALES.get(ub_l, ("", 1.0))[0]
                    is_byte_mix = {fam_a, fam_b} == {"bytes_dec", "bytes_bin"}
                    if is_cu_mix or is_byte_mix:
                        mixed_reported = True
                        findings.append(
                            Finding(
                                rule_id="DOC-MATH-002",
                                layer="L2_STATIC",
                                scope="docs",
                                severity="error",
                                path=doc.rel_path,
                                line=idx,
                                message=(
                                    f"Mixed units in comparison: '{m_mix.group(0)}' mixes "
                                    f"{m_mix.group('ua')} and {m_mix.group('ub')}."
                                ),
                                invariant="Comparisons must use consistent units (never silently mix CU-s with CU-ms or MB with MiB).",
                                fix_hint=(
                                    f"Convert both sides of '{m_mix.group(0)}' to the same unit before comparing."
                                ),
                            )
                        )

            if (
                has_cu
                and not mixed_reported
                and _CU_S_VAL_RE.search(raw_line)
                and _CU_MS_VAL_RE.search(raw_line)
                and not _UNIT_CONVERSION_EQ_RE.search(raw_line)
            ):
                findings.append(
                    Finding(
                        rule_id="DOC-MATH-002",
                        layer="L2_STATIC",
                        scope="docs",
                        severity="error",
                        path=doc.rel_path,
                        line=idx,
                        message="Line mixes numeric CU-s and CU-ms values without explicit unit conversion.",
                        invariant="CU comparisons must stay in a single unit (CU-s or CU-ms) to avoid 1000x scale errors.",
                        fix_hint="Normalize all CU numbers on this line to CU-s (or explicitly state 1 CU-s = 1,000 CU-ms).",
                    )
                )

        # DOC-MATH-003: Untagged lab -> customer/prod savings extrapolation
        if cfg.forbid_lab_savings_without_estimate:
            if (
                any(h in low_line for h in _EXTRAP_HINTS)
                and not _EXTRAP_NEGATION_RE.search(raw_line)
                and _PROD_EXTRAP_TARGET_RE.search(raw_line)
                and _SAVINGS_CLAIM_RE.search(raw_line)
            ):
                cited_ids = [m.group(1) for m in cfg.id_pattern.finditer(raw_line)]
                cites_lab_id = any(
                    (cid in registry and registry[cid].environment == "lab")
                    or cid.startswith("L")
                    for cid in cited_ids
                )
                cites_prod_id = any(
                    (cid in registry and registry[cid].environment in ("customer", "prod"))
                    or (cid.startswith("C") and len(cid) == 3 and cid[1:].isdigit())
                    for cid in cited_ids
                )
                has_tag = _EXTRAP_TAG_RE.search(raw_line) is not None
                if (is_lab_doc or cites_lab_id or _LAB_CONTEXT_RE.search(raw_line)) and not (
                    has_tag or cites_prod_id
                ):
                    findings.append(
                        Finding(
                            rule_id="DOC-MATH-003",
                            layer="L2_STATIC",
                            scope="docs",
                            severity="error",
                            path=doc.rel_path,
                            line=idx,
                            message=(
                                "Untagged lab-to-customer/production savings extrapolation claim "
                                "without [ESTIMATE]/[HYPOTHESIS]/[EXTRAPOLATION] or a customer evidence ID."
                            ),
                            invariant="Lab benchmarks must never be extrapolated to customer/production savings without an explicit tag or customer evidence.",
                            fix_hint=(
                                "Tag the projection with [ESTIMATE] or [EXTRAPOLATION], "
                                "or cite a verified customer/prod evidence ID."
                            ),
                        )
                    )

    return findings


def _is_non_empty_superseded_by(value: Any) -> bool:
    if value is None or isinstance(value, bool):
        return False
    if isinstance(value, str):
        return bool(value.strip())
    if isinstance(value, (list, tuple)):
        return any(_is_non_empty_superseded_by(item) for item in value)
    return True


def _check_doc_class(
    repo_root: Path,
    doc: ParsedMarkdown,
    cfg: DocEvidenceConfig,
    *,
    git_modified: frozenset[str] | None = None,
) -> list[Finding]:
    """Check DOC-STATE-003: RFC sketch-only code blocks and accepted ADR immutability."""
    if not cfg.check_doc_class:
        return []
    findings: list[Finding] = []

    if doc.frontmatter_error is not None:
        findings.append(
            Finding(
                rule_id="DOC-STATE-003",
                layer="L2_STATIC",
                scope="docs",
                severity="error",
                path=doc.rel_path,
                line=1,
                message=f"Invalid YAML frontmatter: {doc.frontmatter_error}",
                invariant="Document YAML frontmatter must parse cleanly as a mapping.",
                fix_hint="Fix the YAML syntax between the leading '---' markers.",
            )
        )
        return findings

    doc_class = str(doc.frontmatter.get("doc_class") or "").strip().lower()
    if doc.frontmatter and doc_class == "rfc":
        for fence in doc.code_fences:
            lang = fence.language
            if not lang or lang.endswith("-sketch") or lang == "pseudocode":
                continue
            if lang in cfg.rfc_forbid_code_langs:
                findings.append(
                    Finding(
                        rule_id="DOC-STATE-003",
                        layer="L2_STATIC",
                        scope="docs",
                        severity="error",
                        path=doc.rel_path,
                        line=fence.start_line,
                        message=(
                            f"RFC document contains production '{lang}' code block; "
                            f"use '{lang}-sketch' or 'pseudocode' instead."
                        ),
                        invariant="Pre-implementation RFC documents must not present speculative production code blocks.",
                        fix_hint=(
                            f"Change the code fence language from ```{lang} to ```{lang}-sketch or ```pseudocode."
                        ),
                    )
                )
        for h_line, _lvl, h_text in doc.headings:
            if _AS_BUILT_HEADING_RE.search(h_text):
                findings.append(
                    Finding(
                        rule_id="DOC-STATE-003",
                        layer="L2_STATIC",
                        scope="docs",
                        severity="error",
                        path=doc.rel_path,
                        line=h_line,
                        message=f"RFC document contains As-Built section '{h_text}'.",
                        invariant="Pre-implementation RFCs must stay separate from post-implementation As-Built docs.",
                        fix_hint="Move as-built documentation into a separate doc with 'doc_class: as-built'.",
                    )
                )

    if cfg.enforce_accepted_adr_immutable and (
        git_modified is None or doc.rel_path in git_modified
    ):
        head_text = _git_show_head(repo_root, doc.rel_path)
        if head_text is not None:
            head_parsed = parse_markdown(head_text, doc.rel_path)
            head_fm = head_parsed.frontmatter
            head_class = str(head_fm.get("doc_class") or "").strip().lower()
            head_status = str(head_fm.get("status") or "").strip().lower()
            if head_class == "adr" and head_status == "accepted":
                if not doc.frontmatter:
                    findings.append(
                        Finding(
                            rule_id="DOC-STATE-003",
                            layer="L2_STATIC",
                            scope="docs",
                            severity="error",
                            path=doc.rel_path,
                            line=1,
                            message=(
                                "Frontmatter of an accepted ADR was removed in git diff; accepted ADRs are immutable."
                            ),
                            invariant="Accepted ADRs must keep their frontmatter and cannot be reclassified or stripped.",
                            fix_hint=(
                                "Restore the original ADR frontmatter; to replace an accepted ADR, write a new ADR "
                                "and set only 'status: superseded' with a non-empty 'superseded_by'."
                            ),
                        )
                    )
                elif doc_class != "adr":
                    findings.append(
                        Finding(
                            rule_id="DOC-STATE-003",
                            layer="L2_STATIC",
                            scope="docs",
                            severity="error",
                            path=doc.rel_path,
                            line=1,
                            message=(
                                f"Accepted ADR cannot change 'doc_class' from 'adr' to '{doc_class or '<empty>'}'."
                            ),
                            invariant="Accepted ADRs are immutable and cannot be reclassified to another doc_class.",
                            fix_hint=(
                                "Keep 'doc_class: adr' unchanged; supersede it with a new ADR instead."
                            ),
                        )
                    )
                else:
                    cur_fm = doc.frontmatter
                    other_changed = sorted(
                        k
                        for k in (set(head_fm) | set(cur_fm)) - {"status", "superseded_by"}
                        if (k in head_fm) != (k in cur_fm) or head_fm.get(k) != cur_fm.get(k)
                    )
                    if other_changed:
                        findings.append(
                            Finding(
                                rule_id="DOC-STATE-003",
                                layer="L2_STATIC",
                                scope="docs",
                                severity="error",
                                path=doc.rel_path,
                                line=1,
                                message=(
                                    f"Accepted ADR frontmatter field(s) {', '.join(other_changed)} were modified; "
                                    "only transitioning 'status: superseded' with 'superseded_by' is allowed."
                                ),
                                invariant="Accepted ADR frontmatter is immutable except for superseding status/superseded_by.",
                                fix_hint=(
                                    "Revert unauthorized frontmatter edits and update only 'status: superseded' "
                                    "and 'superseded_by'."
                                ),
                            )
                        )
                    cur_status = str(cur_fm.get("status") or "").strip().lower()
                    cur_sup = cur_fm.get("superseded_by")
                    head_sup = head_fm.get("superseded_by")
                    if cur_status == "accepted":
                        if ("superseded_by" in cur_fm) != ("superseded_by" in head_fm) or cur_sup != head_sup:
                            findings.append(
                                Finding(
                                    rule_id="DOC-STATE-003",
                                    layer="L2_STATIC",
                                    scope="docs",
                                    severity="error",
                                    path=doc.rel_path,
                                    line=1,
                                    message=(
                                        "Accepted ADR cannot modify 'superseded_by' while keeping 'status: accepted'."
                                    ),
                                    invariant="Accepted ADR frontmatter may only change when transitioning to 'status: superseded'.",
                                    fix_hint=(
                                        "Either revert 'superseded_by' or set 'status: superseded' with a non-empty 'superseded_by'."
                                    ),
                                )
                            )
                    elif cur_status == "superseded":
                        if not _is_non_empty_superseded_by(cur_sup):
                            findings.append(
                                Finding(
                                    rule_id="DOC-STATE-003",
                                    layer="L2_STATIC",
                                    scope="docs",
                                    severity="error",
                                    path=doc.rel_path,
                                    line=1,
                                    message=(
                                        "Transitioning an accepted ADR to 'status: superseded' requires a non-empty 'superseded_by'."
                                    ),
                                    invariant="Superseded ADRs must point to the replacement ADR in 'superseded_by'.",
                                    fix_hint="Set 'superseded_by: <NEW_ADR_ID>' in frontmatter.",
                                )
                            )
                    else:
                        findings.append(
                            Finding(
                                rule_id="DOC-STATE-003",
                                layer="L2_STATIC",
                                scope="docs",
                                severity="error",
                                path=doc.rel_path,
                                line=1,
                                message=(
                                    f"Accepted ADR cannot change 'status' from 'accepted' to '{cur_status or '<empty>'}'; "
                                    "only transitioning to 'superseded' with 'superseded_by' is allowed."
                                ),
                                invariant="Accepted ADRs may only transition to 'status: superseded' with a non-empty 'superseded_by'.",
                                fix_hint=(
                                    "Restore 'status: accepted' or transition to 'status: superseded' with 'superseded_by'."
                                ),
                            )
                        )

                head_body = "\n".join(head_parsed.lines[head_parsed.frontmatter_end_line :]).strip()
                cur_body = "\n".join(doc.lines[doc.frontmatter_end_line :]).strip()
                if head_body != cur_body:
                    findings.append(
                        Finding(
                            rule_id="DOC-STATE-003",
                            layer="L2_STATIC",
                            scope="docs",
                            severity="error",
                            path=doc.rel_path,
                            line=max(1, doc.frontmatter_end_line + 1),
                            message=(
                                "Body of an accepted ADR was modified in git diff; accepted ADRs are immutable."
                            ),
                            invariant="Accepted ADRs are append-only: never edit body prose after acceptance.",
                            fix_hint=(
                                "Revert body edits in this ADR, write a new ADR for the new decision, "
                                "and update only frontmatter 'status: superseded' and 'superseded_by'."
                            ),
                        )
                    )

    return findings


class DocEvidenceCheck:
    """Layer 2 CheckPlugin enforcing register schema, provenance, bare metrics, math, and doc-class."""

    id: str = "l2.doc_evidence"
    layer: Layer = "L2_STATIC"
    scope: Scope = "docs"
    fast: bool = True
    file_scope: FileScope = "repo_wide"

    def effective_config_key(self, config: HarnessConfig, risk_tier: RiskTier) -> Any:
        sec = config.layer2_static.get("doc_evidence")
        return sec if isinstance(sec, Mapping) else {}

    def is_diff_relevant(self, ctx: CheckContext) -> bool:
        if ctx.diff_files is None or ctx.diff_deleted is None:
            return True
        cfg = parse_doc_evidence_config(ctx.config.layer2_static)
        register_path_set = set(cfg.register_paths)
        all_touched = (*ctx.diff_files, *ctx.diff_deleted)
        if any(
            p in register_path_set or match_glob(p, cfg.evidence_entries_glob)
            for p in all_touched
        ):
            return True
        return any(
            any(match_glob(rel, g) for g in cfg.paths) and path_is_file_safe(ctx.repo_root / rel)
            for rel in ctx.diff_files
        )

    def run(self, ctx: CheckContext) -> list[Finding]:
        cfg = parse_doc_evidence_config(ctx.config.layer2_static)
        register_path_set = set(cfg.register_paths)
        scoped_doc_files: list[Path] | None = None
        if ctx.diff_files is not None and ctx.diff_deleted is not None:
            all_touched = (*ctx.diff_files, *ctx.diff_deleted)
            register_touched = any(
                p in register_path_set or match_glob(p, cfg.evidence_entries_glob)
                for p in all_touched
            )
            if not register_touched:
                scoped_doc_files = [
                    ctx.repo_root / rel
                    for rel in sorted(set(ctx.diff_files))
                    if any(match_glob(rel, g) for g in cfg.paths)
                    and path_is_file_safe(ctx.repo_root / rel)
                ]
                if not scoped_doc_files:
                    return []

        git_modified = _git_modified_paths(ctx.repo_root)
        registry, findings, parsed_registers = _load_registry_and_check_registers(
            ctx, cfg, git_modified=git_modified
        )

        doc_files = (
            scoped_doc_files
            if scoped_doc_files is not None
            else _iter_glob_files(ctx, cfg.paths, respect_changed_only=True)
        )
        for doc_file in doc_files:
            rel_path = normalize_posix_path(doc_file, ctx.repo_root)
            is_register = rel_path in register_path_set
            parsed = parsed_registers.get(rel_path)
            if parsed is None:
                text = read_text_safe(doc_file)
                parsed = parse_markdown(text, rel_path)

            if not is_register:
                findings.extend(_check_evidence_provenance(parsed, registry, cfg))
                findings.extend(_check_bare_numbers(parsed, registry, cfg))
                findings.extend(_check_doc_class(ctx.repo_root, parsed, cfg, git_modified=git_modified))

            findings.extend(_check_math_and_units(parsed, registry, cfg))

        findings.sort(key=lambda f: (f.path, f.line or 0, f.rule_id, f.message))
        return findings


CHECKS: tuple[CheckPlugin, ...] = (DocEvidenceCheck(),)
