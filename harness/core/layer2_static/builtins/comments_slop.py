"""Layer 2 built-in comment hygiene, dead-code block, and empty-stub checks."""

from __future__ import annotations

import ast
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Mapping

from harness.core.scan_cache import (
    JS_REGEX_PRECEDING_KEYWORDS,
    scan_jsts_regex_literal,
)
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

_DEFAULT_TICKET_PATTERN = r"(AB#\d+|GH#\d+|#\d+|[A-Z]+-\d+)"
_TODO_MARKER_RE = re.compile(r"\b(TODO|FIXME|HACK)\b")

_WORKAROUND_RE = re.compile(
    r"(?i)\b(?:"
    r"temporary\s+workaround|"
    r"temp\s+workaround|"
    r"quick\s+fix|"
    r"quick\s+hack|"
    r"hack\s+to\s+make\s+(?:the\s+)?tests?\s+pass|"
    r"to\s+make\s+(?:the\s+)?tests?\s+pass|"
    r"workaround\s+for\s+now|"
    r"dirty\s+hack|"
    r"band-?aid\s+fix|"
    r"bypass(?:ing)?\s+(?:the\s+)?(?:check|lint|linter|typecheck|validation|test)"
    r")\b"
)

_PY_CODE_COMMENT_RE = re.compile(
    r"^(?:"
    r"(?:async\s+)?def\s+[A-Za-z_]\w*\s*\(|"
    r"class\s+[A-Za-z_]\w*(?:\s*\([^)]*\))?\s*:|"
    r"(?:if|elif|while)\s+.+:|"
    r"(?:else|try|finally)\s*:|"
    r"except(?:\s+.+)?\s*:|"
    r"for\s+.+\s+in\s+.+:|"
    r"with\s+.+:|"
    r"(?:return|raise|assert|yield|del)\b.*|"
    r"pass\s*$|"
    r"(?:import\s+[A-Za-z_]|from\s+[A-Za-z_.]+?\s+import\s+)|"
    r"@[A-Za-z_][A-Za-z0-9_.]*(?:\([^)]*\))?\s*$|"
    r"[A-Za-z_][A-Za-z0-9_.\[\]]*\s*[+\-*/]?=\s*[^=].*|"
    r"[A-Za-z_][A-Za-z0-9_.]*\([^)]*\)\s*,?\s*$|"
    r"[A-Za-z_][A-Za-z0-9_.]*\(\s*$|"
    r"[\{\[\(\}\]\)]+,?\s*$|"
    r"['\"][^'\"]+['\"]\s*:\s*.+"
    r")"
)

_JS_CODE_COMMENT_RE = re.compile(
    r"^(?:"
    r"(?:export\s+)?(?:async\s+)?function\s+[A-Za-z_$]|"
    r"(?:export\s+)?(?:const|let|var)\s+[A-Za-z_$]|"
    r"(?:import|export)\s+.+(?:from\s+|[{;])|"
    r"(?:if|for|while|switch|catch)\s*\(.*\)\s*\{?|"
    r"(?:else|try|finally)\s*\{?|"
    r"(?:class|interface|type)\s+[A-Za-z_$]|"
    r"return(?:\s+.+)?;?\s*$|"
    r"[A-Za-z_$][A-Za-z0-9_$.]*\s*=\s*[^=].*|"
    r"[A-Za-z_$][A-Za-z0-9_$.]*\(.*\);?\s*$|"
    r"[\}\]\)]+;?,?\s*$|"
    r".*[;{}]$"
    r")"
)

_COMMENTED_BLOCK_MIN_LINES = 4
_STMT_BLOCK_ATTRS: tuple[str, ...] = ("body", "orelse", "finalbody")


def _is_test_file(rel_path: str) -> bool:
    name = Path(rel_path).name.lower()
    parts = rel_path.lower().split("/")
    return (
        "tests" in parts
        or "test" in parts
        or name == "conftest.py"
        or name.startswith("test_")
        or name.endswith(("_test.py", ".test.ts", ".spec.ts", ".test.tsx", ".spec.tsx", ".test.js", ".spec.js"))
    )


