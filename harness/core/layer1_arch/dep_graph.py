"""Layer 1 architectural dependency graph and import boundary checks."""

from __future__ import annotations

import ast
import fnmatch
import os
import posixpath
import re
from collections import defaultdict
from dataclasses import dataclass
from pathlib import Path
from typing import Sequence

from harness.core.schema import (
    DEFAULT_IGNORED_DIRS,
    CheckContext,
    FileScope,
    Finding,
    Layer,
    Scope,
    match_glob,
    normalize_posix_path,
)

_PY_EXTENSIONS: frozenset[str] = frozenset({".py"})
_TS_EXTENSIONS: frozenset[str] = frozenset({".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"})
_PY_REL_IMPORT_RE = re.compile(r"\bfrom\s+\.")

_TS_IMPORT_FROM_RE = re.compile(
    r"""
    (?:^|[;\n])\s*
    (?:import|export)
    (?:
        \s+type(?:\s*(?=\{|\*)|\s+(?=[A-Za-z_$]))
        |\s*(?=\{|\*)
        |\s+(?=[A-Za-z_$])
    )
    (?:
        \*(?:\s*as\s+[A-Za-z_$][\w$]*\s+|\s+)
        |\{[^}]*\}\s*
        |[A-Za-z_$][\w$]*(?:\s*,\s*(?:\{[^}]*\}\s*|\*\s*as\s+[A-Za-z_$][\w$]*\s+)|\s+)
    )
    from\s*(['"])([^'"]+)\1
    """,
    re.VERBOSE,
)
_TS_SIDE_EFFECT_IMPORT_RE = re.compile(r"""(?:^|[;\n])\s*import\s*(['"])([^'"]+)\1""")
_TS_REQUIRE_RE = re.compile(r"""\brequire\s*\(\s*(['"])([^'"]+)\1\s*\)""")
_TS_DYNAMIC_IMPORT_RE = re.compile(r"""\bimport\s*\(\s*(['"])([^'"]+)\1\s*\)""")


@dataclass(frozen=True)
class _ExtraRule:
    rule_id: str
    from_globs: tuple[str, ...]
    exclude_globs: tuple[str, ...]
    forbid_imports: tuple[str, ...]
    fix_hint: str
    invariant: str


@dataclass(frozen=True)
class _GraphSpec:
    engine: str
    root: str
    package: str | None
    modules: dict[str, frozenset[str]]
    extra_rules: tuple[_ExtraRule, ...]


@dataclass(frozen=True)
class _RawPyImport:
    level: int
    module: str | None
    names: tuple[str, ...]
    line: int


@dataclass(frozen=True)
class _ParsedImport:
    target: str
    line: int
    is_relative: bool


@dataclass(frozen=True)
class _CachedFile:
    raw_py: tuple[_RawPyImport, ...]
    ts_imports: tuple[_ParsedImport, ...]
    syn_err: SyntaxError | None
    is_python: bool


def _expand_braces(pattern: str) -> tuple[str, ...]:
    match = re.search(r"\{([^{}]+)\}", pattern)
    if match is None:
        return (pattern,)
    prefix = pattern[: match.start()]
    suffix = pattern[match.end() :]
    out: list[str] = []
    for alt in match.group(1).split(","):
        out.extend(_expand_braces(f"{prefix}{alt.strip()}{suffix}"))
    return tuple(out)


def _as_str_tuple(raw: object) -> tuple[str, ...]:
    if isinstance(raw, str):
        return _expand_braces(raw) if raw.strip() else ()
    if isinstance(raw, (list, tuple)):
        out: list[str] = []
        for item in raw:
            if isinstance(item, str) and item.strip():
                out.extend(_expand_braces(item))
        return tuple(out)
    return ()


def _normalize_engine(raw: object) -> str:
    val = str(raw or "python_ast").strip().lower()
    if val in {"ts_esm", "ts", "typescript", "js", "js_esm", "javascript"}:
        return "ts_esm"
    return "python_ast"


