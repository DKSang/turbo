"""Cross-agent, Git, and CI hook shim synchronization package."""

from __future__ import annotations

from harness.core.sync.shimmer import (
    CLI_COMMAND,
    SUPPORTED_TARGETS,
    VERSION_FILE_REL,
    ArtifactSyncStatus,
    ClaudeProtectedError,
    GeneratedArtifact,
    SyncError,
    SyncReport,
    SyncSubcommand,
    check_shims,
    collect_core_manifest_entries,
    is_claude_immutable,
    plan_sync_artifacts,
    render_compiled_policy,
    render_version_manifest,
    sync_hooks,
    write_version_manifest,
)

__all__ = [
    "CLI_COMMAND",
    "SUPPORTED_TARGETS",
    "VERSION_FILE_REL",
    "ArtifactSyncStatus",
    "ClaudeProtectedError",
    "GeneratedArtifact",
    "SyncError",
    "SyncReport",
    "SyncSubcommand",
    "check_shims",
    "collect_core_manifest_entries",
    "is_claude_immutable",
    "plan_sync_artifacts",
    "render_compiled_policy",
    "render_version_manifest",
    "sync_hooks",
    "write_version_manifest",
]