def _strip_comment_prefix(raw: str, *, is_python: bool) -> str:
    s = raw.strip()
    if is_python:
        return s.lstrip("#").strip()
    if s.startswith("//"):
        return s[2:].strip()
    if s.startswith("/*"):
        s = s[2:]
    if s.endswith("*/"):
        s = s[:-2]
    if s.startswith("*"):
        s = s[1:]
    return s.strip()


def _looks_like_code(body: str, *, is_python: bool) -> bool:
    if not body:
        return False
    if set(body) <= {"-", "=", "*", "#", "/", " "}:
        return False
    rx = _PY_CODE_COMMENT_RE if is_python else _JS_CODE_COMMENT_RE
    return rx.match(body) is not None


def _find_commented_code_blocks(
    comments: list[tuple[int, str, bool]],
    *,
    is_python: bool,
    allowed_lines: set[int] | None,
) -> list[int]:
    """Return start line numbers of consecutive >=4-line commented-out code blocks."""
    code_lines: list[int] = []
    for line_no, raw, standalone in comments:
        if not standalone:
            continue
        if allowed_lines is not None and line_no not in allowed_lines:
            continue
        body = _strip_comment_prefix(raw, is_python=is_python)
        if _looks_like_code(body, is_python=is_python):
            code_lines.append(line_no)

    if len(code_lines) < _COMMENTED_BLOCK_MIN_LINES:
        return []

    block_starts: list[int] = []
    run_start = code_lines[0]
    run_len = 1
    prev = code_lines[0]
    for ln in code_lines[1:]:
        if ln == prev + 1:
            run_len += 1
        else:
            if run_len >= _COMMENTED_BLOCK_MIN_LINES:
                block_starts.append(run_start)
            run_start = ln
            run_len = 1
        prev = ln
    if run_len >= _COMMENTED_BLOCK_MIN_LINES:
        block_starts.append(run_start)
    return block_starts


def _is_abstract_or_protocol_class(node: ast.ClassDef) -> bool:
    for base in node.bases:
        try:
            rendered = ast.unparse(base)
        except Exception:
            continue
        if any(tok in rendered for tok in ("Protocol", "ABC", "ABCMeta")):
            return True
    for kw in node.keywords:
        if kw.arg == "metaclass":
            try:
                if "ABCMeta" in ast.unparse(kw.value):
                    return True
            except Exception:
                continue
    return False


def _has_abstract_or_overload_decorator(node: ast.FunctionDef | ast.AsyncFunctionDef) -> bool:
    for dec in node.decorator_list:
        try:
            rendered = ast.unparse(dec)
        except Exception:
            continue
        if any(tok in rendered for tok in ("abstractmethod", "overload")):
            return True
    return False


def _empty_body_reason(node: ast.FunctionDef | ast.AsyncFunctionDef) -> str | None:
    body = node.body
    if (
        body
        and isinstance(body[0], ast.Expr)
        and isinstance(body[0].value, ast.Constant)
        and isinstance(body[0].value.value, str)
    ):
        body = body[1:]
    if not body:
        return "docstring-only empty body"
    if len(body) != 1:
        return None
    stmt = body[0]
    if isinstance(stmt, ast.Pass):
        return "`pass` stub body"
    if (
        isinstance(stmt, ast.Expr)
        and isinstance(stmt.value, ast.Constant)
        and stmt.value.value is Ellipsis
    ):
        return "`...` ellipsis stub body"
    if isinstance(stmt, ast.Raise) and stmt.exc is not None:
        try:
            if "NotImplementedError" in ast.unparse(stmt.exc):
                return "`raise NotImplementedError` stub body"
        except Exception:
            return None
    return None


_STUB_TOKEN_RE = re.compile(
    r"(?:^[ \t]*(?:pass|\.\.\.)|:[ \t]*(?:pass|\.\.\.)|NotImplementedError)",
    re.MULTILINE,
)
_ONE_LINE_DOC_DEF_RE = re.compile(
    r"^[ \t]*(?:async[ \t]+)?def\b[^\n]*:[ \t]*[rRuUbBfF]{0,2}['\"]",
    re.MULTILINE,
)
_DEF_LINE_RE = re.compile(r"^([ \t]*)(?:async[ \t]+)?def\b")
_QUOTED_START_RE = re.compile(r"^[rRuUbBfF]{0,2}('''|\"\"\"|'|\")")


def _leading_indent(line: str) -> int:
    ws = line[: len(line) - len(line.lstrip())]
    return len(ws.expandtabs(4))