def _parse_extra_rules(raw_rules: object) -> tuple[_ExtraRule, ...]:
    if not isinstance(raw_rules, list):
        return ()
    parsed: list[_ExtraRule] = []
    for item in raw_rules:
        if not isinstance(item, dict):
            continue
        rule_id = str(item.get("id", "")).strip()
        if not rule_id:
            continue
        from_globs = _as_str_tuple(item.get("from_glob")) or _as_str_tuple(item.get("from_globs"))
        exclude_globs = _as_str_tuple(item.get("exclude_glob")) + _as_str_tuple(
            item.get("exclude_globs")
        )
        forbid_imports = _as_str_tuple(item.get("forbid_import")) or _as_str_tuple(
            item.get("forbid_imports")
        )
        if not from_globs or not forbid_imports:
            continue
        fix_hint = str(
            item.get("fix_hint")
            or f"Remove forbidden import matching {', '.join(forbid_imports)}."
        ).strip()
        invariant = str(
            item.get("invariant")
            or f"Files matching {', '.join(from_globs)} must not import {', '.join(forbid_imports)}."
        ).strip()
        parsed.append(
            _ExtraRule(
                rule_id=rule_id,
                from_globs=from_globs,
                exclude_globs=exclude_globs,
                forbid_imports=forbid_imports,
                fix_hint=fix_hint,
                invariant=invariant,
            )
        )
    return tuple(parsed)


def _parse_graph_specs(ctx: CheckContext) -> tuple[list[_GraphSpec], list[_ExtraRule]]:
    layer1 = ctx.config.layer1_arch
    raw_dep = layer1.get("dependency_graph")
    raw_list: list[dict[str, object]]
    if isinstance(raw_dep, dict):
        raw_list = [raw_dep]
    elif isinstance(raw_dep, list):
        raw_list = [item for item in raw_dep if isinstance(item, dict)]
    else:
        raw_list = []

    specs: list[_GraphSpec] = []
    for entry in raw_list:
        engine = _normalize_engine(entry.get("engine"))
        raw_root = str(entry.get("root", ".")).strip() or "."
        root = normalize_posix_path(raw_root) or "."
        raw_pkg = entry.get("package")
        package = str(raw_pkg).strip() if isinstance(raw_pkg, str) and raw_pkg.strip() else None

        raw_modules = entry.get("modules")
        modules: dict[str, frozenset[str]] = {}
        if isinstance(raw_modules, dict):
            for mod_name, mod_cfg in raw_modules.items():
                if not isinstance(mod_name, str) or not mod_name.strip():
                    continue
                if isinstance(mod_cfg, dict):
                    allowed = frozenset(_as_str_tuple(mod_cfg.get("allow")))
                elif isinstance(mod_cfg, (list, tuple)):
                    allowed = frozenset(_as_str_tuple(mod_cfg))
                else:
                    allowed = frozenset()
                modules[mod_name.strip()] = allowed

        specs.append(
            _GraphSpec(
                engine=engine,
                root=root,
                package=package,
                modules=modules,
                extra_rules=_parse_extra_rules(entry.get("extra_rules")),
            )
        )

    top_extra = list(_parse_extra_rules(layer1.get("extra_rules")))
    return specs, top_extra


def _glob_prefix(pattern: str) -> str:
    norm = normalize_posix_path(pattern)
    parts = norm.split("/")
    prefix_parts: list[str] = []
    for part in parts:
        if any(ch in part for ch in ("*", "?", "[")):
            break
        prefix_parts.append(part)
    return "/".join(prefix_parts)


def _rel_dir_posix(dirpath: str, root: Path) -> str:
    rel = os.path.relpath(dirpath, root)
    if rel == ".":
        return ""
    return rel.replace("\\", "/")


