"""Parse an enhanced PBIR report - one JSON file per page and per visual.

Enhanced PBIR is the easier of the two formats to read: page and visual boundaries are
directories, nothing is a JSON string inside JSON, and the table behind a field is named
outright instead of through a query alias. The work is mostly in finding the files, since
`pages.json` declares an order that the directory listing does not have to agree with.
"""
from __future__ import annotations

from pathlib import Path

from .detector import (FORMAT_ENHANCED, PbirParseError, binding_of, read_json,
                       static_resources)
from .models import (FILTER_LEVEL_PAGE, FILTER_LEVEL_REPORT, FILTER_LEVEL_VISUAL,
                     ROLE_BOOKMARK, ROLE_CONDITIONAL_FORMAT, ROLE_FILTER, ROLE_SORT, ROLE_TOOLTIP,
                     ROLE_VISUAL_FIELD, Bookmark, Evidence, Filter, Page, ReportInventory,
                     Visual)
from .reference_extractor import extract, extract_projection

HIDDEN_VISIBILITY = {"HiddenInViewMode", "hiddenInViewMode"}


def _projections(query_state, evidence: Evidence,
                 inventory: ReportInventory | None, source_path: str) -> list:
    """Walk ``query.queryState`` well by well, so each field records its well.

    The path is ``visual.query.queryState.<Well>.projections[].queryRef`` and it was verified
    against this repository's own artifacts in both formats, which agree on well names and on
    queryRef.

    The fallback matters more than the happy path. If a `queryState` is present but yields
    nothing - a schema change, a visual type nobody has seen - the block is walked blind, the
    references are still recorded with an empty well, and a `well_unmapped` warning is raised.
    A future format change then costs one warning instead of silently losing references, which
    downstream reads as an unused field and this repository deletes things on that signal.
    """
    if not isinstance(query_state, dict):
        return []

    found: list = []
    for well, block in query_state.items():
        if not isinstance(block, dict):
            continue
        projections = block.get("projections")
        if not isinstance(projections, list):
            continue
        for ordinal, projection in enumerate(projections):
            if not isinstance(projection, dict):
                continue
            found.extend(extract_projection(
                projection.get("field", projection), evidence, str(well), ordinal,
                query_ref=str(projection.get("queryRef") or "")))

    if not found:
        blind = extract(query_state, evidence)
        if blind and inventory is not None:
            inventory.warn(
                "well_unmapped",
                f"{len(blind)} reference(s) were found in queryState but not under any "
                "well's projections[]. They are recorded with an empty well, so nothing is "
                "lost, but report cost for this visual is understated - the shape of "
                "queryState has changed and _projections needs to be re-read against a real "
                "export.", source_path)
        return blind
    return found


def _filters(block, level: str, evidence: Evidence) -> list[Filter]:
    """Read a `filterConfig` block. Enhanced PBIR nests the cards under `filters`."""
    entries = []
    if isinstance(block, dict):
        entries = block.get("filters") or []
    elif isinstance(block, list):
        entries = block

    out: list[Filter] = []
    for position, entry in enumerate(entries):
        if not isinstance(entry, dict):
            continue
        out.append(Filter(
            name=str(entry.get("name") or f"{level}_filter_{position}"),
            level=level,
            filter_type=str(entry.get("type", "")),
            hidden=bool(entry.get("isHiddenInViewMode", False)),
            references=extract(entry.get("field") or entry.get("expression"), evidence),
        ))
    return out


def _title_of(visual_block: dict) -> str:
    for entry in (((visual_block.get("visualContainerObjects") or {}).get("title")) or []):
        properties = (entry or {}).get("properties") or {}
        literal = (((properties.get("text") or {}).get("expr") or {})
                   .get("Literal") or {}).get("Value")
        if literal:
            return str(literal).strip("'")
    return ""


def _visual(data: dict, page: Page, source_path: str,
            inventory: ReportInventory | None = None) -> Visual:
    position = data.get("position") or {}
    block = data.get("visual") or {}

    visual = Visual(
        id=str(data.get("name") or Path(source_path).parent.name),
        visual_type=str(block.get("visualType", "")),
        title=_title_of(block),
        page_id=page.id,
        x=float(position.get("x") or 0),
        y=float(position.get("y") or 0),
        z=float(position.get("z") or 0),
        width=float(position.get("width") or 0),
        height=float(position.get("height") or 0),
        source_path=source_path,
    )

    def evidence(role: str) -> Evidence:
        return Evidence(page_id=page.id, visual_id=visual.id, source_path=source_path,
                        role=role)

    query = block.get("query") or {}
    references = _projections(query.get("queryState"), evidence(ROLE_VISUAL_FIELD),
                              inventory, source_path)
    references += extract(query.get("sortDefinition"), evidence(ROLE_SORT))
    references += extract(block.get("objects"), evidence(ROLE_CONDITIONAL_FORMAT))
    references += extract((block.get("visualContainerObjects") or {}).get("tooltip"),
                          evidence(ROLE_TOOLTIP))

    deduped: dict[tuple, object] = {}
    for reference in references:
        deduped.setdefault(reference.dedupe_key, reference)
    visual.references = list(deduped.values())  # type: ignore[arg-type]

    visual.filters = _filters(data.get("filterConfig"), FILTER_LEVEL_VISUAL,
                              evidence(ROLE_FILTER))
    return visual


