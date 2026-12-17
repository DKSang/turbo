"""Layer 2 built-in escape-hatch, suppression-expiry, and test-weakening checks."""

from __future__ import annotations

import ast
import io
import re
import tokenize
from dataclasses import dataclass
from datetime import date
from pathlib import Path
from typing import Any, Sequence

from harness.core.schema import (
    CheckContext,
    FileScope,
    Finding,
    HarnessConfig,
    Layer,
    RiskTier,
    Scope,
    configured_code_roots,
    secrets_globs_config_key,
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
_PY_SKIP_RE = re.compile(
    r"\b(?:pytest\.mark\.(?:skip|xfail)|pytest\.(?:skip|xfail)|unittest\.skip)\b(?!\s*(?:If|Unless)\b)"
)
_JS_SKIP_ONLY_RE = re.compile(r"\b(?:describe|it|test|context|suite)\.(?:skip|only)\s*\(")
_ASSERT_TRUE_RE = re.compile(r"\bassert\s+True\b")
_ASSERT_STMT_RE = re.compile(r"(?:^|[;:])\s*assert(?=\s|\(|\\|$)")

@dataclass(frozen=True)
class _InlineMetadata:
    reason: str
    owner: str
    expires_raw: str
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
            expired=True,
            invalid_owner=invalid_owner,
        )
    return _InlineMetadata(
        reason=reason,
        owner=owner,
        expires_raw=expires_raw,
        expired=parsed_date < today,
        invalid_owner=invalid_owner,
    )


def _is_test_file(rel_path: str) -> bool:
    name = Path(rel_path).name.lower()
    parts = rel_path.lower().split("/")
    return (
        "tests" in parts
        or "test" in parts
        or name.startswith("test_")
        or name.endswith(("_test.py", ".test.ts", ".spec.ts", ".test.tsx", ".spec.tsx", ".test.js", ".spec.js"))
    )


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


def _find_python_assert_lines(text: str) -> list[int]:
    try:
        tree = ast.parse(text)
    except SyntaxError:
        lines: set[int] = set()
        try:
            for tok in tokenize.generate_tokens(io.StringIO(text).readline):
                if tok.type == tokenize.NAME and tok.string == "assert":
                    lines.add(tok.start[0])
        except (tokenize.TokenError, IndentationError):
            pass
        return sorted(lines)
    return sorted({node.lineno for node in ast.walk(tree) if isinstance(node, ast.Assert)})


def _strip_line_strings_and_comments(
    line_text: str,
    triple_delim: str | None,
) -> tuple[str, str | None]:
    n = len(line_text)
    i = 0
    if triple_delim is not None:
        while i < n:
            if line_text[i] == "\\":
                i += 2
                continue
            if line_text.startswith(triple_delim, i):
                i += 3
                triple_delim = None
                break
            i += 1
        if triple_delim is not None:
            return "", triple_delim

    code_parts: list[str] = []
    in_single: str | None = None
    while i < n:
        ch = line_text[i]
        if ch == "\\":
            if in_single is None:
                code_parts.append(ch)
                if i + 1 < n:
                    code_parts.append(line_text[i + 1])
            i += 2
            continue
        if in_single is not None:
            if ch == in_single:
                in_single = None
            i += 1
            continue
        if ch == "#":
            break
        if line_text.startswith('"""', i) or line_text.startswith("'''", i):
            delim = line_text[i : i + 3]
            i += 3
            closed = False
            while i < n:
                if line_text[i] == "\\":
                    i += 2
                    continue
                if line_text.startswith(delim, i):
                    i += 3
                    closed = True
                    break
                i += 1
            if not closed:
                return "".join(code_parts), delim
            continue
        if ch in ('"', "'"):
            in_single = ch
            i += 1
            continue
        code_parts.append(ch)
        i += 1

    return "".join(code_parts), None