def _walk_files(
    ctx: CheckContext,
    include_globs: Sequence[str],
    exclude_globs: Sequence[str] = (),
    extensions: frozenset[str] | None = None,
) -> list[tuple[str, Path]]:
    if ctx.changed_only:
        paths = ctx.iter_files(include_globs=include_globs, exclude_globs=exclude_globs)
        out: list[tuple[str, Path]] = []
        for p in paths:
            if extensions is not None and p.suffix.lower() not in extensions:
                continue
            out.append((ctx.rel_path(p), p))
        return out

    prefixes = sorted({_glob_prefix(pat) for pat in include_globs})
    pruned_prefixes: list[str] = []
    for pref in prefixes:
        if "" in pruned_prefixes:
            break
        if any(pref == existing or pref.startswith(f"{existing}/") for existing in pruned_prefixes):
            continue
        pruned_prefixes.append(pref)

    seen: set[str] = set()
    results: list[tuple[str, Path]] = []

    def _maybe_add(full: Path, rel: str) -> None:
        if rel in seen:
            return
        if extensions is not None and full.suffix.lower() not in extensions:
            return
        if include_globs and not any(match_glob(rel, pat) for pat in include_globs):
            return
        if exclude_globs and any(match_glob(rel, pat) for pat in exclude_globs):
            return
        seen.add(rel)
        results.append((rel, full))

    for pref in pruned_prefixes:
        start = ctx.repo_root if not pref else ctx.repo_root / pref
        if start.is_file():
            _maybe_add(start, normalize_posix_path(start, ctx.repo_root))
            continue
        if not start.is_dir():
            continue
        for dirpath, dirnames, filenames in os.walk(start):
            dirnames[:] = sorted(d for d in dirnames if d not in DEFAULT_IGNORED_DIRS)
            rel_dir = _rel_dir_posix(dirpath, ctx.repo_root)
            base = Path(dirpath)
            for fname in sorted(filenames):
                rel = f"{rel_dir}/{fname}" if rel_dir else fname
                _maybe_add(base / fname, rel)

    results.sort(key=lambda item: item[0])
    return results


def _resolve_python_relative(
    pkg_parts: Sequence[str],
    level: int,
    module: str | None,
    names: Sequence[str],
) -> list[str]:
    up = level - 1
    if up > len(pkg_parts):
        # Escaped above the package root; cannot resolve within package.
        return []
    base = list(pkg_parts[: len(pkg_parts) - up])
    if module:
        return [".".join([*base, *module.split(".")])]
    if base:
        return [".".join([*base, name]) for name in names]
    return list(names)


def _parse_python_raw(
    source: str,
    rel_path: str,
) -> tuple[list[_RawPyImport], SyntaxError | None]:
    try:
        tree = ast.parse(source, filename=rel_path)
    except SyntaxError as exc:
        return [], exc

    raw: list[_RawPyImport] = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            raw.append(
                _RawPyImport(
                    level=0,
                    module=None,
                    names=tuple(alias.name for alias in node.names),
                    line=node.lineno,
                )
            )
        elif isinstance(node, ast.ImportFrom):
            raw.append(
                _RawPyImport(
                    level=node.level,
                    module=node.module,
                    names=tuple(alias.name for alias in node.names if alias.name != "*"),
                    line=node.lineno,
                )
            )
    return raw, None


def _resolve_raw_python_imports(
    raw_imports: Sequence[_RawPyImport],
    pkg_parts: Sequence[str],
) -> list[_ParsedImport]:
    imports: list[_ParsedImport] = []
    for item in raw_imports:
        if item.level == 0:
            if item.module is None:
                for name in item.names:
                    imports.append(_ParsedImport(target=name, line=item.line, is_relative=False))
            else:
                imports.append(_ParsedImport(target=item.module, line=item.line, is_relative=False))
                for name in item.names:
                    imports.append(
                        _ParsedImport(target=f"{item.module}.{name}", line=item.line, is_relative=False)
                    )
        else:
            for resolved in _resolve_python_relative(pkg_parts, item.level, item.module, item.names):
                imports.append(_ParsedImport(target=resolved, line=item.line, is_relative=True))
    return imports


def _extract_python_imports(
    source: str,
    rel_path: str,
    pkg_parts: Sequence[str],
) -> tuple[list[_ParsedImport], SyntaxError | None]:
    raw, syn_err = _parse_python_raw(source, rel_path)
    if syn_err is not None:
        return [], syn_err
    return _resolve_raw_python_imports(raw, pkg_parts), None


