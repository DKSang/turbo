"""Turbo's per-session PreToolUse hook for Claude Code agent sessions (stdlib only).

Turbo installs this hook for every agent session it starts (ADR 0001: no sandbox, so a missing deny
rule is an open door). It sits on top of the relocated hook runtime (`hook_runtime.evaluate_policy`)
and adds what the runtime did not have:

* a session policy compiled by Turbo outside the worktree, loaded strictly: a missing, corrupt or
  tampered policy is a deny, never a silent fallback to a config file;
* Customer Fabric workspace identifiers (configured per target repo as `turbo.customer_workspaces`);
* writes outside the task's own worktree;
* tamper protection for Turbo's own engine, policy and hooks by absolute path;
* fail-closed behaviour: any error while deciding is a deny and exits 2, because Claude Code treats
  every other non-zero exit as a non-blocking error and lets the tool call through.

Run as a script (isolated mode, so nothing next to it shadows the standard library):

    python -I harness/core/turbo_hook.py compile --target T --worktree W --out P [--protect PATH ...]
    python -I harness/core/turbo_hook.py hook --policy P --denial-log L
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping, Sequence

if __package__ in (None, ""):
    # Started as a script under `python -I`: make the `harness` package importable explicitly.
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

SESSION_POLICY_VERSION = 1
SESSION_POLICY_KIND = "turbo-session-policy"

# Always denied for read and write, in every target repo. A target repo can add globs, never remove these.
TURBO_SECRET_GLOBS: tuple[str, ...] = (
    ".env",
    "**/.env",
    "**/.env.*",
    "**/msal_cache.json",
    "**/.msal_cache.json",
    "**/*msal*cache*",
    "**/*token_cache*",
    "**/.IdentityService/**",
    "**/.azure/**",
    "**/*.pem",
    "**/*.key",
    "**/*.pfx",
    "**/*.p12",
    "**/*_rsa",
    "**/id_rsa*",
    "customer/**",
)
TURBO_ALLOW_EXAMPLE_GLOBS: tuple[str, ...] = (
    "**/example.env",
    "**/.env.example",
    "**/.env.sample",
)

_CD_VERBS = frozenset({"cd", "pushd", "chdir", "set-location", "sl"})
_MSYS_DRIVE_RE = re.compile(r"^/([A-Za-z])(?:/(.*))?$")
_GUID_RE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
_FILE_EDIT_TOOLS = frozenset({"write", "edit", "multiedit", "notebookedit"})


class PolicyUnavailable(Exception):
    """The session policy is missing, unreadable, malformed or tampered with."""


@dataclass(frozen=True)
class SessionPolicy:
    worktree: str  # canonical absolute path
    protected: tuple[str, ...]  # canonical absolute paths (files or directories)
    customer_workspaces: tuple[str, ...]  # lower-cased
    immutable_paths: tuple[str, ...]  # worktree-relative globs
    protected_baseline_paths: tuple[str, ...]
    deny_read_write_globs: tuple[str, ...]
    allow_example_globs: tuple[str, ...]
    deny_bash_patterns: tuple[str, ...]
    confirm_bash_patterns: tuple[str, ...]


# --------------------------------------------------------------------------- paths


def _canon(raw: str, base: str) -> str:
    """Absolute, symlink-resolved, forward-slash path (lower-cased on Windows). Raises ValueError if unresolvable."""
    s = raw.strip()
    if len(s) >= 2 and s[0] == s[-1] and s[0] in ("'", '"'):
        s = s[1:-1]
    if s.startswith("\\\\?\\"):
        s = s[4:]
    if os.name == "nt":
        m = _MSYS_DRIVE_RE.match(s.replace("\\", "/"))
        if m:
            s = f"{m.group(1)}:/{m.group(2) or ''}"
    s = os.path.expandvars(os.path.expanduser(s))
    if any(ch in s for ch in ("$", "%", "`")):
        raise ValueError(f"path cannot be resolved statically: {raw!r}")
    if not os.path.isabs(s):
        s = os.path.join(base, s)
    s = os.path.realpath(s).replace("\\", "/")
    return s.lower() if os.name == "nt" else s


def _is_under(path: str, root: str) -> bool:
    return path == root or path.startswith(root.rstrip("/") + "/")


def _suffixes(abs_path: str) -> list[str]:
    """`c:/a/customer/x.csv` -> [`a/customer/x.csv`, `customer/x.csv`, `x.csv`] (drive dropped)."""
    parts = [p for p in abs_path.split("/") if p and not p.endswith(":")]
    return ["/".join(parts[i:]) for i in range(len(parts))]


# --------------------------------------------------------------------------- policy


def _digest(body: Mapping[str, Any]) -> str:
    canonical = json.dumps({k: v for k, v in body.items() if k != "policy_sha256"}, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _str_list(raw: Any, what: str) -> list[str]:
    if raw is None:
        return []
    if not isinstance(raw, (list, tuple)) or not all(isinstance(x, str) and x.strip() for x in raw):
        raise ValueError(f"{what} must be a list of non-empty strings")
    return [x.strip() for x in raw]


def compile_session_policy(
    *,
    target_root: Path,
    worktree: Path,
    out: Path,
    protect: Sequence[Path] = (),
    engine_root: Path | None = None,
) -> Path:
    """Compile one task's session policy (Turbo layer plus the target repo's own configuration)."""
    from harness.core.config import DEFAULT_CONFIG_FILENAMES, load_config

    engine = Path(engine_root) if engine_root else Path(__file__).resolve().parents[2]
    turbo_layer = engine / "guardrail" / "turbo-layer.yaml"
    layer = load_config(engine, config_path=turbo_layer, force_stdlib_yaml=True)
    secrets = list(TURBO_SECRET_GLOBS)
    immutable = list(layer.anti_tamper.immutable_paths)
    baseline = list(layer.anti_tamper.protected_baseline_paths)
    deny_bash = list(layer.anti_tamper.deny_bash_patterns)
    confirm_bash = list(layer.anti_tamper.confirm_bash_patterns)
    customer: list[str] = []

    target = Path(target_root)
    if any((target / name).is_file() for name in DEFAULT_CONFIG_FILENAMES):
        repo = load_config(target, force_stdlib_yaml=True)  # a corrupt config raises: no session without a policy
        sec = repo.layer2_static.get("secrets_hygiene", {})
        secrets += _str_list(sec.get("deny_read_write_globs") if isinstance(sec, dict) else None, "secrets_hygiene.deny_read_write_globs")
        immutable += repo.anti_tamper.immutable_paths
        baseline += repo.anti_tamper.protected_baseline_paths
        deny_bash += repo.anti_tamper.deny_bash_patterns
        confirm_bash += repo.anti_tamper.confirm_bash_patterns
        turbo_cfg = repo.raw.get("turbo", {})
        if not isinstance(turbo_cfg, dict):
            raise ValueError("'turbo' must be a mapping in the guardrail configuration")
        customer = _str_list(turbo_cfg.get("customer_workspaces"), "turbo.customer_workspaces")

    wt = _canon(str(worktree), str(worktree))
    protected = [
        _canon(str(p), str(worktree))
        for p in (engine / "harness", engine / "guardrail", engine / "src", engine / "dist", Path(out), *protect)
    ]
    body: dict[str, Any] = {
        "schema_version": SESSION_POLICY_VERSION,
        "kind": SESSION_POLICY_KIND,
        "worktree": wt,
        "protected_paths": sorted(set(protected)),
        "customer_workspaces": sorted({c.lower() for c in customer}),
        "immutable_paths": sorted(set(immutable)),
        "protected_baseline_paths": sorted(set(baseline)),
        "deny_read_write_globs": sorted(set(secrets)),
        "allow_example_globs": list(TURBO_ALLOW_EXAMPLE_GLOBS),
        "deny_bash_patterns": sorted(set(deny_bash)),
        "confirm_bash_patterns": sorted(set(confirm_bash)),
    }
    body["policy_sha256"] = _digest(body)
    out = Path(out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(body, indent=2, sort_keys=True) + "\n", encoding="utf-8", newline="\n")
    return out


def load_session_policy(path: Path) -> SessionPolicy:
    """Strict load: anything wrong is `PolicyUnavailable`. There is no fallback to any other source."""
    try:
        raw = json.loads(Path(path).read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise PolicyUnavailable(f"session policy not found: {path}") from exc
    except (OSError, ValueError) as exc:
        raise PolicyUnavailable(f"session policy unreadable: {exc}") from exc
    if not isinstance(raw, dict) or raw.get("kind") != SESSION_POLICY_KIND or raw.get("schema_version") != SESSION_POLICY_VERSION:
        raise PolicyUnavailable("session policy has the wrong shape or version")
    if raw.get("policy_sha256") != _digest(raw):
        raise PolicyUnavailable("session policy integrity hash mismatch")
    try:
        wt = raw["worktree"]
        if not isinstance(wt, str) or not wt:
            raise ValueError("worktree")
        return SessionPolicy(
            worktree=wt,
            protected=tuple(_str_list(raw.get("protected_paths"), "protected_paths")),
            customer_workspaces=tuple(_str_list(raw.get("customer_workspaces"), "customer_workspaces")),
            immutable_paths=tuple(_str_list(raw.get("immutable_paths"), "immutable_paths")),
            protected_baseline_paths=tuple(_str_list(raw.get("protected_baseline_paths"), "protected_baseline_paths")),
            deny_read_write_globs=tuple(_str_list(raw.get("deny_read_write_globs"), "deny_read_write_globs")),
            allow_example_globs=tuple(_str_list(raw.get("allow_example_globs"), "allow_example_globs")),
            deny_bash_patterns=tuple(_str_list(raw.get("deny_bash_patterns"), "deny_bash_patterns")),
            confirm_bash_patterns=tuple(_str_list(raw.get("confirm_bash_patterns"), "confirm_bash_patterns")),
        )
    except (KeyError, ValueError) as exc:
        raise PolicyUnavailable(f"session policy has a malformed field: {exc}") from exc


# --------------------------------------------------------------------------- evaluation


@dataclass(frozen=True)
class Decision:
    """Same shape as `harness.core.schema.PolicyDecision`, defined here so denying never depends on an import."""

    decision: str
    rule_id: str | None
    reason: str


def _deny(rule_id: str, reason: str) -> Decision:
    return Decision(decision="deny", rule_id=rule_id, reason=reason)


def _strings(value: Any) -> list[str]:
    if isinstance(value, str):
        return [value]
    if isinstance(value, Mapping):
        return [s for v in value.values() for s in _strings(v)]
    if isinstance(value, (list, tuple)):
        return [s for v in value for s in _strings(v)]
    return []


def evaluate_session_event(stdin_text: str, policy: SessionPolicy) -> Decision:
    """Decide one PreToolUse payload: returns a `PolicyDecision` that is `allow` or `deny` (never `ask`)."""
    from harness.core import hook_runtime as hr

    if not stdin_text.strip():
        return _deny("TURBO.HOOK.INVALID_PAYLOAD", "Empty hook payload (fail-closed).")
    event, boundary = hr.parse_native_event("claude", "pre-tool-use", stdin_text, cwd=policy.worktree)
    if boundary is not None:
        return boundary
    assert event is not None
    payload = json.loads(stdin_text)
    tool_input = hr._extract_input_mapping(payload)

    # Customer Fabric workspace: any tool, any string argument (command, URL, MCP argument). The content of a
    # file edit is the exception: prose that merely names a workspace ("did not touch Contoso Prod") is not a
    # use of it, so there only the workspace IDs count. A command, URL or any other argument matches both.
    haystack = " ".join([event.tool_name, *_strings(tool_input)]).lower()
    idents = policy.customer_workspaces
    if event.tool_name.strip().lower().replace("_", "") in _FILE_EDIT_TOOLS:
        idents = tuple(i for i in idents if _GUID_RE.search(i))
    for ident in idents:
        if ident in haystack:
            return _deny(
                "TURBO.FABRIC.CUSTOMER_WORKSPACE",
                "This call names a Customer Fabric workspace. Agents may only use Lab workspaces.",
            )

    wt = policy.worktree
    try:
        cwd = _canon(event.cwd, wt) if event.cwd else wt
    except ValueError:
        return _deny("TURBO.PATH.UNRESOLVABLE", "The working directory cannot be resolved (fail-closed).")
    sec = hr.CompiledPolicy(
        immutable_paths=policy.immutable_paths,
        protected_baseline_paths=policy.protected_baseline_paths,
        confirm_bash_patterns=policy.confirm_bash_patterns,
        deny_bash_patterns=policy.deny_bash_patterns,
        deny_read_write_globs=policy.deny_read_write_globs,
        allow_example_globs=policy.allow_example_globs,
    )

    def check_target(raw: str, *, writes: bool) -> Decision | None:
        try:
            canon = _canon(raw, cwd)
        except ValueError:
            return _deny("TURBO.PATH.UNRESOLVABLE", f"Path '{raw}' cannot be resolved statically (fail-closed).") if writes else None
        inside = _is_under(canon, wt)
        if not inside:
            # Secrets are denied wherever they sit: `customer/**` also matches `C:/other/checkout/customer/x`.
            for suffix in _suffixes(canon):
                hit = hr._matches_secret_path(suffix, sec)
                if hit is not None:
                    return _deny("AT.SECRETS.DENY_PATH", f"Access to restricted secret path '{raw}' is blocked (matched '{hit}').")
        if writes:
            for prot in policy.protected:
                if _is_under(canon, prot):
                    return _deny(
                        "TURBO.TAMPER.ENGINE",
                        f"'{raw}' belongs to Turbo's guardrail engine, policy, hooks or evidence and cannot be modified by an agent.",
                    )
            if not inside:
                return _deny("TURBO.WORKTREE.WRITE_OUTSIDE", f"Writing '{raw}' is blocked: it is outside this task's worktree.")
        return None

    if event.kind in ("write", "unknown"):
        for raw in event.paths:
            decision = check_target(raw, writes=True)
            if decision is not None:
                return decision
    elif event.kind == "read":
        for raw in event.paths:
            decision = check_target(raw, writes=False)
            if decision is not None:
                return decision

    if event.kind == "exec" and event.command:
        for cmd in hr._expand_shell_commands(event.command, max_depth=3):
            for segment in hr._split_shell_segments(cmd):
                tokens = hr._tokenize_segment(segment)
                head = hr._skip_env_assignments(tokens)
                if head < len(tokens) and hr._normalize_verb(tokens[head]) in _CD_VERBS:
                    args = [t for t in tokens[head + 1 :] if not t.startswith("-")]
                    try:
                        inside = bool(args) and args[0] != "-" and _is_under(_canon(args[0], cwd), wt)
                    except ValueError:
                        inside = False
                    if not inside:
                        return _deny("TURBO.WORKTREE.CD_OUTSIDE", "Changing directory outside this task's worktree is blocked.")
            for raw in hr._extract_all_shell_path_candidates(cmd):
                decision = check_target(raw, writes=False)
                if decision is not None:
                    return decision
            for raw in hr._extract_shell_write_targets(cmd):
                decision = check_target(raw, writes=True)
                if decision is not None:
                    return decision

    decision = hr.evaluate_policy(event, sec, Path(wt))
    if decision.decision == "ask":
        return _deny("TURBO.SHELL.CONFIRM_DENIED", decision.reason + " Nobody is attached to confirm it in an unattended run.")
    return decision


# --------------------------------------------------------------------------- entry point


def _record_denial(log: str | None, decision: Any, stdin_text: str) -> None:
    """Append one JSON line to the task's denial log. Best effort: recording never turns a deny into an allow."""
    if not log:
        return
    try:
        tool = target = ""
        try:
            payload = json.loads(stdin_text)
            tool = str(payload.get("tool_name", ""))
            tool_input = payload.get("tool_input") if isinstance(payload.get("tool_input"), dict) else {}
            target = str(tool_input.get("command") or tool_input.get("file_path") or tool_input.get("path") or tool_input.get("url") or "")
        except Exception:
            pass
        entry = {
            "at": time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + "Z",
            "tool": tool,
            "rule_id": decision.rule_id,
            "reason": decision.reason,
            "target": target[:300],
        }
        with open(log, "a", encoding="utf-8", newline="\n") as fh:
            fh.write(json.dumps(entry) + "\n")
    except Exception:
        pass


