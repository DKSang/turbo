"""Repository stack auto-detector and idempotent harness scaffolder (`harness init`)."""

from __future__ import annotations

import argparse
from dataclasses import dataclass
import json
import math
import os
from pathlib import Path
import re
import tempfile
from typing import Any, Mapping, Sequence

from harness.core.config import ConfigError, load_config
from harness.core.layer1_arch.ssot_render import DEFAULT_MARKDOWN_TEMPLATE, render_markdown_table
from harness.core.layer4_prose.agents_gen import write_agents_md
from harness.core.schema import DEFAULT_IGNORED_DIRS, normalize_posix_path
from harness.core.sync.shimmer import SUPPORTED_TARGETS, sync_hooks

_SCAN_IGNORED_DIRS: frozenset[str] = DEFAULT_IGNORED_DIRS | {
    "harness",
    ".agents",
    ".claude",
    ".cursor",
    ".codex",
    "dist",
    "build",
    ".next",
}

_PY_CANDIDATE_ROOTS: tuple[str, ...] = ("backend/app", "src", "app", "backend")
_PY_TEST_ROOTS: tuple[str, ...] = ("tests/unit", "tests", "backend/tests")
_TS_CANDIDATE_ROOTS: tuple[str, ...] = ("web/src", "frontend/src", "client/src", "src", "app/src")

_PY_TIER0 = frozenset({"models", "domain", "core", "shared", "types", "utils", "common", "env"})
_PY_TIER1 = frozenset({"schemas", "dto", "contracts"})
_PY_TIER2 = frozenset({"services", "usecases", "repositories", "adapters", "infra", "store"})
_PY_TIER3 = frozenset({"api", "routes", "routers", "handlers", "cli", "app", "views"})

_TS_TIER0 = frozenset({"shared", "types", "utils", "lib", "constants", "config"})
_TS_TIER1 = frozenset({"api", "services", "client", "hooks"})
_TS_TIER2 = frozenset({"features", "components", "modules", "widgets"})
_TS_TIER3 = frozenset({"app", "pages", "routes", "views"})


@dataclass(frozen=True)
class DetectedStack:
    """Auto-detected languages, frameworks, and source roots for a repository."""

    profiles: tuple[str, ...]
    python_roots: tuple[str, ...]
    python_test_roots: tuple[str, ...]
    ts_roots: tuple[str, ...]
    ts_project_roots: tuple[str, ...]
    sql_files: tuple[str, ...]
    fabric_roots: tuple[str, ...]
    has_docs: bool

    def to_dict(self) -> dict[str, Any]:
        return {
            "profiles": list(self.profiles),
            "python_roots": list(self.python_roots),
            "python_test_roots": list(self.python_test_roots),
            "ts_roots": list(self.ts_roots),
            "ts_project_roots": list(self.ts_project_roots),
            "sql_files_count": len(self.sql_files),
            "fabric_roots": list(self.fabric_roots),
            "has_docs": self.has_docs,
        }


@dataclass(frozen=True)
class ScaffoldFileStatus:
    """Outcome for a single scaffolded file."""

    path: str
    status: str

    def to_dict(self) -> dict[str, str]:
        return {"path": self.path, "status": self.status}


@dataclass(frozen=True)
class InitReport:
    """Aggregated outcome of `harness init`."""

    project_name: str
    detected: DetectedStack
    profiles_used: tuple[str, ...]
    ci_provider: str
    dry_run: bool
    files: tuple[ScaffoldFileStatus, ...]
    hooks_synced: tuple[str, ...]

    def to_dict(self) -> dict[str, Any]:
        return {
            "command": "init",
            "project_name": self.project_name,
            "detected": self.detected.to_dict(),
            "profiles_used": list(self.profiles_used),
            "ci_provider": self.ci_provider,
            "dry_run": self.dry_run,
            "files": [f.to_dict() for f in self.files],
            "hooks_synced": list(self.hooks_synced),
        }


def _is_under_excluded_path(rel_path: str) -> bool:
    norm = normalize_posix_path(rel_path)
    if norm == "harness" or norm.startswith("harness/"):
        return True
    if norm == "tests/unit/harness" or norm.startswith("tests/unit/harness/"):
        return True
    return False