_TS_IMPORT_PRECEDER_RE = re.compile(r"(?:\bfrom|\bimport|\brequire\s*\(|\bimport\s*\()\s*$")
_TS_REGEX_PRECEDER_CHARS: frozenset[str] = frozenset("([{,;:=!?&|^~+-*%<>/" )
_TS_REGEX_PRECEDER_WORDS: frozenset[str] = frozenset(
    {
        "return",
        "throw",
        "case",
        "default",
        "delete",
        "void",
        "typeof",
        "in",
        "instanceof",
        "new",
        "else",
        "do",
        "yield",
        "await",
        "export",
        "of",
    }
)


def _scan_ts_string(source: str, start: int, quote: str) -> int:
    """Return index immediately after string/template literal starting at `start`."""
    n = len(source)
    i = start + 1
    single_line = quote in ("'", '"')
    while i < n:
        ch = source[i]
        if ch == "\\":
            i += 2
            continue
        if single_line and ch == "\n":
            # Single/double-quoted JS strings cannot span unescaped newlines.
            return i
        if ch == quote:
            return i + 1
        i += 1
    return n


def _scan_ts_regex(source: str, start: int) -> int | None:
    """Return index after regex literal starting at `start`, or None if unclosed on line."""
    n = len(source)
    i = start + 1
    in_class = False
    while i < n:
        ch = source[i]
        if ch == "\\":
            if i + 1 < n and source[i + 1] == "\n":
                return None
            i += 2
            continue
        if ch == "\n":
            return None
        if ch == "[":
            in_class = True
        elif ch == "]" and in_class:
            in_class = False
        elif ch == "/" and not in_class:
            i += 1
            while i < n and source[i].isalpha():
                i += 1
            return i
        i += 1
    return None


def _strip_ts_comments(source: str) -> str:
    """Strip TS/JS comments, regex literals, and non-import strings while keeping line numbers."""
    n = len(source)
    out: list[str] = []
    i = 0
    last_sig_char = ""
    last_two = ""
    last_word = ""
    in_word = False

    while i < n:
        ch = source[i]
        if ch == "/":
            nxt = source[i + 1] if i + 1 < n else ""
            if nxt == "/":
                end = source.find("\n", i + 2)
                i = n if end == -1 else end
                in_word = False
                continue
            if nxt == "*":
                end = source.find("*/", i + 2)
                if end == -1:
                    out.append("\n" * source[i:].count("\n"))
                    break
                block = source[i : end + 2]
                nl_count = block.count("\n")
                out.append("\n" * nl_count if nl_count else " ")
                i = end + 2
                in_word = False
                continue
            is_regex_pos = (
                last_sig_char == ""
                or (last_sig_char in _TS_REGEX_PRECEDER_CHARS and last_two not in ("++", "--"))
                or last_word in _TS_REGEX_PRECEDER_WORDS
            )
            if is_regex_pos:
                regex_end = _scan_ts_regex(source, i)
                if regex_end is not None:
                    out.append(" ")
                    i = regex_end
                    last_two = ")"
                    last_sig_char = ")"
                    last_word = ""
                    in_word = False
                    continue

        if ch in ("'", '"', "`"):
            end = _scan_ts_string(source, i, ch)
            literal = source[i:end]
            tail = "".join(out[-32:])[-32:]
            if _TS_IMPORT_PRECEDER_RE.search(tail):
                out.append(literal)
            else:
                nl_count = literal.count("\n")
                out.append("\n" * nl_count if nl_count else " ")
            i = end
            last_two = ")"
            last_sig_char = ")"
            last_word = ""
            in_word = False
            continue

        out.append(ch)
        if ch.isspace():
            in_word = False
        else:
            last_two = (last_sig_char + ch)[-2:]
            last_sig_char = ch
            if ch.isalnum() or ch in ("_", "$"):
                last_word = f"{last_word}{ch}" if in_word else ch
                in_word = True
            else:
                last_word = ""
                in_word = False
        i += 1

    return "".join(out)


