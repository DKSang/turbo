"""Decide which report format is on disk, and read its JSON safely.

The spec warns against deciding by file count: a four-file PBIR-Legacy report can be
logically as complete as a hundred-file enhanced one, because legacy consolidates every page
and visual into `report.json`. What actually distinguishes them is the presence of the
`definition/` folder, so that is what this checks.
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

FORMAT_ENHANCED = "PBIR"
FORMAT_LEGACY = "PBIR-Legacy"


class PbirParseError(RuntimeError):
    """A report definition could not be read."""


def read_json(path: Path) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8-sig"))
    except OSError as exc:
        raise PbirParseError(f"Cannot read {path}: {exc}") from exc
    except json.JSONDecodeError as exc:
        raise PbirParseError(f"{path} is not valid JSON: {exc}") from exc


def read_json_string(raw: Any) -> Any:
    """Decode a value that PBIR-Legacy stores as a JSON string inside JSON.

    Returns `None` rather than raising: a single unreadable visual config should cost that
    visual's references and a warning, not the whole report.
    """
    if isinstance(raw, dict) or isinstance(raw, list):
        return raw
    if not isinstance(raw, str) or not raw.strip():
        return None
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        return None


def detect_format(report_dir: Path | str) -> str:
    """`PBIR`, `PBIR-Legacy`, or empty when the folder is neither."""
    report_dir = Path(report_dir)
    if (report_dir / "definition").is_dir():
        return FORMAT_ENHANCED
    if (report_dir / "report.json").exists():
        return FORMAT_LEGACY
    # A legacy export sometimes keeps report.json one level down beside definition.pbir.
    if (report_dir / "definition.pbir").exists():
        for candidate in report_dir.glob("*/report.json"):
            if candidate.is_file():
                return FORMAT_LEGACY
    return ""


def binding_of(pbir: dict) -> tuple[str, str, str, str]:
    """(kind, value, semantic_model_id, semantic_model_name) from a `definition.pbir`."""
    reference = pbir.get("datasetReference") or {}
    if "byPath" in reference:
        path = str((reference.get("byPath") or {}).get("path", ""))
        name = Path(path).name.replace(".SemanticModel", "") if path else ""
        return "byPath", path, "", name
    if "byConnection" in reference:
        connection = str((reference.get("byConnection") or {}).get("connectionString", ""))
        model_id, model_name = "", ""
        for part in connection.split(";"):
            key, _, value = part.partition("=")
            key = key.strip().lower()
            if key == "semanticmodelid":
                model_id = value.strip()
            elif key == "initial catalog":
                model_name = value.strip()
        return "byConnection", connection, model_id, model_name
    return "", "", "", ""


def static_resources(report_dir: Path) -> list[str]:
    """Relative paths of the static assets, listed but never opened."""
    root = report_dir / "StaticResources"
    if not root.is_dir():
        return []
    return sorted(
        p.relative_to(report_dir).as_posix() for p in root.rglob("*") if p.is_file()
    )
