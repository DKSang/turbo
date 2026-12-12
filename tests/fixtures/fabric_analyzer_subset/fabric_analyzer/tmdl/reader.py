"""Discover and safely read the TMDL documents of a semantic-model item.

Phase B task B1. The reader never raises on a bad file: it returns what it could
read alongside a list of `ReadError`, so one unreadable document cannot abort the
whole parse. It also never writes - the exported artifacts are read-only input.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

TMDL_SUFFIX = ".tmdl"
DEFINITION_DIRNAME = "definition"
# Item-level files that sit beside `definition/` and carry model identity.
ITEM_FILES = ("definition.pbism", ".platform")


class ModelRootError(RuntimeError):
    """Raised when the supplied path cannot be used as a semantic-model root."""


@dataclass(frozen=True)
class TmdlFile:
    """One TMDL document, with the relative path kept for traceability."""

    relative_path: str      # POSIX, relative to the model root
    absolute_path: Path
    text: str

    @property
    def name(self) -> str:
        return self.absolute_path.name


@dataclass(frozen=True)
class ReadError:
    relative_path: str
    reason: str
    detail: str


@dataclass
class ModelSource:
    """Everything the reader could get off disk, plus what it could not."""

    model_root: Path
    definition_dir: Path | None = None
    documents: list[TmdlFile] = field(default_factory=list)
    item_files: dict[str, str] = field(default_factory=dict)
    errors: list[ReadError] = field(default_factory=list)
    # Paths found but deliberately not read, e.g. because they escape the root.
    skipped: list[ReadError] = field(default_factory=list)

    @property
    def files_discovered(self) -> int:
        return len(self.documents) + len(self.errors) + len(self.skipped)

    @property
    def files_read(self) -> int:
        return len(self.documents)


def _resolve_root(model_root: Path | str) -> Path:
    root = Path(model_root)
    if not root.exists():
        raise ModelRootError(f"Semantic model root does not exist: {root}")
    if not root.is_dir():
        raise ModelRootError(f"Semantic model root is not a directory: {root}")
    return root.resolve()


def _is_inside(candidate: Path, root: Path) -> bool:
    """True when `candidate` really sits under `root` after resolving symlinks.

    `rglob` will happily walk a junction or symlink, which on Windows is a common
    way for a path to leave the tree it appears to be in. Requirement B1 says to
    reject paths outside the supplied model root, so this is checked per file
    rather than trusted.
    """
    try:
        return candidate.resolve().is_relative_to(root)
    except (OSError, ValueError):
        return False


def _relative(path: Path, root: Path) -> str:
    try:
        return path.resolve().relative_to(root).as_posix()
    except ValueError:
        return path.name


def discover(model_root: Path | str) -> list[Path]:
    """Every `.tmdl` path under the model's `definition/` folder, sorted.

    Sorted so that downstream output ordering does not depend on the filesystem.
    A model with no `definition/` folder yields an empty list rather than an error -
    the caller decides whether that is fatal.
    """
    root = _resolve_root(model_root)
    definition = root / DEFINITION_DIRNAME
    if not definition.is_dir():
        return []
    return sorted(p for p in definition.rglob(f"*{TMDL_SUFFIX}") if p.is_file())


def read_all(model_root: Path | str) -> ModelSource:
    """Read every TMDL document plus the optional item-level files."""
    root = _resolve_root(model_root)
    definition = root / DEFINITION_DIRNAME
    source = ModelSource(
        model_root=root,
        definition_dir=definition if definition.is_dir() else None,
    )

    if source.definition_dir is None:
        source.errors.append(ReadError(
            relative_path=DEFINITION_DIRNAME,
            reason="definition_folder_missing",
            detail=(
                f"No {DEFINITION_DIRNAME}/ folder under {root}. A TMDL semantic "
                "model keeps its documents there."
            ),
        ))
        return source

    for path in sorted(definition.rglob(f"*{TMDL_SUFFIX}")):
        if not path.is_file():
            continue
        relative = _relative(path, root)

        if not _is_inside(path, root):
            source.skipped.append(ReadError(
                relative_path=relative,
                reason="path_outside_model_root",
                detail=(
                    f"{path} resolves outside {root}; refusing to read it. A symlink "
                    "or junction inside definition/ is the usual cause."
                ),
            ))
            continue

        text = _read_text(path, relative, source)
        if text is not None:
            source.documents.append(
                TmdlFile(relative_path=relative, absolute_path=path, text=text)
            )

    for name in ITEM_FILES:
        candidate = root / name
        if not candidate.is_file():
            continue
        text = _read_text(candidate, name, source)
        if text is not None:
            source.item_files[name] = text

    return source


def _read_text(path: Path, relative: str, source: ModelSource) -> str | None:
    """Read one file as UTF-8, recording a ReadError instead of raising."""
    try:
        # utf-8-sig drops the BOM the Fabric REST API sometimes emits.
        return path.read_text(encoding="utf-8-sig")
    except UnicodeDecodeError as exc:
        source.errors.append(ReadError(
            relative_path=relative,
            reason="not_utf8",
            detail=f"{path} is not valid UTF-8: {exc}",
        ))
    except OSError as exc:
        source.errors.append(ReadError(
            relative_path=relative,
            reason="unreadable",
            detail=f"{path} could not be read: {exc}",
        ))
    return None