def _extract_ts_imports(source: str) -> list[_ParsedImport]:
    cleaned = _strip_ts_comments(source)
    raw_matches: list[tuple[int, str]] = []

    for pattern, group_idx in (
        (_TS_IMPORT_FROM_RE, 2),
        (_TS_SIDE_EFFECT_IMPORT_RE, 2),
        (_TS_REQUIRE_RE, 2),
        (_TS_DYNAMIC_IMPORT_RE, 2),
    ):
        for match in pattern.finditer(cleaned):
            spec = match.group(group_idx).strip()
            if spec:
                raw_chunk = match.group(0)
                lead = len(raw_chunk) - len(raw_chunk.lstrip(";\r\n \t"))
                line = cleaned[: match.start() + lead].count("\n") + 1
                raw_matches.append((line, spec))

    raw_matches.sort(key=lambda item: (item[0], item[1]))
    seen: set[tuple[int, str]] = set()
    imports: list[_ParsedImport] = []
    for line, spec in raw_matches:
        key = (line, spec)
        if key in seen:
            continue
        seen.add(key)
        imports.append(
            _ParsedImport(
                target=spec,
                line=line,
                is_relative=spec.startswith("."),
            )
        )
    return imports


def _python_pkg_parts(rel_under_base: str) -> list[str]:
    parts = [p for p in rel_under_base.split("/") if p]
    if not parts:
        return []
    return parts[:-1]


def _source_module_name(rel_under_base: str, modules: dict[str, frozenset[str]]) -> str | None:
    parts = [p for p in rel_under_base.split("/") if p]
    if not parts:
        return None
    top = parts[0]
    if len(parts) == 1:
        stem, _ = posixpath.splitext(top)
        top = stem
    return top if top in modules else None


def _resolve_python_target_module(
    imp: _ParsedImport,
    spec: _GraphSpec,
) -> str | None:
    target = imp.target
    if not target:
        return None

    if imp.is_relative:
        head = target.split(".", 1)[0]
        return head if head in spec.modules else None

    prefixes: list[str] = []
    if spec.package:
        prefixes.append(spec.package)
        if spec.root != ".":
            root_dotted = spec.root.replace("/", ".")
            prefixes.append(f"{root_dotted}.{spec.package}")
            root_tail = spec.root.rsplit("/", 1)[-1]
            tail_pkg = f"{root_tail}.{spec.package}"
            if tail_pkg not in prefixes:
                prefixes.append(tail_pkg)
    elif spec.root != ".":
        root_dotted = spec.root.replace("/", ".")
        prefixes.append(root_dotted)
        root_tail = spec.root.rsplit("/", 1)[-1]
        if root_tail not in prefixes:
            prefixes.append(root_tail)

    for prefix in prefixes:
        if target == prefix:
            return None
        if target.startswith(f"{prefix}."):
            rest = target[len(prefix) + 1 :]
            head = rest.split(".", 1)[0]
            return head if head in spec.modules else None

    if spec.package:
        return None

    head = target.split(".", 1)[0]
    return head if head in spec.modules else None


def _strip_ts_ext(segment: str) -> str:
    stem, ext = posixpath.splitext(segment)
    return stem if ext.lower() in _TS_EXTENSIONS else segment


def _resolve_ts_target_module(
    imp: _ParsedImport,
    file_rel_under_base: str,
    spec: _GraphSpec,
) -> str | None:
    target = imp.target
    if imp.is_relative:
        file_dir = posixpath.dirname(file_rel_under_base)
        joined = posixpath.normpath(posixpath.join(file_dir, target))
        if joined == ".." or joined.startswith("../"):
            return None
        head = _strip_ts_ext(joined) if "/" not in joined else joined.split("/", 1)[0]
        return head if head in spec.modules else None

    cleaned = target
    for alias in ("@/", "~/"):
        if cleaned.startswith(alias):
            cleaned = cleaned[len(alias) :]
            break
    if spec.root != "." and cleaned.startswith(f"{spec.root}/"):
        cleaned = cleaned[len(spec.root) + 1 :]
    cleaned = cleaned.rstrip("/")
    head = _strip_ts_ext(cleaned) if "/" not in cleaned else cleaned.split("/", 1)[0]
    return head if head in spec.modules else None