def _has_files_matching(base: Path, suffixes: tuple[str, ...]) -> bool:
    if not base.is_dir():
        return False
    for dirpath, dirnames, filenames in os.walk(base):
        dirnames[:] = sorted(d for d in dirnames if d not in _SCAN_IGNORED_DIRS)
        for fname in filenames:
            if fname.lower().endswith(suffixes):
                return True
    return False


def _has_python_tests(base: Path) -> bool:
    if not base.is_dir():
        return False
    for dirpath, dirnames, filenames in os.walk(base):
        dirnames[:] = sorted(d for d in dirnames if d not in _SCAN_IGNORED_DIRS)
        rel_parts = Path(dirpath).parts
        if "harness" in rel_parts and "unit" in rel_parts:
            continue
        for fname in filenames:
            if fname.endswith(".py") and (fname.startswith("test_") or fname.endswith("_test.py")):
                return True
    return False


def detect_repo_stack(repo_root: Path) -> DetectedStack:
    """Inspect repo_root to detect active tech stacks and candidate directories."""
    root = Path(repo_root).resolve()

    has_py_marker = any(
        (root / marker).is_file()
        for marker in ("pyproject.toml", "requirements.txt", "setup.py", "setup.cfg")
    )
    py_scan_roots: list[str] = []
    for cand in ("src", "backend/app", "backend", "app", "scripts"):
        cand_dir = root / cand
        if cand_dir.is_dir() and _has_files_matching(cand_dir, (".py",)):
            if not any(cand == existing or cand.startswith(f"{existing}/") for existing in py_scan_roots):
                py_scan_roots.append(cand)
            has_py_marker = True

    py_code_roots: list[str] = []
    for cand in _PY_CANDIDATE_ROOTS:
        cand_dir = root / cand
        if cand_dir.is_dir() and _has_files_matching(cand_dir, (".py",)):
            if any(
                existing == cand or existing.startswith(f"{cand}/") or cand.startswith(f"{existing}/")
                for existing in py_code_roots
            ):
                continue
            py_code_roots.append(cand)

    py_test_roots: list[str] = []
    for cand in _PY_TEST_ROOTS:
        cand_dir = root / cand
        if cand_dir.is_dir() and _has_python_tests(cand_dir):
            if not any(cand.startswith(f"{existing}/") for existing in py_test_roots):
                py_test_roots.append(cand)

    has_ts_marker = any((root / m).is_file() for m in ("package.json", "tsconfig.json"))
    ts_project_roots: list[str] = []
    if (root / "tsconfig.json").is_file():
        ts_project_roots.append(".")
    for sub in ("web", "frontend", "client", "app"):
        if (root / sub / "tsconfig.json").is_file() or (root / sub / "package.json").is_file():
            has_ts_marker = True
            if (root / sub / "tsconfig.json").is_file():
                ts_project_roots.append(sub)

    ts_roots: list[str] = []
    for cand in _TS_CANDIDATE_ROOTS:
        cand_dir = root / cand
        if cand_dir.is_dir() and _has_files_matching(cand_dir, (".ts", ".tsx", ".js", ".jsx")):
            if cand == "src" and "web/src" in ts_roots:
                continue
            ts_roots.append(cand)

    sql_files: list[str] = []
    has_sql_marker = (root / "dbt_project.yml").is_file()
    fabric_roots_set: set[str] = set()

    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in _SCAN_IGNORED_DIRS)
        cur = Path(dirpath)
        rel_dir = normalize_posix_path(cur, root)
        if _is_under_excluded_path(rel_dir):
            dirnames[:] = []
            continue

        kept_dirs: list[str] = []
        for dname in dirnames:
            d_rel = normalize_posix_path(cur / dname, root)
            if _is_under_excluded_path(d_rel):
                continue
            if dname.endswith((".SemanticModel", ".Report")):
                parent_rel = normalize_posix_path(cur, root)
                if parent_rel and parent_rel != ".":
                    fabric_roots_set.add(parent_rel)
                else:
                    fabric_roots_set.add(d_rel)
            kept_dirs.append(dname)
        dirnames[:] = kept_dirs

        for fname in sorted(filenames):
            low = fname.lower()
            full = cur / fname
            rel = normalize_posix_path(full, root)
            if _is_under_excluded_path(rel):
                continue
            if low.endswith((".ts", ".tsx")) and not low.endswith(".d.ts"):
                has_ts_marker = True
            elif low.endswith(".sql"):
                has_sql_marker = True
                sql_files.append(rel)
            elif low.endswith(".tmdl") or low == "definition.pbir":
                parent_rel = normalize_posix_path(cur.parent if low == "definition.pbir" else cur, root)
                top_seg = rel.split("/", 1)[0]
                if top_seg and top_seg != rel:
                    fabric_roots_set.add(top_seg)
                elif parent_rel:
                    fabric_roots_set.add(parent_rel)

    has_docs = (root / "docs").is_dir()

    detected_profiles: list[str] = []
    if has_py_marker:
        detected_profiles.append("python")
    if has_ts_marker:
        detected_profiles.append("typescript")
    if has_sql_marker:
        detected_profiles.append("sql")
    if fabric_roots_set:
        detected_profiles.append("data-fabric-bi")
    if has_docs:
        detected_profiles.append("docs-reports")

    return DetectedStack(
        profiles=tuple(detected_profiles),
        python_roots=tuple(py_code_roots or py_scan_roots),
        python_test_roots=tuple(py_test_roots),
        ts_roots=tuple(ts_roots),
        ts_project_roots=tuple(ts_project_roots),
        sql_files=tuple(sql_files),
        fabric_roots=tuple(sorted(fabric_roots_set)),
        has_docs=has_docs,
    )


