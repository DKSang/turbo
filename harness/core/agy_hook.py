"""Turbo's per-session PreToolUse hook wrapper for Antigravity CLI (`agy`) sessions (stdlib only).

Reuses `harness.core.turbo_hook`'s session policy loader and evaluator, adapts Antigravity's
camelCase protojson `PreToolUse` payload and denial logging, protects `.agents/hooks.json`,
and always exits 0 with strict Antigravity protojson (`{"decision": "deny", "reason": "..."}`
on deny or error, `{"decision": "allow"}` on allow) because Antigravity user/workspace hooks fail open on any
non-zero exit code.

Run as a script (isolated mode):

    python -I harness/core/agy_hook.py --policy P [--denial-log L]
"""

from __future__ import annotations

import argparse
from dataclasses import replace
import json
from pathlib import Path
import sys
import time
from typing import Any, Mapping, Sequence


def _make_harness_importable_when_started_as_a_script() -> None:
    if __package__ in (None, ""):
        sys.path.insert(0, str(Path(__file__).resolve().parents[2]))


_make_harness_importable_when_started_as_a_script()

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


def _with_hooks_file_protected(policy: Any) -> Any:
    from harness.core import turbo_hook as th

    hooks_rel = ".agents/hooks.json"
    hooks_canon = th._canon(hooks_rel, policy.worktree)
    protected = tuple(sorted(set((*policy.protected, hooks_canon))))
    immutable = tuple(sorted(set((*policy.immutable_paths, hooks_rel))))
    return replace(policy, protected=protected, immutable_paths=immutable)


def _extract_tool_and_target(stdin_text: str) -> tuple[str, str]:
    try:
        payload = json.loads(stdin_text)
    except Exception:
        return "", ""
    if not isinstance(payload, Mapping):
        return "", ""
    from harness.core import hook_runtime as hr

    tool = hr._extract_tool_name(payload)
    tool_input = hr._extract_input_mapping(payload)
    target = ""
    for source in (tool_input, payload):
        if not isinstance(source, Mapping):
            continue
        for key in _TARGET_KEYS:
            val = source.get(key)
            if isinstance(val, str) and val.strip():
                target = val.strip()
                break
        if target:
            break
    return tool, target


def _record_denial(log: str | None, decision: Any, stdin_text: str) -> None:
    """Append one JSON line to the task's denial log. Best effort: recording never turns a deny into an allow."""
    if not log:
        return
    try:
        tool, target = _extract_tool_and_target(stdin_text)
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


def _deny_payload(rule_id: str | None, reason: str) -> tuple[int, str, str]:
    tag = f"[{rule_id}] " if rule_id else ""
    message = f"{tag}{reason}"
    out = {"decision": "deny", "reason": message}
    return 0, json.dumps(out, ensure_ascii=False) + "\n", f"{message}\n"


_UNATTENDED_MCP_TOOLS: frozenset[str] = frozenset(
    {
        "call_mcp_tool",
        "list_resources",
        "read_resource",
    }
)


def _denies_unattended_mcp_tool(stdin_text: str) -> Any | None:
    from harness.core import turbo_hook as th

    tool, _ = _extract_tool_and_target(stdin_text)
    lowered = tool.strip().lower()
    if lowered.startswith("mcp_") or lowered in _UNATTENDED_MCP_TOOLS:
        return th._deny(
            "TURBO.MCP.DISABLED",
            f"MCP tool '{tool}' is disabled in unattended Turbo runs. Use local files, shell commands, or web search instead.",
        )
    return None


def _denies_hooks_parent_shell_write(stdin_text: str, policy: Any) -> Any | None:
    from harness.core import hook_runtime as hr
    from harness.core import turbo_hook as th

    event, boundary = hr.parse_native_event("antigravity", "pre-tool-use", stdin_text, cwd=policy.worktree)
    if boundary is not None or event is None or event.kind != "exec" or not event.command:
        return None
    try:
        cwd = th._canon(event.cwd, policy.worktree) if event.cwd else policy.worktree
    except ValueError:
        return None
    hooks_canon = th._canon(".agents/hooks.json", policy.worktree)
    for cmd in hr._expand_shell_commands(event.command, max_depth=3):
        for raw in hr._extract_shell_write_targets(cmd):
            try:
                target = th._canon(raw, cwd)
            except ValueError:
                continue
            if th._is_under(hooks_canon, target):
                return th._deny(
                    "TURBO.TAMPER.ENGINE",
                    f"'{raw}' contains Turbo's staged Antigravity hook and cannot be modified or deleted by an agent.",
                )
    return None


def run_agy_hook(policy_path: str, denial_log: str | None, stdin_text: str) -> tuple[int, str, str]:
    """Returns (exit code, stdout, stderr): always exit 0; `{"decision": "allow"}` on allow, strict deny JSON on block or error."""
    try:
        from harness.core import turbo_hook as th

        try:
            policy = _with_hooks_file_protected(th.load_session_policy(Path(policy_path)))
            decision = th.evaluate_session_event(stdin_text, policy)
            if decision.decision == "allow":
                mcp_deny = _denies_unattended_mcp_tool(stdin_text)
                if mcp_deny is not None:
                    decision = mcp_deny
            if decision.decision == "allow":
                parent_deny = _denies_hooks_parent_shell_write(stdin_text, policy)
                if parent_deny is not None:
                    decision = parent_deny
        except th.PolicyUnavailable as exc:
            decision = th._deny(
                "TURBO.POLICY.UNAVAILABLE",
                f"Turbo's safety policy cannot be loaded ({exc}); blocking (fail-closed).",
            )
        except BaseException as exc:  # noqa: BLE001
            decision = th._deny(
                "TURBO.HOOK.ERROR",
                f"Turbo's safety hook failed ({type(exc).__name__}: {exc}); blocking (fail-closed).",
            )
    except BaseException as exc:  # noqa: BLE001
        reason = f"Turbo's safety hook failed to initialize ({type(exc).__name__}: {exc}); blocking (fail-closed)."
        return _deny_payload("TURBO.HOOK.ERROR", reason)

    if decision.decision == "allow":
        return 0, '{"decision": "allow"}\n', ""
    _record_denial(denial_log, decision, stdin_text)
    return _deny_payload(decision.rule_id, decision.reason)


def main(argv: Sequence[str] | None = None) -> int:
    try:
        parser = argparse.ArgumentParser(prog="agy_hook")
        parser.add_argument("--policy", required=True)
        parser.add_argument("--denial-log", default=None)
        args = parser.parse_args(argv)
        stdin_text = sys.stdin.buffer.read().decode("utf-8", errors="replace")
        code, out, err = run_agy_hook(args.policy, args.denial_log, stdin_text)
    except SystemExit as argparse_exit:
        if argparse_exit.code in (0, None):
            return 0
        code, out, err = _deny_payload(
            "TURBO.HOOK.INVALID_ARGS",
            "Turbo's Antigravity hook received invalid CLI arguments; blocking (fail-closed).",
        )
    except BaseException as exc:  # noqa: BLE001
        code, out, err = _deny_payload(
            "TURBO.HOOK.ERROR",
            f"Turbo's safety hook failed ({type(exc).__name__}: {exc}); blocking (fail-closed).",
        )
    sys.stdout.write(out)
    sys.stderr.write(err)
    return code


if __name__ == "__main__":
    sys.exit(main())