def _find_module_cycles(edges: dict[str, set[str]]) -> list[tuple[str, ...]]:
    """Return canonical deduplicated simple cycles in directed module graph."""
    nodes = sorted(edges)
    cycles_set: set[tuple[str, ...]] = set()

    def _dfs(start: str, current: str, path: list[str], on_path: set[str]) -> None:
        for nxt in sorted(edges.get(current, ())):
            if nxt == start:
                cycle = (*path, start)
                cycles_set.add(cycle)
            elif nxt > start and nxt not in on_path:
                on_path.add(nxt)
                path.append(nxt)
                _dfs(start, nxt, path, on_path)
                path.pop()
                on_path.remove(nxt)

    for start in nodes:
        _dfs(start, start, [start], {start})

    return sorted(cycles_set)


def _match_import_pattern(imported: str, pattern: str) -> bool:
    if any(ch in pattern for ch in ("*", "?", "[")):
        return fnmatch.fnmatchcase(imported, pattern)
    return imported == pattern


def _get_cached_imports(
    rel: str,
    full: Path,
    pkg_parts: Sequence[str],
    cache: dict[str, _CachedFile],
    source_cache: dict[str, str],
    *,
    filter_tokens: tuple[str, ...] | None = None,
) -> tuple[list[_ParsedImport], SyntaxError | None]:
    cached = cache.get(rel)
    if cached is None:
        source = source_cache.get(rel)
        if source is None:
            try:
                source = full.read_text(encoding="utf-8", errors="replace")
            except OSError:
                return [], None
            source_cache[rel] = source
        suffix = full.suffix.lower()
        if suffix in _PY_EXTENSIONS:
            if (
                filter_tokens
                and source.isascii()
                and not any(tok in source for tok in filter_tokens)
                and not _PY_REL_IMPORT_RE.search(source)
            ):
                return [], None
            raw_py, syn_err = _parse_python_raw(source, rel)
            cached = _CachedFile(
                raw_py=tuple(raw_py),
                ts_imports=(),
                syn_err=syn_err,
                is_python=True,
            )
            cache[rel] = cached
        elif suffix in _TS_EXTENSIONS:
            if filter_tokens and not any(tok in source for tok in filter_tokens):
                return [], None
            cached = _CachedFile(
                raw_py=(),
                ts_imports=tuple(_extract_ts_imports(source)),
                syn_err=None,
                is_python=False,
            )
            cache[rel] = cached
        else:
            return [], None

    if cached.syn_err is not None:
        return [], cached.syn_err
    if cached.is_python:
        return _resolve_raw_python_imports(cached.raw_py, pkg_parts), None
    return list(cached.ts_imports), None


def _rule_filter_tokens(rule: _ExtraRule) -> tuple[str, ...]:
    tokens: list[str] = []
    for pat in rule.forbid_imports:
        lit = re.split(r"[*?\[\]./]", pat, maxsplit=1)[0]
        if not lit:
            return ()
        tokens.append(lit)
    return tuple(dict.fromkeys(tokens))


def _extra_rule_pkg_parts(rel: str, python_roots: Sequence[str]) -> list[str]:
    for root in python_roots:
        if root != "." and rel.startswith(f"{root}/"):
            return _python_pkg_parts(rel[len(root) + 1 :])
    return _python_pkg_parts(rel)


