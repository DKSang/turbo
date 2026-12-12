"""Layer 4 AGENTS.md Rule-to-Enforcer matrix renderer and line-budget checker."""

from __future__ import annotations

from dataclasses import dataclass
import os
from pathlib import Path
import tempfile
from typing import Any, Mapping, Sequence

from harness.core.runner import discover_checks
from harness.core.schema import CheckPlugin, Finding, HarnessConfig, normalize_posix_path

RULES_START_MARKER = "<!-- HARNESS:RULES:START -->"
RULES_END_MARKER = "<!-- HARNESS:RULES:END -->"

DEFAULT_AGENTS_PATH = "AGENTS.md"
DEFAULT_MAX_LINES = 100
DEFAULT_MAX_TOKENS_APPROX = 1800

_OPTIONAL_LAYER2_PREFIX_MAP: tuple[tuple[str, str], ...] = (
    ("l2.python.", "python"),
    ("l2.ts.", "typescript"),
    ("l2.sql.", "sql"),
    ("l2.ast_grep", "ast_grep"),
    ("fabric_bi", "fabric_bi"),
    ("l2.doc_evidence", "doc_evidence"),
    ("l2.markdown_links", "markdown_links"),
)

_OPTIONAL_LAYER1_PREFIX_MAP: tuple[tuple[str, str], ...] = (
    ("L1.DEP.", "dependency_graph"),
    ("L1.BAN.PATTERNS", "banned_patterns"),
    ("L1.TAX.DOC_LAYOUT", "doc_taxonomy"),
)


class AgentsDocError(ValueError):
    """Raised when AGENTS.md marker blocks are malformed."""


@dataclass(frozen=True)
class AgentsBudgetSettings:
    """Resolved AGENTS.md path, line budget, and approximate token budget."""

    rel_path: str
    max_lines: int
    max_tokens_approx: int | None
    context_pointers: tuple[tuple[str, str], ...]
    prose_only_rules: tuple[tuple[str, str], ...]


@dataclass(frozen=True)
class AgentsCheckResult:
    """Verification outcome for AGENTS.md line cap and Rule-to-Enforcer matrix."""

    path: str
    exists: bool
    line_count: int
    max_lines: int
    approx_tokens: int
    max_tokens_approx: int | None
    has_markers: bool
    matrix_up_to_date: bool
    rendered_block: str
    findings: tuple[Finding, ...]


def _positive_int(raw: Any, default: int) -> int:
    if isinstance(raw, bool) or not isinstance(raw, int) or raw < 1:
        return default
    return raw


def _parse_context_pointers(raw: Any) -> tuple[tuple[str, str], ...]:
    if not isinstance(raw, list):
        return ()
    out: list[tuple[str, str]] = []
    for item in raw:
        if isinstance(item, Mapping):
            topic = str(item.get("topic", "")).strip()
            path = str(item.get("path", "")).strip()
            if topic and path:
                out.append((topic, normalize_posix_path(path)))
    return tuple(out)


def _parse_prose_only_rules(raw: Any) -> tuple[tuple[str, str], ...]:
    if not isinstance(raw, list):
        return ()
    out: list[tuple[str, str]] = []
    for item in raw:
        if isinstance(item, str) and item.strip():
            out.append((item.strip(), "PROSE-ONLY (judgment)"))
        elif isinstance(item, Mapping):
            rule = str(item.get("rule", item.get("name", ""))).strip()
            note = str(item.get("note", item.get("reason", "PROSE-ONLY (judgment)"))).strip()
            if rule:
                out.append((rule, note or "PROSE-ONLY (judgment)"))
    return tuple(out)


def resolve_agents_settings(config: HarnessConfig) -> AgentsBudgetSettings:
    """Extract AGENTS.md path, line budget, and pointers from HarnessConfig."""
    agents_raw = config.layer4_prose.get("agents_md")
    agents_cfg: Mapping[str, Any] = agents_raw if isinstance(agents_raw, Mapping) else {}

    rel_path = str(agents_cfg.get("path", DEFAULT_AGENTS_PATH)).strip() or DEFAULT_AGENTS_PATH
    max_lines = _positive_int(agents_cfg.get("max_lines"), DEFAULT_MAX_LINES)

    raw_tokens = agents_cfg.get("max_tokens_approx", DEFAULT_MAX_TOKENS_APPROX)
    if raw_tokens is None:
        max_tokens: int | None = None
    else:
        max_tokens = _positive_int(raw_tokens, DEFAULT_MAX_TOKENS_APPROX)

    ssot_renders = config.layer1_arch.get("ssot_renders")
    if isinstance(ssot_renders, list):
        for entry in ssot_renders:
            if isinstance(entry, Mapping) and entry.get("generator") == "agents_matrix":
                if "path" not in agents_cfg and isinstance(entry.get("output"), str):
                    candidate = entry["output"].strip()
                    if candidate:
                        rel_path = candidate
                if "max_lines" not in agents_cfg:
                    max_lines = _positive_int(entry.get("max_lines"), max_lines)
                break

    return AgentsBudgetSettings(
        rel_path=normalize_posix_path(rel_path) or DEFAULT_AGENTS_PATH,
        max_lines=max_lines,
        max_tokens_approx=max_tokens,
        context_pointers=_parse_context_pointers(agents_cfg.get("context_pointers")),
        prose_only_rules=_parse_prose_only_rules(agents_cfg.get("prose_only_rules")),
    )


