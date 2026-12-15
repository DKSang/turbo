"""Layer 2 built-in escape-hatch, suppression-expiry, and test-weakening checks."""

from __future__ import annotations

import ast
import io
import re
import tokenize
from dataclasses import dataclass
from datetime import date
from pathlib import Path

from harness.core.layer2_static.builtins.secrets_hygiene import (
    begin_check_context,
    get_cached_code_files,
    get_cached_diff_added_lines,
    get_cached_untracked_set,
    get_py_comments_cache,
    has_git_dir,
    read_cached_text,
)
from harness.core.schema import (
    CheckContext,
    FileScope,
    Finding,
    Layer,
    Scope,
    normalize_posix_path,
)

PYTHON_EXTS: frozenset[str] = frozenset({".py", ".pyi"})
JS_TS_EXTS: frozenset[str] = frozenset({".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"})
CODE_EXTS: frozenset[str] = PYTHON_EXTS | JS_TS_EXTS

_AI_OWNERS: frozenset[str] = frozenset(
    {
        "ai",
        "agent",
        "ai-agent",
        "bot",
        "claude",
        "copilot",
        "codex",
        "cursor",
        "gemini",
        "gpt",
        "llm",
        "assistant",
        "openai",
        "anthropic",
    }
)

_NOQA_RE = re.compile(r"#\s*(?:(?:ruff|flake8):\s*)?noqa(?:\b|$)(.*)", re.IGNORECASE)
_NOQA_CODED_RE = re.compile(
    r"^\s*(?::\s*[A-Za-z]+\d+(?:\s*,\s*[A-Za-z]+\d+)*|\[\s*[A-Za-z]+\d+(?:\s*,\s*[A-Za-z]+\d+)*\s*\])"
)
_TYPE_IGNORE_RE = re.compile(r"#\s*type:\s*ignore\b(.*)")
_TYPE_IGNORE_CODED_RE = re.compile(r"^\s*\[\s*[A-Za-z0-9_.-]+(?:\s*,\s*[A-Za-z0-9_.-]+)*\s*\]")

_TS_SUPPRESS_RE = re.compile(r"(@ts-ignore|@ts-nocheck|@ts-expect-error)\b(.*)")
_ESLINT_DISABLE_RE = re.compile(r"(eslint-disable(?:-next-line|-line)?)\b(.*)")
_ESLINT_RULE_RE = re.compile(
    r"^\s*(?!reason:|owner:|expires:)[A-Za-z0-9@][A-Za-z0-9_@/-]*"
    r"(?:\s*,\s*[A-Za-z0-9@][A-Za-z0-9_@/-]*)*"
)

_METADATA_RE = re.compile(
    r"reason:\s*([^|\n]+?)\s*\|\s*owner:\s*([^|\n]+?)\s*\|\s*expires:\s*(\d{4}-\d{2}-\d{2})"
)
_PY_SKIP_RE = re.compile(r"\b(?:pytest\.mark\.skip|pytest\.skip|unittest\.skip)\b(?!\s*(?:If|Unless)\b)")
_JS_SKIP_ONLY_RE = re.compile(r"\b(?:describe|it|test|context|suite)\.(?:skip|only)\s*\(")
_ASSERT_TRUE_RE = re.compile(r"\bassert\s+True\b")

_JS_REGEX_PRECEDING_KEYWORDS: frozenset[str] = frozenset(
    {
        "return",
        "throw",
        "case",
        "delete",
        "void",
        "typeof",
        "instanceof",
        "in",
        "of",
        "else",
        "do",
        "yield",
        "await",
        "new",
        "export",
        "default",
    }
)


@dataclass(frozen=True)
class _InlineMetadata:
    reason: str
    owner: str
    expires_raw: str
    expires_date: date | None
    expired: bool
    invalid_owner: bool