def _check_extra_rule(
    ctx: CheckContext,
    rule: _ExtraRule,
    import_cache: dict[str, _CachedFile],
    source_cache: dict[str, str],
    python_roots: Sequence[str],
    reported_syntax_errors: set[str],
) -> list[Finding]:
    findings: list[Finding] = []
    files = _walk_files(
        ctx,
        rule.from_globs,
        rule.exclude_globs,
        extensions=_PY_EXTENSIONS | _TS_EXTENSIONS,
    )
    tokens = _rule_filter_tokens(rule)
    for rel, full in files:
        suffix = full.suffix.lower()
        pkg_parts = _extra_rule_pkg_parts(rel, python_roots) if suffix in _PY_EXTENSIONS else []
        imports, syn_err = _get_cached_imports(
            rel,
            full,
            pkg_parts,
            import_cache,
            source_cache,
            filter_tokens=tokens or None,
        )
        if syn_err is not None:
            if rel not in reported_syntax_errors:
                reported_syntax_errors.add(rel)
                findings.append(
                    Finding(
                        rule_id="L1.DEP.SYNTAX_ERROR",
                        layer="L1_ARCH",
                        scope="code",
                        severity="error",
                        path=rel,
                        line=syn_err.lineno or 1,
                        message=f"Python syntax error prevents import inspection: {syn_err.msg}",
                        invariant="All Python modules must parse cleanly for Layer 1 AST checks.",
                        fix_hint="Fix the Python syntax error so AST dependency checks can verify imports.",
                    )
                )
            continue

        reported_lines: set[int] = set()
        for imp in imports:
            if imp.line in reported_lines:
                continue
            for pat in rule.forbid_imports:
                if _match_import_pattern(imp.target, pat):
                    reported_lines.add(imp.line)
                    findings.append(
                        Finding(
                            rule_id=rule.rule_id,
                            layer="L1_ARCH",
                            scope="code",
                            severity="error",
                            path=rel,
                            line=imp.line,
                            message=f"Forbidden import '{imp.target}' violates rule {rule.rule_id}.",
                            invariant=rule.invariant,
                            fix_hint=rule.fix_hint,
                        )
                    )
                    break
    return findings


def _base_rel_path(spec: _GraphSpec) -> str:
    base = "" if spec.root == "." else spec.root
    if spec.package:
        pkg_rel = spec.package.replace(".", "/")
        base = f"{base}/{pkg_rel}" if base else pkg_rel
    return base


def _check_graph_spec(
    ctx: CheckContext,
    spec: _GraphSpec,
    import_cache: dict[str, _CachedFile],
    source_cache: dict[str, str],
    reported_syntax_errors: set[str],
) -> list[Finding]:
    findings: list[Finding] = []
    if not spec.modules:
        return findings

    base_rel = _base_rel_path(spec)
    exts = _PY_EXTENSIONS if spec.engine == "python_ast" else _TS_EXTENSIONS
    globs = tuple(f"{base_rel}/**/*{ext}" if base_rel else f"**/*{ext}" for ext in sorted(exts))
    files = _walk_files(ctx, globs, extensions=exts)

    observed_edges: dict[str, set[str]] = defaultdict(set)
    edge_witness: dict[tuple[str, str], tuple[str, int, str]] = {}

    for rel, full in files:
        if base_rel:
            if not rel.startswith(f"{base_rel}/"):
                continue
            rel_under_base = rel[len(base_rel) + 1 :]
        else:
            rel_under_base = rel

        src_mod = _source_module_name(rel_under_base, spec.modules)
        if src_mod is None:
            continue

        if spec.engine == "python_ast":
            pkg_parts = _python_pkg_parts(rel_under_base)
            imports, syn_err = _get_cached_imports(rel, full, pkg_parts, import_cache, source_cache)
            if syn_err is not None:
                if rel not in reported_syntax_errors:
                    reported_syntax_errors.add(rel)
                    findings.append(
                        Finding(
                            rule_id="L1.DEP.SYNTAX_ERROR",
                            layer="L1_ARCH",
                            scope="code",
                            severity="error",
                            path=rel,
                            line=syn_err.lineno or 1,
                            message=f"Python syntax error prevents import inspection: {syn_err.msg}",
                            invariant="All Python modules must parse cleanly for Layer 1 AST checks.",
                            fix_hint="Fix the Python syntax error so AST dependency checks can verify imports.",
                        )
                    )
                continue
        else:
            imports, _ = _get_cached_imports(rel, full, (), import_cache, source_cache)

        allowed_targets = spec.modules[src_mod]
        reported_edges_in_file: set[tuple[int, str]] = set()
        for imp in imports:
            dst_mod = (
                _resolve_python_target_module(imp, spec)
                if spec.engine == "python_ast"
                else _resolve_ts_target_module(imp, rel_under_base, spec)
            )
            if dst_mod is None or dst_mod == src_mod:
                continue

            observed_edges[src_mod].add(dst_mod)
            edge_witness.setdefault((src_mod, dst_mod), (rel, imp.line, imp.target))

            if dst_mod not in allowed_targets:
                key = (imp.line, dst_mod)
                if key in reported_edges_in_file:
                    continue
                reported_edges_in_file.add(key)
                allowed_list = ", ".join(sorted(allowed_targets)) if allowed_targets else "(none)"
                findings.append(
                    Finding(
                        rule_id="L1.DEP.FORBIDDEN_IMPORT",
                        layer="L1_ARCH",
                        scope="code",
                        severity="error",
                        path=rel,
                        line=imp.line,
                        message=(
                            f"Module '{src_mod}' imported '{dst_mod}' via '{imp.target}', "
                            f"which is not in allowed dependencies [{allowed_list}]."
                        ),
                        invariant=(
                            f"Module '{src_mod}' under '{base_rel or '.'}' may only depend on "
                            f"[{allowed_list}]."
                        ),
                        fix_hint=(
                            f"Move shared types/helpers needed by '{src_mod}' into an allowed lower "
                            f"module ([{allowed_list}]) or invert the dependency through an interface."
                        ),
                    )
                )

    for cycle in _find_module_cycles(observed_edges):
        if len(cycle) < 2:
            continue
        witness = edge_witness.get((cycle[-2], cycle[-1])) or edge_witness.get((cycle[0], cycle[1]))
        if witness is None:
            continue
        w_path, w_line, _ = witness
        cycle_text = " -> ".join(cycle)
        findings.append(
            Finding(
                rule_id="L1.DEP.CIRCULAR_DEPENDENCY",
                layer="L1_ARCH",
                scope="code",
                severity="error",
                path=w_path,
                line=w_line,
                message=f"Circular module dependency detected: {cycle_text}.",
                invariant=f"Configured modules under '{base_rel or '.'}' must form an acyclic graph.",
                fix_hint=(
                    f"Break the cycle ({cycle_text}) by extracting shared interfaces into a lower "
                    "module allowed by both participants."
                ),
            )
        )

    return findings