def _bookmarks(definition: Path, report_dir: Path) -> list[Bookmark]:
    folder = definition / "bookmarks"
    if not folder.is_dir():
        return []
    out: list[Bookmark] = []
    for path in sorted(folder.glob("*.bookmark.json")):
        data = read_json(path)
        if isinstance(data, dict):
            relative = path.relative_to(report_dir).as_posix()
            # Walked whole rather than read at a known path: a bookmark stores the visual state it
            # was saved with, and the fields sit at a different depth depending on what kind of
            # visual it was. `extract` finds them wherever they are, which is why it walks.
            out.append(Bookmark(
                name=str(data.get("name", path.stem)),
                display_name=str(data.get("displayName", "")),
                source_path=relative,
                references=extract(data, Evidence(source_path=relative, role=ROLE_BOOKMARK)),
            ))
    return out


def parse(report_dir: Path | str, extraction_method: str = "") -> ReportInventory:
    report_dir = Path(report_dir)
    definition = report_dir / "definition"
    if not definition.is_dir():
        raise PbirParseError(f"No definition/ folder in {report_dir}")

    inventory = ReportInventory(
        pbir_format=FORMAT_ENHANCED,
        extraction_method=extraction_method,
        root=str(report_dir),
        name=report_dir.name.replace(".Report", ""),
        static_resources=static_resources(report_dir),
    )

    pbir_file = report_dir / "definition.pbir"
    if pbir_file.exists():
        kind, value, model_id, model_name = binding_of(read_json(pbir_file))
        inventory.binding_kind = kind
        inventory.binding_value = value
        inventory.semantic_model_id = model_id
        inventory.semantic_model_name = model_name
    else:
        inventory.warn("binding_missing",
                       "no definition.pbir, so the report's semantic model is unknown")

    report_file = definition / "report.json"
    if report_file.exists():
        report_data = read_json(report_file)
        if isinstance(report_data, dict):
            inventory.report_filters = _filters(
                report_data.get("filterConfig"), FILTER_LEVEL_REPORT,
                Evidence(source_path=report_file.relative_to(report_dir).as_posix(),
                         role=ROLE_FILTER))
    else:
        inventory.warn("report_json_missing",
                       "definition/report.json is absent; report-level filters are unknown")

    inventory.bookmarks = _bookmarks(definition, report_dir)

    pages_root = definition / "pages"
    if not pages_root.is_dir():
        inventory.warn("no_pages_folder", "definition/pages is absent")
        return inventory

    order: list[str] = []
    pages_file = pages_root / "pages.json"
    if pages_file.exists():
        meta = read_json(pages_file)
        if isinstance(meta, dict):
            order = [str(n) for n in (meta.get("pageOrder") or [])]
            inventory.active_page = str(meta.get("activePageName", ""))

    directories = {p.name: p for p in pages_root.iterdir() if p.is_dir()}
    # Honour pageOrder, then append anything it failed to mention - a page missing from the
    # order is still a page, and dropping it would understate the report.
    names = [n for n in order if n in directories]
    names += sorted(n for n in directories if n not in order)
    for missing in (n for n in order if n not in directories):
        inventory.warn("page_in_order_missing",
                       f"pages.json lists page {missing!r} but no folder defines it",
                       "definition/pages/pages.json")

    for ordinal, name in enumerate(names, start=1):
        directory = directories[name]
        page_file = directory / "page.json"
        relative = page_file.relative_to(report_dir).as_posix()
        meta = read_json(page_file) if page_file.exists() else {}
        if not isinstance(meta, dict):
            meta = {}
            inventory.warn("page_json_unreadable", f"page {name!r} has no usable page.json",
                           relative)

        page = Page(
            id=str(meta.get("name") or name),
            name=name,
            display_name=str(meta.get("displayName", "")),
            ordinal=ordinal,
            hidden=str(meta.get("visibility", "")) in HIDDEN_VISIBILITY,
            width=float(meta.get("width") or 0),
            height=float(meta.get("height") or 0),
            source_path=relative,
        )
        page.filters = _filters(meta.get("filterConfig"), FILTER_LEVEL_PAGE,
                                Evidence(page_id=page.id, source_path=relative,
                                         role=ROLE_FILTER))

        visuals_root = directory / "visuals"
        if visuals_root.is_dir():
            for visual_dir in sorted(p for p in visuals_root.iterdir() if p.is_dir()):
                visual_file = visual_dir / "visual.json"
                if not visual_file.exists():
                    inventory.warn(
                        "visual_json_missing",
                        f"{visual_dir.name} has no visual.json",
                        visual_dir.relative_to(report_dir).as_posix())
                    continue
                data = read_json(visual_file)
                if not isinstance(data, dict):
                    inventory.warn("visual_json_unreadable", "visual.json is not an object",
                                   visual_file.relative_to(report_dir).as_posix())
                    continue
                page.visuals.append(_visual(
                    data, page, visual_file.relative_to(report_dir).as_posix(),
                    inventory))

        inventory.pages.append(page)

    return inventory