def _is_section_active(section_map: Mapping[str, Any], key: str) -> bool:
    section = section_map.get(key)
    if isinstance(section, Mapping):
        return bool(section) and section.get("enabled") is not False
    if isinstance(section, list):
        return len(section) > 0
    return bool(section)


def is_plugin_active(plugin: CheckPlugin, config: HarnessConfig) -> bool:
    """Return True if a discovered check plugin is active under the resolved HarnessConfig."""
    pid = plugin.id
    for prefix, section_key in _OPTIONAL_LAYER2_PREFIX_MAP:
        if pid.startswith(prefix):
            return _is_section_active(config.layer2_static, section_key)
    for prefix, section_key in _OPTIONAL_LAYER1_PREFIX_MAP:
        if pid.startswith(prefix):
            return _is_section_active(config.layer1_arch, section_key)
    return True


def _format_id_list(ids: Sequence[str]) -> str:
    return ", ".join(f"`{item}`" for item in sorted(set(ids)))


def _escape_md_cell(text: str) -> str:
    return text.replace("|", "\\|").replace("\n", " ").strip()


def render_rules_matrix(
    config: HarnessConfig,
    plugins: Sequence[CheckPlugin] = (),
) -> str:
    """Render the compact deterministic Rule-to-Enforcer Matrix marker block."""
    settings = resolve_agents_settings(config)
    active = [plugin for plugin in plugins if is_plugin_active(plugin, config)]

    l1_ids = [p.id for p in active if p.layer == "L1_ARCH"]
    l2_code_ids = [p.id for p in active if p.layer == "L2_STATIC" and p.scope != "docs"]
    l2_doc_ids = [p.id for p in active if p.layer == "L2_STATIC" and p.scope == "docs"]
    l3_plugin_ids = [p.id for p in active if p.layer == "L3_VERIFY"]

    contract_ids: list[str] = []
    raw_contracts = config.layer3_verify.get("contracts")
    if isinstance(raw_contracts, list):
        for entry in raw_contracts:
            if isinstance(entry, Mapping):
                cid = str(entry.get("id", "")).strip()
                if cid:
                    contract_ids.append(cid)

    rows: list[tuple[str, str, str, str]] = []
    if l1_ids:
        rows.append(
            (
                "Architecture & boundaries",
                "L1",
                _format_id_list(l1_ids),
                "`python harness/cli.py check --fast`",
            )
        )
    if l2_code_ids:
        rows.append(
            (
                "Static code & hygiene",
                "L2",
                _format_id_list(l2_code_ids),
                "`python harness/cli.py check --full --scope code`",
            )
        )
    if l2_doc_ids:
        rows.append(
            (
                "Docs & evidence",
                "L2",
                _format_id_list(l2_doc_ids),
                "`python harness/cli.py check --fast --scope docs`",
            )
        )

    l3_all = sorted(set(contract_ids) | set(l3_plugin_ids))
    if l3_all:
        rows.append(
            (
                "Verification contracts",
                "L3",
                _format_id_list(l3_all),
                "`python harness/cli.py verify --contract <id>`",
            )
        )

    max_ttl = _positive_int(config.layer4_prose.get("max_exception_days"), 90)
    imm_count = len(config.anti_tamper.immutable_paths)
    base_count = len(config.anti_tamper.protected_baseline_paths)
    rows.append(
        (
            "Anti-tamper & waivers",
            "L4",
            f"immutable paths ({imm_count}), baselines ({base_count}), max waiver TTL {max_ttl}d",
            "`python harness/cli.py audit --strict`",
        )
    )

    for rule_text, note in settings.prose_only_rules:
        rows.append(
            (
                _escape_md_cell(rule_text),
                "PROSE-ONLY (judgment)",
                _escape_md_cell(note),
                "Human review",
            )
        )

    lines: list[str] = [
        RULES_START_MARKER,
        "## Guardrail Rule-to-Enforcer Matrix",
        "",
        "| Area / Rule | Layer | Enforcer / Check IDs | Command |",
        "| :--- | :--- | :--- | :--- |",
    ]
    for area, layer_label, enforcers, command in rows:
        lines.append(f"| {area} | {layer_label} | {enforcers} | {command} |")

    if settings.context_pointers:
        lines.append("")
        lines.append("### Context Pointers")
        for topic, ptr_path in settings.context_pointers:
            lines.append(f"- {_escape_md_cell(topic)}: `{ptr_path}`")

    lines.append(RULES_END_MARKER)
    return "\n".join(lines)