def _discover_python_modules(repo_root: Path, root_rel: str) -> tuple[str, str | None, dict[str, list[str]]]:
    base = repo_root / root_rel
    if not base.is_dir():
        return root_rel, None, {}

    effective_root = root_rel
    effective_pkg: str | None = None
    scan_dir = base

    if root_rel == "src":
        sub_dirs = [
            d for d in sorted(base.iterdir(), key=lambda p: p.name)
            if d.is_dir() and not d.name.startswith(("_", ".")) and d.name not in _SCAN_IGNORED_DIRS
        ]
        if len(sub_dirs) == 1 and (sub_dirs[0] / "__init__.py").is_file():
            effective_pkg = sub_dirs[0].name
            scan_dir = sub_dirs[0]

    sub_names = [
        d.name for d in sorted(scan_dir.iterdir(), key=lambda p: p.name)
        if d.is_dir() and not d.name.startswith(("_", ".")) and d.name not in _SCAN_IGNORED_DIRS
    ]
    if len(sub_names) < 2:
        return effective_root, effective_pkg, {}

    t0 = [n for n in sub_names if n in _PY_TIER0]
    t1 = [n for n in sub_names if n in _PY_TIER1]
    t2 = [n for n in sub_names if n in _PY_TIER2]

    modules: dict[str, list[str]] = {}
    for name in sub_names:
        if name in _PY_TIER0:
            modules[name] = []
        elif name in _PY_TIER1:
            modules[name] = list(t0)
        elif name in _PY_TIER2:
            modules[name] = [*t0, *t1]
        elif name in _PY_TIER3:
            if t1 or t2:
                modules[name] = [*t1, *t2] if t1 and t2 else [*t0, *t1, *t2]
            else:
                modules[name] = list(t0)
        else:
            modules[name] = list(t0)

    return effective_root, effective_pkg, modules


def _discover_ts_modules(repo_root: Path, root_rel: str) -> dict[str, list[str]]:
    base = repo_root / root_rel
    if not base.is_dir():
        return {}
    sub_names = [
        d.name for d in sorted(base.iterdir(), key=lambda p: p.name)
        if d.is_dir() and not d.name.startswith(("_", ".")) and d.name not in _SCAN_IGNORED_DIRS
    ]
    if len(sub_names) < 2:
        return {}

    t0 = [n for n in sub_names if n in _TS_TIER0]
    t1 = [n for n in sub_names if n in _TS_TIER1]
    t2 = [n for n in sub_names if n in _TS_TIER2]

    modules: dict[str, list[str]] = {}
    for name in sub_names:
        if name in _TS_TIER0:
            modules[name] = []
        elif name in _TS_TIER1:
            modules[name] = list(t0)
        elif name in _TS_TIER2:
            modules[name] = [*t0, *t1]
        elif name in _TS_TIER3:
            modules[name] = [*t0, *t1, *t2]
        else:
            modules[name] = list(t0)
    return modules


