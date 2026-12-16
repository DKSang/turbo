"""Thin Antigravity CLI (`agy`) PreToolUse wire-format adapter over `harness.core.turbo_hook` (stdlib only).

Delegates policy loading, single-pass payload parsing, rule evaluation, and denial logging to
`harness.core.turbo_hook.run_session_hook`, and always exits 0 with strict Antigravity protojson
(`{"decision": "allow"}` on allow, `{"decision": "deny", "reason": "..."}` on deny or error)
because Antigravity user/workspace hooks fail open on any non-zero exit code.

Run as a script (isolated mode):

    python -I harness/core/agy_hook.py --policy P [--denial-log L]
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys
from typing import Sequence


def _make_harness_importable_when_started_as_a_script() -> None:
    if __package__ in (None, ""):
        sys.path.insert(0, str(Path(__file__).resolve().parents[2]))


_make_harness_importable_when_started_as_a_script()


def _deny_payload(rule_id: str | None, reason: str) -> tuple[int, str, str]:
    tag = f"[{rule_id}] " if rule_id else ""
    message = f"{tag}{reason}"
    out = {"decision": "deny", "reason": message}
    return 0, json.dumps(out, ensure_ascii=False) + "\n", f"{message}\n"


def run_agy_hook(policy_path: str, denial_log: str | None, stdin_text: str) -> tuple[int, str, str]:
    """Returns (exit code, stdout, stderr): always exit 0; `{"decision": "allow"}` on allow, strict deny JSON on block or error."""
    try:
        from harness.core import turbo_hook as th

        decision = th.run_session_hook("antigravity", policy_path, denial_log, stdin_text)
    except BaseException as exc:  # noqa: BLE001
        reason = f"Turbo's safety hook failed to initialize ({type(exc).__name__}: {exc}); blocking (fail-closed)."
        return _deny_payload("TURBO.HOOK.ERROR", reason)

    if decision.decision == "allow":
        return 0, '{"decision": "allow"}\n', ""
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