def _locate_markers(text: str) -> tuple[int, int] | None:
    start_count = text.count(RULES_START_MARKER)
    end_count = text.count(RULES_END_MARKER)
    if start_count == 0 and end_count == 0:
        return None
    if start_count != 1 or end_count != 1:
        raise AgentsDocError(
            f"Expected exactly one {RULES_START_MARKER} and one {RULES_END_MARKER} marker "
            f"(found {start_count} start, {end_count} end)."
        )
    start_idx = text.index(RULES_START_MARKER)
    end_idx = text.index(RULES_END_MARKER)
    if end_idx < start_idx:
        raise AgentsDocError(
            f"{RULES_END_MARKER} appears before {RULES_START_MARKER}."
        )
    return start_idx, end_idx + len(RULES_END_MARKER)


def merge_agents_markdown(existing_text: str | None, rendered_block: str) -> str:
    """Idempotently splice rendered_block between marker comments while preserving user prose."""
    if not existing_text:
        return rendered_block + "\n"

    normalized = existing_text.replace("\r\n", "\n")
    span = _locate_markers(normalized)
    if span is not None:
        start_idx, end_idx = span
        merged = normalized[:start_idx] + rendered_block + normalized[end_idx:]
        return merged if merged.endswith("\n") else merged + "\n"

    trimmed = normalized.rstrip("\n")
    if not trimmed:
        return rendered_block + "\n"
    return f"{trimmed}\n\n{rendered_block}\n"