_YAML_RESERVED_LITERALS: frozenset[str] = frozenset(
    {
        "true",
        "false",
        "null",
        "yes",
        "no",
        "on",
        "off",
        "y",
        "n",
        "~",
        ".inf",
        "+.inf",
        "-.inf",
        ".nan",
        "inf",
        "+inf",
        "-inf",
        "nan",
    }
)
_YAML_PUNCTUATION: frozenset[str] = frozenset(
    {":", "#", "{", "}", "[", "]", ",", "&", "*", "!", "|", ">", "'", '"', "%", "@", "`", "\\"}
)
_YAML_ESCAPE_MAP: dict[str, str] = {
    "\\": "\\\\",
    '"': '\\"',
    "\n": "\\n",
    "\r": "\\r",
    "\t": "\\t",
    "\b": "\\b",
    "\f": "\\f",
    "\0": "\\0",
}


def _escape_yaml_double_quoted(text: str) -> str:
    out: list[str] = []
    for ch in text:
        if ch in _YAML_ESCAPE_MAP:
            out.append(_YAML_ESCAPE_MAP[ch])
        elif ord(ch) < 0x20 or ord(ch) == 0x7F:
            out.append(f"\\u{ord(ch):04x}")
        else:
            out.append(ch)
    return "".join(out)


def _yaml_scalar(value: Any) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        if math.isfinite(value):
            return str(value)
        return f'"{value}"'
    text = str(value)
    needs_quote = (
        text == ""
        or text.lower() in _YAML_RESERVED_LITERALS
        or text[0].isspace()
        or text[-1].isspace()
        or text[0] in ("-", "?")
        or any(ord(ch) < 0x20 or ord(ch) == 0x7F or ch in _YAML_PUNCTUATION for ch in text)
        or re.fullmatch(r"[+-]?(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d+)?", text) is not None
        or re.fullmatch(r"[+-]?0[xXoObB][0-9a-fA-F_]+", text) is not None
        or re.fullmatch(r"[+-]?\d[\d_]*(?::[0-5]?\d)+(?:\.[\d_]*)?", text) is not None
        or re.fullmatch(r"\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:.*)?", text) is not None
    )
    if not needs_quote:
        return text
    return f'"{_escape_yaml_double_quoted(text)}"'


def _dump_yaml_lines(obj: Any, indent: int = 0) -> list[str]:
    prefix = " " * indent
    if isinstance(obj, Mapping):
        if not obj:
            return [f"{prefix}{{}}"]
        lines: list[str] = []
        for key, val in obj.items():
            key_s = _yaml_scalar(str(key))
            if isinstance(val, Mapping):
                if not val:
                    lines.append(f"{prefix}{key_s}: {{}}")
                else:
                    lines.append(f"{prefix}{key_s}:")
                    lines.extend(_dump_yaml_lines(val, indent + 2))
            elif isinstance(val, list):
                if not val:
                    lines.append(f"{prefix}{key_s}: []")
                elif all(not isinstance(item, (Mapping, list)) for item in val) and len(val) <= 6 and sum(len(str(x)) for x in val) <= 64:
                    inline = ", ".join(_yaml_scalar(item) for item in val)
                    lines.append(f"{prefix}{key_s}: [{inline}]")
                else:
                    lines.append(f"{prefix}{key_s}:")
                    lines.extend(_dump_yaml_lines(val, indent + 2))
            else:
                lines.append(f"{prefix}{key_s}: {_yaml_scalar(val)}")
        return lines
    if isinstance(obj, list):
        if not obj:
            return [f"{prefix}[]"]
        lines = []
        for item in obj:
            if isinstance(item, Mapping):
                if not item:
                    lines.append(f"{prefix}- {{}}")
                else:
                    sub_lines = _dump_yaml_lines(item, indent + 2)
                    first = sub_lines[0].lstrip(" ")
                    lines.append(f"{prefix}- {first}")
                    lines.extend(sub_lines[1:])
            elif isinstance(item, list):
                lines.append(f"{prefix}-")
                lines.extend(_dump_yaml_lines(item, indent + 2))
            else:
                lines.append(f"{prefix}- {_yaml_scalar(item)}")
        return lines
    return [f"{prefix}{_yaml_scalar(obj)}"]


