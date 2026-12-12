"""Unit tests for the portable 4-layer harness."""

from pathlib import Path as _Path

if __name__ == "harness":
    # pytest (without tests/unit/__init__.py) imports tests/unit/harness as top-level `harness`.
    # Prepend the real package directory so `from harness.core...` resolves under pytest too.
    _real_pkg = _Path(__file__).resolve().parents[3] / "harness"
    if _real_pkg.is_dir():
        _real_str = str(_real_pkg)
        if _real_str not in __path__:
            __path__.insert(0, _real_str)
        _init_py = _real_pkg / "__init__.py"
        if _init_py.is_file():
            exec(compile(_init_py.read_text(encoding="utf-8"), str(_init_py), "exec"), globals())