def _parse_inline_metadata(text: str, *, today: date) -> _InlineMetadata | None:
    match = _METADATA_RE.search(text)
    if not match:
        return None
    reason = match.group(1).strip()
    owner = match.group(2).strip()
    expires_raw = match.group(3).strip()
    invalid_owner = not owner or owner.lower() in _AI_OWNERS
    try:
        parsed_date = date.fromisoformat(expires_raw)
    except ValueError:
        return _InlineMetadata(
            reason=reason,
            owner=owner,
            expires_raw=expires_raw,
            expires_date=None,
            expired=True,
            invalid_owner=invalid_owner,
        )
    return _InlineMetadata(
        reason=reason,
        owner=owner,
        expires_raw=expires_raw,
        expires_date=parsed_date,
        expired=parsed_date < today,
        invalid_owner=invalid_owner,
    )


def _configured_code_roots(ctx: CheckContext) -> tuple[str, ...] | None:
    roots: set[str] = set()
    for section in ("python", "typescript"):
        cfg = ctx.config.layer2_static.get(section, {})
        if isinstance(cfg, dict):
            paths = cfg.get("paths")
            if isinstance(paths, list):
                for item in paths:
                    norm = normalize_posix_path(str(item))
                    if norm:
                        roots.add(norm)
    return tuple(sorted(roots)) if roots else None


def _is_test_file(rel_path: str) -> bool:
    name = Path(rel_path).name.lower()
    parts = rel_path.lower().split("/")
    return (
        "tests" in parts
        or "test" in parts
        or name.startswith("test_")
        or name.endswith(("_test.py", ".test.ts", ".spec.ts", ".test.tsx", ".spec.tsx", ".test.js", ".spec.js"))
    )


def extract_python_comments_cached(
    ctx: CheckContext,
    rel_path: str,
    text: str,
    *,
    need_code: bool,
) -> tuple[list[tuple[int, str, bool]], dict[int, str]]:
    """Return Python (line_no, comment, is_standalone) and optional code-only lines."""
    py_cache = get_py_comments_cache(ctx)
    cached_comments = py_cache.get(rel_path)
    if cached_comments is not None and not need_code:
        return cached_comments, {}

    lines = text.splitlines()
    comments: list[tuple[int, str, bool]] = []
    code_tokens_by_line: dict[int, list[str]] = {}
    try:
        for tok in tokenize.generate_tokens(io.StringIO(text).readline):
            if tok.type == tokenize.COMMENT:
                if cached_comments is None:
                    ln, col = tok.start
                    src_line = lines[ln - 1] if 1 <= ln <= len(lines) else ""
                    standalone = src_line[:col].strip() == ""
                    comments.append((ln, tok.string, standalone))
            elif need_code and tok.type not in (
                tokenize.STRING,
                tokenize.NL,
                tokenize.NEWLINE,
                tokenize.INDENT,
                tokenize.DEDENT,
                tokenize.ENDMARKER,
                tokenize.ENCODING,
            ):
                code_tokens_by_line.setdefault(tok.start[0], []).append(tok.string)
    except (tokenize.TokenError, IndentationError):
        # Fallback for malformed Python files: split naive line comments.
        if cached_comments is None:
            comments = []
        for idx, line in enumerate(lines, start=1):
            hash_pos = line.find("#")
            if hash_pos != -1:
                if cached_comments is None:
                    standalone = line[:hash_pos].strip() == ""
                    comments.append((idx, line[hash_pos:], standalone))
                if need_code:
                    code_tokens_by_line[idx] = [line[:hash_pos]]
            elif need_code:
                code_tokens_by_line[idx] = [line]
        if cached_comments is None:
            py_cache[rel_path] = comments
        return (
            py_cache[rel_path],
            {ln: "".join(parts) for ln, parts in code_tokens_by_line.items()} if need_code else {},
        )

    if cached_comments is None:
        py_cache[rel_path] = comments
    return (
        py_cache[rel_path],
        {ln: _join_code_tokens(parts) for ln, parts in code_tokens_by_line.items()} if need_code else {},
    )