def _has_empty_stub_candidate(text: str) -> bool:
    if "def" not in text:
        return False
    if _STUB_TOKEN_RE.search(text):
        return True
    if '"' not in text and "'" not in text:
        return False
    if _ONE_LINE_DOC_DEF_RE.search(text):
        return True
    lines = text.splitlines()
    n = len(lines)
    i = 0
    while i < n:
        match = _DEF_LINE_RE.match(lines[i])
        if not match:
            i += 1
            continue
        def_indent = len(match.group(1).expandtabs(4))
        j = i
        while j < n:
            if lines[j].split("#", 1)[0].rstrip().endswith(":"):
                break
            j += 1
        k = j + 1
        while k < n:
            stripped = lines[k].strip()
            if stripped and not stripped.startswith("#"):
                break
            k += 1
        if k >= n:
            return True
        body_first = lines[k].lstrip()
        q_match = _QUOTED_START_RE.match(body_first)
        if not q_match:
            i = k
            continue
        delim = q_match.group(1)
        end_line = k
        if delim in ('"""', "'''"):
            rest = body_first[q_match.end() :]
            if delim not in rest:
                end_line = k + 1
                while end_line < n and delim not in lines[end_line]:
                    end_line += 1
        m = end_line + 1
        while m < n:
            stripped = lines[m].strip()
            if stripped and not stripped.startswith("#"):
                break
            m += 1
        if m >= n or _leading_indent(lines[m]) <= def_indent:
            return True
        i = m
    return False


def _find_empty_production_functions(
    text: str,
    *,
    allowed_lines: set[int] | None,
) -> list[tuple[int, str, str]]:
    if not _has_empty_stub_candidate(text):
        return []
    try:
        tree = ast.parse(text)
    except SyntaxError:
        return []

    hits: list[tuple[int, str, str]] = []

    def _walk_stmts(stmts: list[ast.stmt], in_abstract_cls: bool) -> None:
        for stmt in stmts:
            if isinstance(stmt, ast.ClassDef):
                cls_abstract = in_abstract_cls or _is_abstract_or_protocol_class(stmt)
                _walk_stmts(stmt.body, cls_abstract)
            elif isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
                if not in_abstract_cls and not _has_abstract_or_overload_decorator(stmt):
                    reason = _empty_body_reason(stmt)
                    if reason is not None:
                        end_ln = stmt.end_lineno or stmt.lineno
                        if allowed_lines is None or any(
                            ln in allowed_lines for ln in range(stmt.lineno, end_ln + 1)
                        ):
                            hits.append((stmt.lineno, stmt.name, reason))
                _walk_stmts(stmt.body, False)
            else:
                for attr in _STMT_BLOCK_ATTRS:
                    sub = getattr(stmt, attr, None)
                    if isinstance(sub, list):
                        _walk_stmts(sub, in_abstract_cls)
                handlers = getattr(stmt, "handlers", None)
                if isinstance(handlers, list):
                    for handler in handlers:
                        _walk_stmts(handler.body, in_abstract_cls)
                cases = getattr(stmt, "cases", None)
                if isinstance(cases, list):
                    for case in cases:
                        _walk_stmts(case.body, in_abstract_cls)

    _walk_stmts(tree.body, False)
    return hits


def _ticket_config(ctx: CheckContext) -> tuple[bool, re.Pattern[str]]:
    cfg = ctx.config.layer2_static.get("comments_slop", {})
    require_ticket = True
    raw_pattern = _DEFAULT_TICKET_PATTERN
    if isinstance(cfg, dict):
        if isinstance(cfg.get("require_ticket_for_todo"), bool):
            require_ticket = cfg["require_ticket_for_todo"]
        if isinstance(cfg.get("ticket_pattern"), str) and cfg["ticket_pattern"].strip():
            raw_pattern = cfg["ticket_pattern"]
    try:
        compiled = re.compile(raw_pattern)
    except re.error:
        compiled = re.compile(_DEFAULT_TICKET_PATTERN)
    return require_ticket, compiled


