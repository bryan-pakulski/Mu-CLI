"""The terminal's accent choice (tokens.json accents), shared with the web and Android pickers.

``None`` is Automatic: the ``accent`` role keeps tokens.json ``semantic.accent``. A choice is
stored in ``$MUCLI_HOME/terminal.json`` (``{"accent": "<name>"}``) and read once per process;
:func:`set_accent` stores it and re-resolves every ``wash.*`` style.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Dict, Optional

from mu.design import accent_choices, normalize_accent

_state: Dict[str, object] = {"loaded": False, "accent": None}


def prefs_path() -> Path:
    return Path(os.path.expanduser(os.environ.get("MUCLI_HOME", "~/.mucli"))) / "terminal.json"


def _read() -> dict:
    try:
        data = json.loads(prefs_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def current() -> Optional[str]:
    """The chosen accent name, or None (Automatic)."""
    if not _state["loaded"]:
        _state["accent"] = normalize_accent(_read().get("accent"))
        _state["loaded"] = True
    return _state["accent"]  # type: ignore[return-value]


def set_accent(name: Optional[str]) -> Optional[str]:
    """Store a choice ('auto' / None / unknown → Automatic) and restyle the terminal."""
    choice = normalize_accent(name)
    data = _read()
    if choice:
        data["accent"] = choice
    else:
        data.pop("accent", None)
    path = prefs_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    _state["accent"], _state["loaded"] = choice, True
    from . import refresh

    refresh()
    return choice


def reset() -> None:
    """Forget the cached choice (tests, MUCLI_HOME changes)."""
    _state["loaded"], _state["accent"] = False, None


def names() -> list:
    return [row["name"] for row in accent_choices()]


__all__ = ["current", "names", "prefs_path", "reset", "set_accent"]