def _join_code_tokens(parts: list[str]) -> str:
    out: list[str] = []
    for tok in parts:
        if (
            out
            and tok not in {".", "(", ")", "[", "]", ",", ":"}
            and out[-1] not in {".", "@", "(", "["}
        ):
            out.append(" ")
        out.append(tok)
    return "".join(out)


def _scan_jsts_regex_literal(text: str, start: int) -> int | None:
    """Return end index after a JS/TS regex literal starting at '/', or None if unclosed."""
    n = len(text)
    i = start + 1
    in_char_class = False
    while i < n:
        ch = text[i]
        if ch == "\n" or ch == "\r":
            return None
        if ch == "\\":
            if i + 1 < n and text[i + 1] not in ("\n", "\r"):
                i += 2
                continue
            return None
        if ch == "[":
            in_char_class = True
        elif ch == "]" and in_char_class:
            in_char_class = False
        elif ch == "/" and not in_char_class:
            i += 1
            while i < n and (text[i].isalpha() or text[i] == "_"):
                i += 1
            return i
        i += 1
    return None


def extract_jsts_comments_and_code(
    text: str,
) -> tuple[list[tuple[int, str, bool]], dict[int, str]]:
    """Scan JS/TS source into (line_no, comment, is_standalone) and stripped code lines."""
    comments: list[tuple[int, str, bool]] = []
    code_chars: dict[int, list[str]] = {}
    n = len(text)
    i = 0
    line = 1
    line_start_idx = 0
    in_quote: str | None = None
    regex_allowed = True

    while i < n:
        ch = text[i]
        nxt = text[i + 1] if i + 1 < n else ""

        if in_quote is not None:
            if ch == "\\" and i + 1 < n:
                if text[i + 1] == "\n":
                    line += 1
                    line_start_idx = i + 2
                i += 2
                continue
            if ch == in_quote:
                in_quote = None
                regex_allowed = False
            if ch == "\n":
                line += 1
                line_start_idx = i + 1
            i += 1
            continue

        if ch in ("'", '"', "`"):
            in_quote = ch
            i += 1
            continue

        if ch == "/" and nxt == "/":
            standalone = text[line_start_idx:i].strip() == ""
            end = text.find("\n", i)
            if end == -1:
                comments.append((line, text[i:], standalone))
                break
            comments.append((line, text[i:end], standalone))
            line += 1
            i = end + 1
            line_start_idx = i
            continue

        if ch == "/" and nxt == "*":
            standalone = text[line_start_idx:i].strip() == ""
            end = text.find("*/", i + 2)
            block = text[i:] if end == -1 else text[i : end + 2]
            for offset, part in enumerate(block.splitlines()):
                ln = line + offset
                comments.append((ln, part, standalone if offset == 0 else True))
            if end == -1:
                break
            line += block.count("\n")
            last_nl = block.rfind("\n")
            if last_nl != -1:
                line_start_idx = i + last_nl + 1
            i = end + 2
            continue

        if ch == "/" and regex_allowed:
            regex_end = _scan_jsts_regex_literal(text, i)
            if regex_end is not None:
                i = regex_end
                regex_allowed = False
                continue

        if ch == "\n":
            line += 1
            line_start_idx = i + 1
            i += 1
            continue

        code_chars.setdefault(line, []).append(ch)
        if ch.isspace():
            i += 1
            continue

        if ch.isalpha() or ch in ("_", "$"):
            j = i + 1
            while j < n and (text[j].isalnum() or text[j] in ("_", "$")):
                j += 1
            ident = text[i:j]
            if j > i + 1:
                code_chars[line].extend(text[i + 1 : j])
            regex_allowed = ident in _JS_REGEX_PRECEDING_KEYWORDS
            i = j
            continue

        if ch.isdigit():
            regex_allowed = False
        elif ch in (")", "]", "}", "."):
            regex_allowed = False
        elif ch in ("+", "-") and nxt == ch:
            code_chars[line].append(nxt)
            regex_allowed = False
            i += 2
            continue
        else:
            regex_allowed = True

        i += 1

    return comments, {ln: "".join(chars) for ln, chars in code_chars.items()}