_PY_DIRECTIVE_RE = re.compile(r"^#\s*(?:type:\s*ignore|noqa\b|pragma\b|fmt:|pyright:|mypy:)", re.IGNORECASE)
_PY_ENCODING_COOKIE_RE = re.compile(r"^#.*?coding[:=]\s*[-\w.]+")
_JS_DIRECTIVE_RE = re.compile(
    r"^(?:eslint-|@ts-expect-error|@ts-ignore|prettier-ignore|istanbul\s+ignore|biome-ignore)"
)
_JS_TRIPLE_SLASH_REFERENCE_RE = re.compile(r"^///\s*<reference\b")
_LICENSE_RE = re.compile(r"license|copyright", re.IGNORECASE)
_JS_EXPORTED_BODY_RE = re.compile(
    r"^\s*export\s+(?:default\s+)?(?:declare\s+)?(?:(?:abstract\s+)?(?:class|interface|enum)\b|type\b[^=]*=\s*$)"
)
_JS_EXPORT_KEYWORD_RE = re.compile(r"export\b")

FORBIDDEN_COMMENT_RULE_ID = "L2.COMMENT.FORBIDDEN"


@dataclass(frozen=True)
class _SourceComment:
    start_line: int
    end_line: int
    text: str
    standalone: bool
    code_before: bool
    exported_doc: bool = False


def _scan_jsts_source_comments(text: str) -> list[_SourceComment]:
    """Scan JS/TS source into whole comments, skipping strings, nested templates and regex literals."""
    comments: list[_SourceComment] = []
    n = len(text)
    i = 0
    if text.startswith("#!"):
        newline = text.find("\n")
        i = n if newline == -1 else newline
    line = 1
    line_start = 0
    seen_code = False
    regex_allowed = True
    in_template = False
    braces: list[bool] = []
    suspended_braces: list[list[bool]] = []
    statement: list[str] = []

    while i < n:
        ch = text[i]
        nxt = text[i + 1] if i + 1 < n else ""

        if in_template:
            if ch == "\\" and i + 1 < n:
                if nxt == "\n":
                    line += 1
                    line_start = i + 2
                i += 2
                continue
            if ch == "`":
                in_template = False
                regex_allowed = False
            elif ch == "$" and nxt == "{":
                in_template = False
                suspended_braces.append(braces)
                braces = []
                i += 2
                continue
            elif ch == "\n":
                line += 1
                line_start = i + 1
            i += 1
            continue

        if ch == "\n":
            line += 1
            line_start = i + 1
            i += 1
            continue
        if ch.isspace():
            i += 1
            continue

        if ch == "/" and nxt == "/":
            end = text.find("\n", i)
            end = n if end == -1 else end
            comments.append(
                _SourceComment(line, line, text[i:end], text[line_start:i].strip() == "", seen_code)
            )
            i = end
            continue

        if ch == "/" and nxt == "*":
            end = text.find("*/", i + 2)
            stop = n if end == -1 else end + 2
            block = text[i:stop]
            exported_doc = False
            if block.startswith("/**") and block != "/**/":
                following = text[stop:].lstrip()
                exported_doc = _JS_EXPORT_KEYWORD_RE.match(following) is not None or (bool(braces) and braces[-1])
            end_line = line + block.count("\n")
            comments.append(
                _SourceComment(line, end_line, block, text[line_start:i].strip() == "", seen_code, exported_doc)
            )
            line = end_line
            last_newline = block.rfind("\n")
            if last_newline != -1:
                line_start = i + last_newline + 1
            i = stop
            continue

        seen_code = True

        if ch in ("'", '"'):
            j = i + 1
            while j < n and text[j] != ch and text[j] != "\n":
                j += 2 if text[j] == "\\" else 1
            i = min(j + 1, n)
            statement.append('"')
            regex_allowed = False
            continue

        if ch == "`":
            in_template = True
            statement.append('"')
            i += 1
            continue

        if ch == "/" and regex_allowed:
            regex_end = scan_jsts_regex_literal(text, i)
            if regex_end is not None:
                i = regex_end
                statement.append("/")
                regex_allowed = False
                continue

        if ch == "{":
            header = "".join(statement)
            is_member_literal = bool(braces) and braces[-1] and "(" not in header
            braces.append(_JS_EXPORTED_BODY_RE.match(header) is not None or is_member_literal)
            statement = []
            regex_allowed = True
        elif ch == "}":
            statement = []
            if braces:
                braces.pop()
            elif suspended_braces:
                braces = suspended_braces.pop()
                in_template = True
                i += 1
                continue
            regex_allowed = False
        elif ch == ";":
            statement = []
            regex_allowed = True
        elif ch.isalpha() or ch in ("_", "$"):
            j = i + 1
            while j < n and (text[j].isalnum() or text[j] in ("_", "$")):
                j += 1
            statement.append(text[i:j] + " ")
            regex_allowed = text[i:j] in JS_REGEX_PRECEDING_KEYWORDS
            i = j
            continue
        else:
            statement.append(ch)
            regex_allowed = ch not in (")", "]", ".") and not ch.isdigit()
        i += 1

    return comments