def dump_yaml_stdlib(data: Mapping[str, Any]) -> str:
    """Serialize a mapping into clean deterministic YAML compatible with parse_yaml_stdlib."""
    return "\n".join(_dump_yaml_lines(data)) + "\n"


def _build_harness_config_dict(
    repo_root: Path,
    *,
    project_name: str,
    description: str,
    profiles: Sequence[str],
    ci_provider: str,
    detected: DetectedStack,
    immutable_extra_paths: Sequence[str] = (),
    enable_ssot_ledger: bool = False,
) -> dict[str, Any]:
    extends: list[str] = ["harness/profiles/base.yaml"]
    for prof in profiles:
        rel_prof = f"harness/profiles/{prof}.yaml"
        if (repo_root / rel_prof).is_file() and rel_prof not in extends:
            extends.append(rel_prof)

    dep_graphs: list[dict[str, Any]] = []
    if "python" in profiles:
        for py_root in detected.python_roots:
            eff_root, eff_pkg, mods = _discover_python_modules(repo_root, py_root)
            if mods:
                spec: dict[str, Any] = {
                    "engine": "python_ast",
                    "root": eff_root,
                }
                if eff_pkg:
                    spec["package"] = eff_pkg
                spec["modules"] = {k: {"allow": v} for k, v in mods.items()}
                dep_graphs.append(spec)

    if "typescript" in profiles:
        for ts_root in detected.ts_roots:
            mods = _discover_ts_modules(repo_root, ts_root)
            if mods:
                dep_graphs.append(
                    {
                        "engine": "ts_esm",
                        "root": ts_root,
                        "modules": {k: {"allow": v} for k, v in mods.items()},
                    }
                )

    ssot_renders: list[dict[str, Any]] = [
        {
            "id": "L1.SSOT.AGENTS_MD",
            "generator": "agents_matrix",
            "output": "AGENTS.md",
            "max_lines": 100,
        }
    ]
    if enable_ssot_ledger:
        ssot_renders.append(
            {
                "id": "L1.SSOT.EVIDENCE_REGISTER",
                "generator": "markdown_table",
                "source_glob": "evidence/entries/*.yaml",
                "output": "docs/reports/evidence-register.md",
                "enabled": True,
            }
        )
    layer1: dict[str, Any] = {
        "ssot_renders": ssot_renders,
    }
    if dep_graphs:
        layer1["dependency_graph"] = dep_graphs

    layer2: dict[str, Any] = {}
    if "python" in profiles:
        py_paths: list[str] = []
        for p in (*detected.python_roots, *detected.python_test_roots):
            if p not in py_paths:
                py_paths.append(p)
        if not py_paths:
            py_paths = ["."]
        py_cfg: dict[str, Any] = {
            "enabled": True,
            "paths": py_paths,
            "ruff_cmd": f"python -m ruff check {' '.join(py_paths)}",
        }
        code_only = [p for p in detected.python_roots if _has_files_matching(repo_root / p, (".py",))]
        if code_only:
            py_cfg["mypy_cmd"] = f"python -m mypy {' '.join(code_only)}"
        else:
            py_cfg["mypy_enabled"] = False
        if detected.python_test_roots:
            py_cfg["unit_test_cmd"] = f"python -m pytest -q {detected.python_test_roots[0]}"
        else:
            py_cfg["pytest_enabled"] = False
        layer2["python"] = py_cfg

    if "typescript" in profiles:
        ts_paths = list(detected.ts_roots) if detected.ts_roots else ["src"]
        ts_cfg: dict[str, Any] = {
            "enabled": True,
            "paths": ts_paths,
        }
        if detected.ts_project_roots and "." not in detected.ts_project_roots:
            sub = detected.ts_project_roots[0]
            ts_cfg["tsc_cmd"] = f"tsc --noEmit -p {sub}/tsconfig.json"
        layer2["typescript"] = ts_cfg

    if "data-fabric-bi" in profiles and detected.fabric_roots:
        layer2["fabric_bi"] = {
            "enabled": True,
            "model_roots": list(detected.fabric_roots),
        }

    if "docs-reports" in profiles:
        link_roots = [r for r in ("docs", "README.md", "AGENTS.md") if (repo_root / r).exists()]
        if not link_roots:
            link_roots = ["AGENTS.md"]
        layer2["markdown_links"] = {
            "roots": link_roots,
        }

    tier2_globs = ["src/**", "scripts/**", "tests/**", "backend/**", "web/src/**", "docs/**"]
    imm_paths = [
        "harness/core/**",
        "harness/profiles/**",
        "harness/VERSION",
        "harness/cli.py",
        "harness.yaml",
        "harness/project/exceptions.yaml",
    ]
    if (repo_root / ".claude").exists():
        imm_paths.insert(0, ".claude/**")
    for raw_extra in immutable_extra_paths:
        norm_extra = normalize_posix_path(raw_extra.strip())
        if norm_extra and norm_extra not in imm_paths:
            imm_paths.append(norm_extra)

    return {
        "schema_version": 1,
        "project": {
            "name": project_name,
            "description": description or f"Repository guardrails for {project_name}",
            "default_base_branch": "main",
        },
        "extends": extends,
        "layer1_arch": layer1,
        "layer2_static": layer2,
        "layer3_verify": {
            "feature_map": "harness/project/feature_map.yaml",
            "contracts_dir": "harness/project/verify_contracts",
            "evidence_dir": "verify/evidence_packets",
        },
        "layer4_prose": {
            "agents_md": {
                "path": "AGENTS.md",
                "max_lines": 100,
                "max_tokens_approx": 1800,
            },
            "exceptions_file": "harness/project/exceptions.yaml",
            "incidents_file": "harness/project/incidents.jsonl",
        },
        "anti_tamper": {
            "immutable_paths": imm_paths,
        },
        "risk_tiers": {
            "tier1_globs": ["docs/manual/**", ".scratch/**"],
            "tier2_globs": tier2_globs,
            "tier3_globs": ["harness/**", "harness.yaml"],
        },
        "hooks": {
            "targets": ["antigravity", "git", "ci"],
            "ci_provider": ci_provider,
        },
    }