def _check_suppression_comment(
    rel_path: str,
    line_no: int,
    comment_text: str,
    *,
    is_python: bool,
    today: date,
) -> list[Finding]:
    findings: list[Finding] = []

    if is_python:
        noqa_match = _NOQA_RE.search(comment_text)
        if noqa_match:
            rest = noqa_match.group(1)
            coded_match = _NOQA_CODED_RE.match(rest)
            if not coded_match:
                findings.append(
                    Finding(
                        rule_id="L2.ESC.BLANKET_SUPPRESSION",
                        layer="L2_STATIC",
                        scope="code",
                        severity="error",
                        path=rel_path,
                        line=line_no,
                        message="Blanket `# noqa` without a specific rule code is forbidden.",
                        invariant="Every linter suppression must specify an exact rule code and approved exception metadata.",
                        fix_hint=(
                            "Fix the underlying lint violation instead of suppressing it.\n"
                            "If an external constraint blocks the fix, use `# noqa: <CODE>  # reason: ... | owner: <handle> | expires: YYYY-MM-DD`."
                        ),
                    )
                )
            else:
                meta = _parse_inline_metadata(comment_text, today=today)
                findings.extend(
                    _evaluate_coded_suppression(
                        rel_path,
                        line_no,
                        "coded `# noqa`",
                        meta,
                    )
                )

        ti_match = _TYPE_IGNORE_RE.search(comment_text)
        if ti_match:
            rest = ti_match.group(1)
            coded_match = _TYPE_IGNORE_CODED_RE.match(rest)
            if not coded_match:
                findings.append(
                    Finding(
                        rule_id="L2.ESC.BLANKET_SUPPRESSION",
                        layer="L2_STATIC",
                        scope="code",
                        severity="error",
                        path=rel_path,
                        line=line_no,
                        message="Blanket `# type: ignore` without a specific error code is forbidden.",
                        invariant="Every type-ignore suppression must specify an exact mypy error code and approved exception metadata.",
                        fix_hint=(
                            "Fix the type error at the boundary instead of ignoring it.\n"
                            "If unavoidable, use `# type: ignore[code]  # reason: ... | owner: <handle> | expires: YYYY-MM-DD`."
                        ),
                    )
                )
            else:
                meta = _parse_inline_metadata(comment_text, today=today)
                findings.extend(
                    _evaluate_coded_suppression(
                        rel_path,
                        line_no,
                        "coded `# type: ignore`",
                        meta,
                    )
                )
        return findings

    ts_match = _TS_SUPPRESS_RE.search(comment_text)
    if ts_match:
        directive = ts_match.group(1)
        meta = _parse_inline_metadata(comment_text, today=today)
        findings.extend(
            _evaluate_coded_suppression(
                rel_path,
                line_no,
                f"`{directive}`",
                meta,
            )
        )

    eslint_match = _ESLINT_DISABLE_RE.search(comment_text)
    if eslint_match:
        directive = eslint_match.group(1)
        rest = eslint_match.group(2)
        if not _ESLINT_RULE_RE.match(rest):
            findings.append(
                Finding(
                    rule_id="L2.ESC.BLANKET_SUPPRESSION",
                    layer="L2_STATIC",
                    scope="code",
                    severity="error",
                    path=rel_path,
                    line=line_no,
                    message=f"Blanket `{directive}` without specific rule names is forbidden.",
                    invariant="ESLint suppressions must name specific rules and carry approved exception metadata.",
                    fix_hint=(
                        "Fix the ESLint violation instead of disabling the entire linter.\n"
                        "If blocked by an upstream issue, scope to specific rules with `reason: ... | owner: <handle> | expires: YYYY-MM-DD`."
                    ),
                )
            )
        else:
            meta = _parse_inline_metadata(comment_text, today=today)
            findings.extend(
                _evaluate_coded_suppression(
                    rel_path,
                    line_no,
                    f"`{directive}`",
                    meta,
                )
            )

    return findings