def run_hook(policy_path: str, denial_log: str | None, stdin_text: str) -> tuple[int, str, str]:
    """Returns (exit code, stdout, stderr): 0 with no output to allow, 2 to block. Never raises."""
    try:
        decision = evaluate_session_event(stdin_text, load_session_policy(Path(policy_path)))
    except PolicyUnavailable as exc:
        decision = _deny("TURBO.POLICY.UNAVAILABLE", f"Turbo's safety policy cannot be loaded ({exc}); blocking (fail-closed).")
    except BaseException as exc:  # noqa: BLE001 - any failure while deciding must block
        decision = _deny("TURBO.HOOK.ERROR", f"Turbo's safety hook failed ({type(exc).__name__}: {exc}); blocking (fail-closed).")
    if decision.decision == "allow":
        return 0, "", ""
    _record_denial(denial_log, decision, stdin_text)
    out = {
        "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "deny",
            "permissionDecisionReason": decision.reason,
        }
    }
    return 2, json.dumps(out) + "\n", f"[{decision.rule_id}] {decision.reason}\n"


def main(argv: Sequence[str] | None = None) -> int:
    try:
        parser = argparse.ArgumentParser(prog="turbo_hook")
        sub = parser.add_subparsers(dest="cmd", required=True)
        hook = sub.add_parser("hook")
        hook.add_argument("--policy", required=True)
        hook.add_argument("--denial-log", default=None)
        comp = sub.add_parser("compile")
        comp.add_argument("--target", required=True)
        comp.add_argument("--worktree", required=True)
        comp.add_argument("--out", required=True)
        comp.add_argument("--protect", action="append", default=[])
        args = parser.parse_args(argv)
        if args.cmd == "compile":
            compile_session_policy(target_root=Path(args.target), worktree=Path(args.worktree), out=Path(args.out), protect=[Path(p) for p in args.protect])
            return 0
        stdin_text = sys.stdin.buffer.read().decode("utf-8", errors="replace")
        code, out, err = run_hook(args.policy, args.denial_log, stdin_text)
    except SystemExit as exc:  # argparse error
        return 2 if exc.code not in (0, None) else 0
    except BaseException as exc:  # noqa: BLE001
        sys.stderr.write(f"turbo_hook: {type(exc).__name__}: {exc}\n")
        return 2
    sys.stdout.write(out)
    sys.stderr.write(err)
    return code


if __name__ == "__main__":
    sys.exit(main())