class DependencyGraphCheck:
    """Layer 1 check enforcing unidirectional module boundaries, extra rules, and acyclic deps."""

    id: str = "L1.DEP.GRAPH"
    layer: Layer = "L1_ARCH"
    scope: Scope = "code"
    fast: bool = True
    file_scope: FileScope = "repo_wide"

    def run(self, ctx: CheckContext) -> list[Finding]:
        specs, top_extra = _parse_graph_specs(ctx)
        findings: list[Finding] = []
        seen_rules: set[str] = set()
        import_cache: dict[str, _CachedFile] = {}
        source_cache: dict[str, str] = {}
        reported_syntax_errors: set[str] = set()

        all_py_roots = tuple(
            sorted(
                {s.root for s in specs if s.engine == "python_ast" and s.root != "."},
                key=lambda r: (-len(r), r),
            )
        )

        for spec in specs:
            findings.extend(
                _check_graph_spec(ctx, spec, import_cache, source_cache, reported_syntax_errors)
            )
            spec_roots = (
                (spec.root, *(r for r in all_py_roots if r != spec.root))
                if spec.engine == "python_ast" and spec.root != "."
                else all_py_roots
            )
            for rule in spec.extra_rules:
                if rule.rule_id not in seen_rules:
                    seen_rules.add(rule.rule_id)
                    findings.extend(
                        _check_extra_rule(
                            ctx,
                            rule,
                            import_cache,
                            source_cache,
                            spec_roots,
                            reported_syntax_errors,
                        )
                    )

        for rule in top_extra:
            if rule.rule_id not in seen_rules:
                seen_rules.add(rule.rule_id)
                findings.extend(
                    _check_extra_rule(
                        ctx,
                        rule,
                        import_cache,
                        source_cache,
                        all_py_roots,
                        reported_syntax_errors,
                    )
                )

        return findings


CHECKS: tuple[DependencyGraphCheck, ...] = (DependencyGraphCheck(),)