def _evaluate_coded_suppression(
    rel_path: str,
    line_no: int,
    label: str,
    meta: _InlineMetadata | None,
) -> list[Finding]:
    if meta is not None:
        if meta.expired:
            return [
                Finding(
                    rule_id="L2.ESC.EXPIRED_SUPPRESSION",
                    layer="L2_STATIC",
                    scope="code",
                    severity="error",
                    path=rel_path,
                    line=line_no,
                    message=f"Inline suppression {label} expired on {meta.expires_raw}.",
                    invariant="Time-bounded inline suppressions must be resolved or re-approved before expiry.",
                    fix_hint=(
                        f"Remove the expired {label} suppression and fix the underlying issue.\n"
                        "If the upstream blocker remains, obtain human approval for a new expiry date."
                    ),
                )
            ]
        if not meta.reason or meta.invalid_owner:
            return [
                Finding(
                    rule_id="L2.ESC.UNAPPROVED_SUPPRESSION",
                    layer="L2_STATIC",
                    scope="code",
                    severity="error",
                    path=rel_path,
                    line=line_no,
                    message=f"Inline suppression {label} requires a human owner and non-empty reason.",
                    invariant="Suppressed rules must have a human owner, rationale, and expiry date.",
                    fix_hint=(
                        "Fix the underlying issue or set `reason: <why> | owner: <human-handle> | expires: YYYY-MM-DD`."
                    ),
                )
            ]
        return []

    return [
        Finding(
            rule_id="L2.ESC.UNAPPROVED_SUPPRESSION",
            layer="L2_STATIC",
            scope="code",
            severity="error",
            path=rel_path,
            line=line_no,
            message=f"Unapproved {label} suppression without inline metadata or valid exception waiver.",
            invariant="Every linter or type suppression must carry `reason | owner | expires` or an active entry in exceptions.yaml.",
            fix_hint=(
                "Fix the root issue instead of suppressing it.\n"
                "If unavoidable, add `reason: ... | owner: <handle> | expires: YYYY-MM-DD` or register an approved waiver in harness/project/exceptions.yaml."
            ),
        )
    ]


def _find_python_assert_true_lines(text: str) -> list[int]:
    if not _ASSERT_TRUE_RE.search(text):
        return []
    try:
        tree = ast.parse(text)
    except SyntaxError:
        return []
    lines: list[int] = []
    for node in ast.walk(tree):
        if (
            isinstance(node, ast.Assert)
            and isinstance(node.test, ast.Constant)
            and node.test.value is True
        ):
            lines.append(node.lineno)
    return sorted(set(lines))