def _matching_extensions(base: Path, extensions: Sequence[str]) -> list[str]:
    if not base.is_dir():
        return []
    found: set[str] = set()
    for dirpath, dirnames, filenames in os.walk(base):
        dirnames[:] = sorted(d for d in dirnames if d not in _SCAN_IGNORED_DIRS)
        for fname in filenames:
            low = fname.lower()
            for ext in extensions:
                if low.endswith(ext):
                    found.add(ext)
    return [ext for ext in extensions if ext in found]


def _pick_starter_feature_globs(repo_root: Path, detected: DetectedStack) -> tuple[list[str], list[str]]:
    code_globs: list[str] = []
    for root_rel in detected.python_roots:
        cand = repo_root / root_rel
        if _has_files_matching(cand, (".py",)):
            code_globs.append(f"{root_rel}/**/*.py")
            break
    if not code_globs:
        for root_rel in detected.ts_roots:
            cand = repo_root / root_rel
            exts = _matching_extensions(cand, (".ts", ".tsx", ".js", ".jsx"))
            if exts:
                code_globs.extend(f"{root_rel}/**/*{ext}" for ext in exts)
                break
    if not code_globs:
        code_globs.append("harness/cli.py")

    test_globs: list[str] = []
    for t_root in detected.python_test_roots:
        test_globs.append(f"{t_root}/**/*.py")
        break
    if not test_globs:
        test_globs.append("harness/cli.py")
    return code_globs, test_globs


def _build_starter_feature_map(repo_root: Path, detected: DetectedStack) -> str:
    code_globs, test_globs = _pick_starter_feature_globs(repo_root, detected)
    data = {
        "schema_version": 1,
        "features": [
            {
                "id": "core-baseline",
                "title": "Repository Baseline Entry",
                "risk_tier": 1,
                "code_globs": code_globs,
                "offline_tests": test_globs,
                "docs": ["AGENTS.md"],
            }
        ],
    }
    return dump_yaml_stdlib(data)


def _atomic_write(path: Path, content: str) -> None:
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
        os.replace(tmp_path, target)
    except Exception:
        if tmp_path.exists():
            tmp_path.unlink(missing_ok=True)
        raise