def estimate_tokens_approx(text: str) -> int:
    """Estimate approximate LLM token count (~4 characters per token)."""
    if not text:
        return 0
    return max(1, (len(text) + 3) // 4)


def check_agents_md(
    repo_root: Path,
    config: HarnessConfig,
    *,
    target_path: Path | None = None,
    plugins: Sequence[CheckPlugin] | None = None,
    strict: bool = False,
) -> AgentsCheckResult:
    """Verify AGENTS.md line cap, token cap, and Rule-to-Enforcer matrix freshness."""
    root = Path(repo_root).resolve()
    settings = resolve_agents_settings(config)
    target = (
        (target_path if target_path.is_absolute() else root / target_path)
        if target_path is not None
        else (root / settings.rel_path)
    )
    rel_file = normalize_posix_path(target, root)

    resolved_plugins = list(plugins) if plugins is not None else discover_checks(root, config)
    rendered_block = render_rules_matrix(config, resolved_plugins)

    if not target.is_file():
        return AgentsCheckResult(
            path=rel_file,
            exists=False,
            line_count=0,
            max_lines=settings.max_lines,
            approx_tokens=0,
            max_tokens_approx=settings.max_tokens_approx,
            has_markers=False,
            matrix_up_to_date=False,
            rendered_block=rendered_block,
            findings=(
                Finding(
                    rule_id="L4.AGENTS.MISSING",
                    layer="L4_PROSE",
                    scope="harness",
                    severity="error" if strict else "warn",
                    path=rel_file,
                    line=None,
                    message=f"Prose entry file '{rel_file}' does not exist.",
                    invariant=f"Repository should maintain a concise {rel_file} (<= {settings.max_lines} lines).",
                    fix_hint=f"Create '{rel_file}' with the HARNESS:RULES matrix block and context pointers.",
                ),
            ),
        )

    content = target.read_text(encoding="utf-8-sig").replace("\r\n", "\n")
    line_count = len(content.splitlines())
    approx_tokens = estimate_tokens_approx(content)
    findings: list[Finding] = []

    if line_count > settings.max_lines:
        findings.append(
            Finding(
                rule_id="L4.AGENTS.LINE_BUDGET",
                layer="L4_PROSE",
                scope="harness",
                severity="error",
                path=rel_file,
                line=settings.max_lines + 1,
                message=(
                    f"{rel_file} has {line_count} lines, exceeding the {settings.max_lines}-line prose budget."
                ),
                invariant=f"{rel_file} must stay <= {settings.max_lines} lines to prevent agent context rot.",
                fix_hint=(
                    f"Move detailed rules out of {rel_file} into docs/ pointers or graduate them into "
                    "Layer 1/2 code checks, then delete duplicate prose."
                ),
            )
        )

    if settings.max_tokens_approx is not None and approx_tokens > settings.max_tokens_approx:
        findings.append(
            Finding(
                rule_id="L4.AGENTS.TOKEN_BUDGET",
                layer="L4_PROSE",
                scope="harness",
                severity="error" if strict else "warn",
                path=rel_file,
                line=None,
                message=(
                    f"{rel_file} is approximately {approx_tokens} tokens, exceeding "
                    f"max_tokens_approx ({settings.max_tokens_approx})."
                ),
                invariant=f"{rel_file} must remain concise (<= {settings.max_tokens_approx} approximate tokens).",
                fix_hint=f"Trim narrative prose in {rel_file} and link to on-demand docs instead.",
            )
        )

    has_markers = False
    matrix_up_to_date = False
    try:
        span = _locate_markers(content)
    except AgentsDocError as exc:
        findings.append(
            Finding(
                rule_id="L4.AGENTS.MALFORMED_MARKERS",
                layer="L4_PROSE",
                scope="harness",
                severity="error",
                path=rel_file,
                line=None,
                message=f"Malformed Rule-to-Enforcer markers in {rel_file}: {exc}",
                invariant=f"{rel_file} markers {RULES_START_MARKER} ... {RULES_END_MARKER} must be balanced.",
                fix_hint=f"Fix or remove broken marker comments in {rel_file} and re-render the matrix.",
            )
        )
    else:
        if span is None:
            findings.append(
                Finding(
                    rule_id="L4.AGENTS.MATRIX_MISSING",
                    layer="L4_PROSE",
                    scope="harness",
                    severity="error" if strict else "warn",
                    path=rel_file,
                    line=None,
                    message=(
                        f"{rel_file} does not contain the generated Rule-to-Enforcer marker block "
                        f"({RULES_START_MARKER} ... {RULES_END_MARKER})."
                    ),
                    invariant=f"{rel_file} should embed the generated Rule-to-Enforcer matrix between marker comments.",
                    fix_hint=(
                        f"Embed the generated matrix block into {rel_file} with agents_gen.write_agents_md() "
                        "after human approval."
                    ),
                )
            )
        else:
            has_markers = True
            start_idx, end_idx = span
            existing_block = content[start_idx:end_idx]
            if existing_block == rendered_block:
                matrix_up_to_date = True
            else:
                start_line = content[:start_idx].count("\n") + 1
                findings.append(
                    Finding(
                        rule_id="L4.AGENTS.MATRIX_DRIFT",
                        layer="L4_PROSE",
                        scope="harness",
                        severity="error",
                        path=rel_file,
                        line=start_line,
                        message=f"Rule-to-Enforcer matrix in {rel_file} drifted from harness.yaml and active plugins.",
                        invariant="Generated Rule-to-Enforcer matrix must match active harness rules with zero drift.",
                        fix_hint=f"Regenerate the HARNESS:RULES block in {rel_file} so it matches harness.yaml.",
                    )
                )

    return AgentsCheckResult(
        path=rel_file,
        exists=True,
        line_count=line_count,
        max_lines=settings.max_lines,
        approx_tokens=approx_tokens,
        max_tokens_approx=settings.max_tokens_approx,
        has_markers=has_markers,
        matrix_up_to_date=matrix_up_to_date,
        rendered_block=rendered_block,
        findings=tuple(findings),
    )


def _atomic_write_text(target: Path, content: str) -> None:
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


def write_agents_md(
    repo_root: Path,
    config: HarnessConfig,
    *,
    target_path: Path | None = None,
    plugins: Sequence[CheckPlugin] | None = None,
    check_only: bool = False,
    strict: bool = False,
) -> AgentsCheckResult:
    """Update AGENTS.md between marker comments atomically, or verify only when check_only=True."""
    if check_only:
        return check_agents_md(
            repo_root,
            config,
            target_path=target_path,
            plugins=plugins,
            strict=strict,
        )

    root = Path(repo_root).resolve()
    settings = resolve_agents_settings(config)
    target = (
        (target_path if target_path.is_absolute() else root / target_path)
        if target_path is not None
        else (root / settings.rel_path)
    )
    resolved_plugins = list(plugins) if plugins is not None else discover_checks(root, config)
    rendered_block = render_rules_matrix(config, resolved_plugins)

    existing = target.read_text(encoding="utf-8-sig") if target.is_file() else None
    merged = merge_agents_markdown(existing, rendered_block)
    _atomic_write_text(target, merged)

    return check_agents_md(
        root,
        config,
        target_path=target,
        plugins=resolved_plugins,
        strict=strict,
    )