def _removed_assert_lines(removed_entries: Sequence[tuple[int, str]]) -> list[int]:
    lines: list[int] = []
    triple_delim: str | None = None
    prev_line: int | None = None
    for line_no, raw_line in removed_entries:
        if prev_line is not None and line_no != prev_line + 1:
            triple_delim = None
        prev_line = line_no
        code_only, triple_delim = _strip_line_strings_and_comments(raw_line, triple_delim)
        if code_only and _ASSERT_STMT_RE.search(code_only):
            lines.append(line_no)
    return lines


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

    def effective_config_key(self, config: HarnessConfig, risk_tier: RiskTier) -> Any:
        roots = configured_code_roots(config)
        return {
            "escape_hatches": config.layer2_static.get("escape_hatches"),
            "code_roots": list(roots) if roots is not None else None,
            "secrets_globs": secrets_globs_config_key(config),
        }

    def run(self, ctx: CheckContext) -> list[Finding]:
        ctx.begin_check_pass(self.id)
        today = date.today()
        target_files = ctx.cached_code_files(configured_code_roots(ctx.config), CODE_EXTS)
        has_git = ctx.has_git_dir()

        diff_lines: dict[str, list[tuple[int, str]]] = {}
        diff_removed_lines: dict[str, list[tuple[int, str]]] = {}
        untracked: set[str] = set()
        if ctx.changed_only and has_git and target_files:
            target_rels = [rel for rel, _ in target_files]
            diff_lines = ctx.cached_diff_added_lines(targets=target_rels)
            diff_removed_lines = ctx.cached_diff_removed_lines(targets=target_rels)
            missing = [
                rel for rel in target_rels
                if rel not in diff_lines and rel not in diff_removed_lines
            ]
            if missing:
                untracked = ctx.cached_untracked_set(targets=missing)

        findings: list[Finding] = []
        for rel_path, full_path in target_files:
            ext = full_path.suffix.lower()
            is_python = ext in PYTHON_EXTS
            is_test = is_python and _is_test_file(rel_path)

            allowed_lines: set[int] | None = None
            has_added_cand = True
            has_removed_assert_cand = False
            if ctx.changed_only and has_git:
                if rel_path in diff_lines or rel_path in diff_removed_lines:
                    added_entries = diff_lines.get(rel_path, [])
                    allowed_lines = {ln for ln, _ in added_entries}
                    added_joined = "\n".join(txt for _, txt in added_entries)
                    added_low = added_joined.lower()
                    has_added_cand = (
                        (
                            "noqa" in added_low
                            or ("ignore" in added_joined and "type:" in added_joined)
                            or "pytest.mark.skip" in added_joined
                            or "pytest.skip" in added_joined
                            or "pytest.mark.xfail" in added_joined
                            or "pytest.xfail" in added_joined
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
                    has_removed_assert_cand = is_test and any(
                        "assert" in txt for _, txt in diff_removed_lines.get(rel_path, [])
                    )
                    if not has_added_cand and not has_removed_assert_cand:
                        continue
                elif rel_path in untracked:
                    allowed_lines = None
                else:
                    continue

            text = ctx.read_cached_text(rel_path, full_path)
            if text is None:
                continue

            low = text.lower()
            need_comments = has_added_cand and (
                ("noqa" in low or ("ignore" in text and "type:" in text))
                if is_python
                else ("@ts-" in text or "eslint-disable" in text)
            )
            need_skip_scan = has_added_cand and (
                (
                    "pytest.mark.skip" in text
                    or "pytest.skip" in text
                    or "pytest.mark.xfail" in text
                    or "pytest.xfail" in text
                    or "unittest.skip" in text
                )
                if is_python
                else (".skip(" in text or ".only(" in text)
            )

            comments: list[tuple[int, str]] = []
            code_lines: dict[int, str] = {}
            if need_comments or need_skip_scan:
                if is_python:
                    detailed_py, code_lines = ctx.extract_python_comments(
                        rel_path,
                        text,
                        need_code=need_skip_scan,
                    )
                    comments = [(ln, raw) for ln, raw, _standalone in detailed_py]
                else:
                    detailed_comments, code_lines = ctx.extract_jsts_comments_and_code(rel_path, text)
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

            if is_test and has_added_cand:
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

            if ctx.changed_only and has_git and is_test and has_removed_assert_cand:
                removed_asserts = _removed_assert_lines(diff_removed_lines.get(rel_path, []))
                if removed_asserts:
                    added_set = allowed_lines if allowed_lines is not None else set()
                    added_asserts = [
                        ln for ln in _find_python_assert_lines(text) if ln in added_set
                    ]
                    if len(removed_asserts) > len(added_asserts):
                        findings.append(
                            Finding(
                                rule_id="L2.ESC.TEST_WEAKENING",
                                layer="L2_STATIC",
                                scope="code",
                                severity="error",
                                path=rel_path,
                                line=removed_asserts[0],
                                message=(
                                    f"Net test assertion deletion: removed {len(removed_asserts)} assert statement(s) "
                                    f"but added {len(added_asserts)}."
                                ),
                                invariant="Modifying existing Python test files must not delete assertions without replacement.",
                                fix_hint=(
                                    "Restore the deleted assert statement(s) or replace them with equally strong assertions.\n"
                                    "If removing obsolete test cases intentionally, obtain an approved waiver in harness/project/exceptions.yaml."
                                ),
                            )
                        )

        return findings


CHECKS = (EscapeHatchCheck(),)