def scaffold_repository(
    repo_root: Path,
    *,
    project_name: str | None = None,
    description: str = "",
    profiles: Sequence[str] | None = None,
    ci_provider: str | None = None,
    immutable_extra_paths: Sequence[str] | None = None,
    enable_ssot_ledger: bool = False,
    force: bool = False,
    dry_run: bool = False,
    sync_hooks_enabled: bool = True,
) -> InitReport:
    """Detect repo stack and idempotently scaffold harness config, project files, AGENTS.md, and hooks."""
    root = Path(repo_root).resolve()
    detected = detect_repo_stack(root)

    raw_name = project_name.strip() if project_name is not None else ""
    effective_name = raw_name or root.name.strip() or "my-project"
    if profiles is not None:
        effective_profiles = tuple(p.strip() for p in profiles if p.strip())
    else:
        effective_profiles = detected.profiles

    effective_ci_provider = ci_provider
    if effective_ci_provider is None:
        if (root / "harness.yaml").is_file() and not force:
            try:
                existing_cfg = load_config(root, force_stdlib_yaml=True)
                effective_ci_provider = existing_cfg.hooks.ci_provider or "github"
            except ConfigError:
                effective_ci_provider = "github"
        else:
            effective_ci_provider = "github"

    extra_immutable = tuple(
        tok.strip() for tok in (immutable_extra_paths or ()) if tok.strip()
    )

    cfg_dict = _build_harness_config_dict(
        root,
        project_name=effective_name,
        description=description.strip(),
        profiles=effective_profiles,
        ci_provider=effective_ci_provider,
        detected=detected,
        immutable_extra_paths=extra_immutable,
        enable_ssot_ledger=enable_ssot_ledger,
    )
    harness_yaml_text = dump_yaml_stdlib(cfg_dict)
    exceptions_text = dump_yaml_stdlib({"schema_version": 1, "max_ttl_days": 90, "exceptions": []})
    feature_map_text = _build_starter_feature_map(root, detected)
    incidents_text = ""

    planned_files: list[tuple[str, str]] = [
        ("harness.yaml", harness_yaml_text),
        ("harness/project/exceptions.yaml", exceptions_text),
        ("harness/project/feature_map.yaml", feature_map_text),
        ("harness/project/incidents.jsonl", incidents_text),
    ]
    if enable_ssot_ledger:
        planned_files.append(
            (
                "docs/reports/evidence-register.md",
                render_markdown_table(
                    [],
                    DEFAULT_MARKDOWN_TEMPLATE,
                    source_glob="evidence/entries/*.yaml",
                ),
            )
        )

    statuses: list[ScaffoldFileStatus] = []
    for rel_path, content in planned_files:
        full_path = root / rel_path
        exists = full_path.is_file()
        if exists and not force:
            statuses.append(ScaffoldFileStatus(path=rel_path, status="skipped (exists)"))
            continue
        status_label = "overwritten" if exists else "created"
        if not dry_run:
            _atomic_write(full_path, content)
        statuses.append(ScaffoldFileStatus(path=rel_path, status=status_label))

    agents_path = root / "AGENTS.md"
    agents_exists = agents_path.is_file()
    if agents_exists and not force:
        statuses.append(ScaffoldFileStatus(path="AGENTS.md", status="skipped (exists)"))
    else:
        status_label = "overwritten" if agents_exists else "created"
        if not dry_run:
            loaded_cfg = load_config(root, force_stdlib_yaml=True)
            header = (
                f"# {loaded_cfg.project.name}\n\n"
                f"{loaded_cfg.project.description}\n"
            )
            _atomic_write(agents_path, header)
            write_agents_md(root, loaded_cfg, target_path=agents_path)
        statuses.append(ScaffoldFileStatus(path="AGENTS.md", status=status_label))

    hooks_synced: list[str] = []
    if sync_hooks_enabled:
        default_targets = tuple(
            t for t in ("antigravity", "git", "ci") if t in SUPPORTED_TARGETS and t != "claude"
        )
        if dry_run:
            for t in default_targets:
                hooks_synced.append(t)
        else:
            loaded_cfg = load_config(root, force_stdlib_yaml=True)
            safe_targets = tuple(
                t for t in loaded_cfg.hooks.targets if t != "claude" and t in SUPPORTED_TARGETS
            ) or default_targets
            sync_report = sync_hooks(
                root,
                loaded_cfg,
                targets=safe_targets,
                ci_provider=effective_ci_provider,
                check_only=False,
                update_manifest=False,
                force_stdlib_yaml=True,
            )
            hooks_synced.extend(sync_report.targets)
            for art in sync_report.artifacts:
                statuses.append(ScaffoldFileStatus(path=art.rel_path, status=art.status))

    return InitReport(
        project_name=effective_name,
        detected=detected,
        profiles_used=effective_profiles,
        ci_provider=effective_ci_provider,
        dry_run=dry_run,
        files=tuple(statuses),
        hooks_synced=tuple(hooks_synced),
    )