class EscapeHatchCheck:
    """Block unapproved suppressions, expired waivers, and test-weakening bypasses."""

    id: str = "escape_hatches"
    layer: Layer = "L2_STATIC"
    scope: Scope = "code"
    fast: bool = True
    file_scope: FileScope = "file_scoped"

    def run(self, ctx: CheckContext) -> list[Finding]:
        begin_check_context(ctx, self.id)
        today = date.today()
        target_files = get_cached_code_files(ctx, _configured_code_roots(ctx), CODE_EXTS)
        has_git = has_git_dir(ctx)

        diff_lines: dict[str, list[tuple[int, str]]] = {}
        untracked: set[str] = set()
        if ctx.changed_only and has_git and target_files:
            target_rels = [rel for rel, _ in target_files]
            diff_lines = get_cached_diff_added_lines(ctx, targets=target_rels)
            missing = [rel for rel in target_rels if rel not in diff_lines]
            if missing:
                untracked = get_cached_untracked_set(ctx, targets=missing)

        findings: list[Finding] = []
        for rel_path, full_path in target_files:
            ext = full_path.suffix.lower()
            is_python = ext in PYTHON_EXTS
            is_test = is_python and _is_test_file(rel_path)

            allowed_lines: set[int] | None = None
            if ctx.changed_only and has_git:
                if rel_path in diff_lines:
                    added_entries = diff_lines[rel_path]
                    allowed_lines = {ln for ln, _ in added_entries}
                    added_joined = "\n".join(txt for _, txt in added_entries)
                    added_low = added_joined.lower()
                    has_cand = (
                        (
                            "noqa" in added_low
                            or ("ignore" in added_joined and "type:" in added_joined)
                            or "pytest.mark.skip" in added_joined
                            or "pytest.skip" in added_joined
                            or "unittest.skip" in added_joined
                            or (is_test and "assert" in added_joined)
                        )
                        if is_python
                        else (
                            "@ts-" in added_joined
                            or "eslint-disable" in added_joined
                            or ".skip(" in added_joined
                            or ".only(" in added_joined
                        )
                    )
                    if not has_cand:
                        continue
                elif rel_path in untracked:
                    allowed_lines = None
                else:
                    # Tracked file with 0 added lines (e.g., deletion-only edit): scan nothing.
                    continue

            text = read_cached_text(ctx, rel_path, full_path)
            if text is None:
                continue

            low = text.lower()
            need_comments = (
                ("noqa" in low or ("ignore" in text and "type:" in text))
                if is_python
                else ("@ts-" in text or "eslint-disable" in text)
            )
            need_skip_scan = (
                ("pytest.mark.skip" in text or "pytest.skip" in text or "unittest.skip" in text)
                if is_python
                else (".skip(" in text or ".only(" in text)
            )

            comments: list[tuple[int, str]] = []
            code_lines: dict[int, str] = {}
            if need_comments or need_skip_scan:
                if is_python:
                    detailed_py, code_lines = extract_python_comments_cached(
                        ctx,
                        rel_path,
                        text,
                        need_code=need_skip_scan,
                    )
                    comments = [(ln, raw) for ln, raw, _standalone in detailed_py]
                else:
                    detailed_comments, code_lines = extract_jsts_comments_and_code(text)
                    comments = [(ln, raw) for ln, raw, _standalone in detailed_comments]

            if need_comments:
                for line_no, c_text in comments:
                    if allowed_lines is not None and line_no not in allowed_lines:
                        continue
                    findings.extend(
                        _check_suppression_comment(
                            rel_path,
                            line_no,
                            c_text,
                            is_python=is_python,
                            today=today,
                        )
                    )

            if need_skip_scan:
                skip_rx = _PY_SKIP_RE if is_python else _JS_SKIP_ONLY_RE
                for line_no, line_code in sorted(code_lines.items()):
                    if allowed_lines is not None and line_no not in allowed_lines:
                        continue
                    match = skip_rx.search(line_code)
                    if match:
                        findings.append(
                            Finding(
                                rule_id="L2.ESC.TEST_WEAKENING",
                                layer="L2_STATIC",
                                scope="code",
                                severity="error",
                                path=rel_path,
                                line=line_no,
                                message=f"Unapproved test-skip/isolation marker `{match.group(0)}`.",
                                invariant="Tests must not be skipped or isolated with `.only(` without an approved exception.",
                                fix_hint=(
                                    "Fix the failing test and remove the skip/only marker.\n"
                                    "If blocked externally, register an approved waiver in harness/project/exceptions.yaml."
                                ),
                            )
                        )

            if is_test:
                for line_no in _find_python_assert_true_lines(text):
                    if allowed_lines is not None and line_no not in allowed_lines:
                        continue
                    findings.append(
                        Finding(
                            rule_id="L2.ESC.TEST_WEAKENING",
                            layer="L2_STATIC",
                            scope="code",
                            severity="error",
                            path=rel_path,
                            line=line_no,
                            message="Hollow stub assertion `assert True` weakens test verification.",
                            invariant="Tests must assert real observable behavior instead of tautological `assert True`.",
                            fix_hint=(
                                "Replace `assert True` with an assertion against real observable output.\n"
                                "Remove placeholder stub tests before merging."
                            ),
                        )
                    )

        return findings


CHECKS = (EscapeHatchCheck(),)