def _python_source_comments(comments: list[tuple[int, str, bool]], text: str) -> list[_SourceComment]:
    first_code_line = next(
        (
            number
            for number, raw in enumerate(text.splitlines(), start=1)
            if raw.strip() and not raw.lstrip().startswith("#")
        ),
        None,
    )
    return [
        _SourceComment(
            line_no,
            line_no,
            raw,
            standalone,
            first_code_line is not None and line_no > first_code_line,
        )
        for line_no, raw, standalone in comments
    ]


def _is_tool_directive(comment: _SourceComment, *, is_python: bool) -> bool:
    if is_python:
        if _PY_DIRECTIVE_RE.match(comment.text):
            return True
        if comment.start_line == 1 and comment.text.startswith("#!"):
            return True
        return comment.start_line <= 2 and _PY_ENCODING_COOKIE_RE.match(comment.text) is not None
    if _JS_TRIPLE_SLASH_REFERENCE_RE.match(comment.text):
        return True
    return _JS_DIRECTIVE_RE.match(_strip_comment_prefix(comment.text, is_python=False)) is not None


def _find_forbidden_comments(
    comments: list[_SourceComment],
    *,
    is_python: bool,
    require_ticket: bool,
    ticket_re: re.Pattern[str],
) -> list[_SourceComment]:
    candidates: list[_SourceComment] = []
    for comment in comments:
        if _is_tool_directive(comment, is_python=is_python) or comment.exported_doc:
            continue
        marker = _TODO_MARKER_RE.search(comment.text)
        if marker and (ticket_re.search(comment.text) is not None or require_ticket):
            continue
        candidates.append(comment)

    if candidates and not candidates[0].code_before:
        header = [candidates[0]]
        for comment in candidates[1:]:
            if comment.standalone and comment.start_line == header[-1].end_line + 1:
                header.append(comment)
            else:
                break
        if _LICENSE_RE.search("\n".join(c.text for c in header)):
            candidates = candidates[len(header) :]
    return candidates


def _forbid_comments_enabled(ctx: CheckContext) -> bool:
    cfg = ctx.config.layer2_static.get("comments_slop", {})
    return isinstance(cfg, dict) and cfg.get("forbid_comments") is True


def _has_candidate_comment_run(text: str, *, is_python: bool) -> bool:
    """Fast pre-filter before full tokenization to skip files without >=4 consecutive comment lines."""
    run = 0
    if is_python:
        for line in text.splitlines():
            if line.lstrip().startswith("#"):
                run += 1
                if run >= _COMMENTED_BLOCK_MIN_LINES:
                    return True
            else:
                run = 0
        return False
    for line in text.splitlines():
        s = line.lstrip()
        if s.startswith(("//", "/*", "*")):
            run += 1
            if run >= _COMMENTED_BLOCK_MIN_LINES:
                return True
        else:
            run = 0
    return False


def _may_have_workaround_phrase(text: str) -> bool:
    low = text.lower()
    return (
        "workaround" in low
        or "quick " in low
        or "hack" in low
        or "band" in low
        or "bypass" in low
        or "pass" in low
    )