def _render_init_text(report: InitReport) -> str:
    mode = "dry-run" if report.dry_run else "applied"
    lines = [
        f"harness init ({mode}) for '{report.project_name}':",
        f"  detected profiles: {', '.join(report.detected.profiles) or '(base only)'}",
        f"  enabled profiles:  {', '.join(report.profiles_used) or '(base only)'}",
        f"  ci provider:       {report.ci_provider}",
    ]
    for item in report.files:
        lines.append(f"  [{item.status.upper()}] {item.path}")
    if report.hooks_synced:
        lines.append(f"  hooks synced:      {', '.join(report.hooks_synced)}")
    return "\n".join(lines)


class InitSubcommand:
    """CLI SubcommandPlugin for `python harness/cli.py init`."""

    name: str = "init"
    help: str = "Detect repository stack and scaffold harness configuration."

    def configure_parser(self, parser: argparse.ArgumentParser) -> None:
        parser.add_argument(
            "--name",
            default=None,
            help="Project name for harness.yaml (defaults to repo directory name).",
        )
        parser.add_argument(
            "--description",
            default="",
            help="One-line project summary for harness.yaml and AGENTS.md.",
        )
        parser.add_argument(
            "--profiles",
            default=None,
            help="Comma-separated profile names (e.g. python,typescript,docs-reports).",
        )
        parser.add_argument(
            "--ci-provider",
            choices=("github", "ado"),
            default=None,
            help="CI workflow provider (defaults to existing harness.yaml setting or github).",
        )
        parser.add_argument(
            "--immutable-extra",
            default="",
            help="Comma-separated extra immutable globs added to anti_tamper.immutable_paths.",
        )
        parser.add_argument(
            "--enable-ssot-ledger",
            action="store_true",
            help="Enable SSOT Markdown register rendering from evidence/entries/*.yaml.",
        )
        parser.add_argument(
            "--force",
            action="store_true",
            help="Overwrite existing harness.yaml, project files, and AGENTS.md.",
        )
        parser.add_argument(
            "--dry-run",
            action="store_true",
            help="Preview detected stack and planned files without writing to disk.",
        )
        parser.add_argument(
            "--no-hooks",
            action="store_true",
            help="Skip running sync-hooks during init.",
        )
        parser.add_argument(
            "--format",
            choices=("text", "json"),
            default="text",
            dest="output_format",
            help="Output format (default: text).",
        )
        parser.add_argument(
            "--repo-root",
            default=None,
            dest="init_repo_root",
            help="Repository root directory override.",
        )

    def run(self, args: argparse.Namespace, repo_root: Path) -> int:
        effective_root = (
            Path(args.init_repo_root).resolve() if args.init_repo_root else repo_root.resolve()
        )
        profiles_arg: list[str] | None = None
        if args.profiles is not None:
            profiles_arg = [tok.strip() for tok in str(args.profiles).split(",") if tok.strip()]

        immutable_extra_arg: list[str] = []
        if args.immutable_extra:
            immutable_extra_arg = [
                tok.strip() for tok in str(args.immutable_extra).split(",") if tok.strip()
            ]

        report = scaffold_repository(
            effective_root,
            project_name=args.name,
            description=str(args.description or ""),
            profiles=profiles_arg,
            ci_provider=args.ci_provider,
            immutable_extra_paths=immutable_extra_arg,
            enable_ssot_ledger=bool(args.enable_ssot_ledger),
            force=bool(args.force),
            dry_run=bool(args.dry_run),
            sync_hooks_enabled=not bool(args.no_hooks),
        )

        if args.output_format == "json":
            print(json.dumps(report.to_dict(), indent=2, ensure_ascii=False))
        else:
            print(_render_init_text(report))
        return 0


CLI_COMMAND = InitSubcommand()