def _comments_slop_config_payload(
    config: HarnessConfig,
    *,
    forbid_comments: bool | None = None,
) -> dict[str, Any]:
    cfg = config.layer2_static.get("comments_slop")
    require_ticket = True
    ticket_pattern = _DEFAULT_TICKET_PATTERN
    effective_forbid = False
    if isinstance(cfg, Mapping):
        if isinstance(cfg.get("require_ticket_for_todo"), bool):
            require_ticket = cfg["require_ticket_for_todo"]
        if isinstance(cfg.get("ticket_pattern"), str) and cfg["ticket_pattern"].strip():
            ticket_pattern = cfg["ticket_pattern"]
        effective_forbid = cfg.get("forbid_comments") is True
    roots = configured_code_roots(config)
    return {
        "require_ticket": require_ticket,
        "ticket_pattern": ticket_pattern,
        "forbid_comments": effective_forbid if forbid_comments is None else forbid_comments,
        "code_roots": list(roots) if roots is not None else None,
        "secrets_globs": secrets_globs_config_key(config),
    }


class CommentsSlopCheck:
    """Detect bare TODO/FIXME/HACK markers, commented-out code, workaround slop, and empty stubs."""

    id: str = "comments_slop"
    layer: Layer = "L2_STATIC"
    scope: Scope = "code"
    fast: bool = True
    file_scope: FileScope = "file_scoped"

    def effective_config_key(self, config: HarnessConfig, risk_tier: RiskTier) -> Any:
        return _comments_slop_config_payload(config)

    def project_cached_findings(
        self,
        config: HarnessConfig,
        risk_tier: RiskTier,
        lookup: Callable[[Any], list[Finding] | None],
    ) -> list[Finding] | None:
        payload = _comments_slop_config_payload(config)
        if payload["forbid_comments"]:
            return None
        superset = lookup(_comments_slop_config_payload(config, forbid_comments=True))
        if superset is None:
            return None
        return [f for f in superset if f.rule_id != FORBIDDEN_COMMENT_RULE_ID]

    def run(self, ctx: CheckContext) -> list[Finding]:
        ctx.begin_check_pass(self.id)
        require_ticket, ticket_re = _ticket_config(ctx)
        forbid_comments = _forbid_comments_enabled(ctx)
        target_files = ctx.cached_code_files(configured_code_roots(ctx.config), CODE_EXTS)
        has_git = ctx.has_git_dir()

        diff_lines: dict[str, list[tuple[int, str]]] = {}
        untracked: set[str] = set()
        if ctx.changed_only and has_git and target_files:
            target_rels = [rel for rel, _ in target_files]
            diff_lines = ctx.cached_diff_added_lines(targets=target_rels)
            missing = [rel for rel in target_rels if rel not in diff_lines]
            if missing:
                untracked = ctx.cached_untracked_set(targets=missing)

        findings: list[Finding] = []
        for rel_path, full_path in target_files:
            ext = full_path.suffix.lower()
            is_python = ext in PYTHON_EXTS
            check_empty = ext == ".py" and not _is_test_file(rel_path)

            allowed_lines: set[int] | None = None
            if ctx.changed_only and has_git:
                if rel_path in diff_lines:
                    added_entries = diff_lines[rel_path]
                    allowed_lines = {ln for ln, _ in added_entries}
                    added_joined = "\n".join(txt for _, txt in added_entries)
                    has_c_cand = (
                        ("#" in added_joined)
                        if is_python
                        else ("//" in added_joined or "/*" in added_joined or "*" in added_joined)
                    )
                    has_e_cand = check_empty and (
                        "pass" in added_joined
                        or "..." in added_joined
                        or "NotImplementedError" in added_joined
                        or '"' in added_joined
                        or "'" in added_joined
                        or "def" in added_joined
                    )
                    if not has_c_cand and not has_e_cand:
                        continue
                elif rel_path in untracked:
                    allowed_lines = None
                else:
                    continue

            text = ctx.read_cached_text(rel_path, full_path)
            if text is None:
                continue

            has_comment_marker = ("#" in text) if is_python else ("//" in text or "/*" in text)
            need_todo = require_ticket and ("TODO" in text or "FIXME" in text or "HACK" in text)
            need_workaround = _may_have_workaround_phrase(text) and (_WORKAROUND_RE.search(text) is not None)
            need_comment_scan = has_comment_marker and (
                need_todo or need_workaround or _has_candidate_comment_run(text, is_python=is_python)
            )
            if forbid_comments and has_comment_marker:
                source_comments = (
                    _python_source_comments(ctx.extract_python_comments(rel_path, text, need_code=False)[0], text)
                    if is_python
                    else _scan_jsts_source_comments(text)
                )
                for comment in _find_forbidden_comments(
                    source_comments,
                    is_python=is_python,
                    require_ticket=require_ticket,
                    ticket_re=ticket_re,
                ):
                    if allowed_lines is not None and not any(
                        ln in allowed_lines for ln in range(comment.start_line, comment.end_line + 1)
                    ):
                        continue
                    findings.append(
                        Finding(
                            rule_id=FORBIDDEN_COMMENT_RULE_ID,
                            layer="L2_STATIC",
                            scope="code",
                            severity="error",
                            path=rel_path,
                            line=comment.start_line,
                            message="Code comment found; this repo forbids comments.",
                            invariant="Comments go stale and mislead readers; intent lives in names, types, tests and checks.",
                            fix_hint=(
                                "Delete the comment.\n"
                                "If it states a real constraint, encode it as a name, type, test or check instead."
                            ),
                        )
                    )

            if need_comment_scan:
                comments = (
                    ctx.extract_python_comments(rel_path, text, need_code=False)[0]
                    if is_python
                    else ctx.extract_jsts_comments_and_code(rel_path, text)[0]
                )
                for line_no, raw_comment, _standalone in comments:
                    if allowed_lines is not None and line_no not in allowed_lines:
                        continue
                    if require_ticket:
                        todo_match = _TODO_MARKER_RE.search(raw_comment)
                        if todo_match and ticket_re.search(raw_comment) is None:
                            marker = todo_match.group(1)
                            findings.append(
                                Finding(
                                    rule_id="L2.SLOP.BARE_TODO",
                                    layer="L2_STATIC",
                                    scope="code",
                                    severity="error",
                                    path=rel_path,
                                    line=line_no,
                                    message=f"Bare `{marker}` comment lacks a tracking ticket ID (for example `AB#1234` or `#123`).",
                                    invariant="Every deferred TODO/FIXME/HACK comment must reference a tracked ticket ID.",
                                    fix_hint=(
                                        f"Resolve the `{marker}` now or attach a ticket reference such as `{marker}(AB#7842): ...`."
                                    ),
                                )
                            )

                    workaround_match = _WORKAROUND_RE.search(raw_comment)
                    if workaround_match:
                        phrase = workaround_match.group(0)
                        findings.append(
                            Finding(
                                rule_id="L2.SLOP.WORKAROUND_COMMENT",
                                layer="L2_STATIC",
                                scope="code",
                                severity="error",
                                path=rel_path,
                                line=line_no,
                                message=f"Workaround-justification comment detected (`{phrase}`).",
                                invariant="Code must fix root causes instead of adding temporary hacks or workaround comments.",
                                fix_hint=(
                                    "Fix the underlying root cause instead of keeping a workaround.\n"
                                    "Remove the workaround comment once the real fix is implemented."
                                ),
                            )
                        )

                for start_line in _find_commented_code_blocks(
                    comments,
                    is_python=is_python,
                    allowed_lines=allowed_lines,
                ):
                    findings.append(
                        Finding(
                            rule_id="L2.SLOP.COMMENTED_CODE",
                            layer="L2_STATIC",
                            scope="code",
                            severity="error",
                            path=rel_path,
                            line=start_line,
                            message="Commented-out code block (>= 4 consecutive lines) left in source.",
                            invariant="Dead or commented-out code must be deleted; git history preserves prior versions.",
                            fix_hint=(
                                "Delete the commented-out code block.\n"
                                "Rely on git history if you ever need to recover removed logic."
                            ),
                        )
                    )

            if check_empty:
                for line_no, fn_name, reason in _find_empty_production_functions(
                    text,
                    allowed_lines=allowed_lines,
                ):
                    findings.append(
                        Finding(
                            rule_id="L2.SLOP.EMPTY_BODY",
                            layer="L2_STATIC",
                            scope="code",
                            severity="error",
                            path=rel_path,
                            line=line_no,
                            message=f"Production function `{fn_name}` has an empty {reason}.",
                            invariant="Production functions outside Protocol/ABC interfaces and tests must implement real behavior.",
                            fix_hint=(
                                f"Implement `{fn_name}` or remove the unused stub.\n"
                                "If defining an interface contract, inherit from `typing.Protocol` or `abc.ABC` / `@abstractmethod`."
                            ),
                        )
                    )

        return findings


CHECKS = (CommentsSlopCheck(),)
