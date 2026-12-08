"""Archived sessions: kept on disk, listed apart from the active ones.

The flag is a small marker file in the session's folder, not a field in
``session.json``, so a loaded session saving its history can never drop it.
"""

from __future__ import annotations

import json
import os
import time
from typing import Optional

MARKER = "archived.json"


def archived_at(session_dir: str) -> Optional[float]:
    """When the session was archived, or None when it is not archived."""
    try:
        with open(os.path.join(session_dir, MARKER), encoding="utf-8") as handle:
            return float(json.load(handle).get("archived_at") or 0) or None
    except (OSError, ValueError, TypeError, AttributeError):
        return None


def set_archived(session_dir: str, archived: bool) -> Optional[float]:
    """Archive or restore a session; returns the new ``archived_at``."""
    path = os.path.join(session_dir, MARKER)
    if not archived:
        try:
            os.remove(path)
        except FileNotFoundError:
            pass
        return None
    existing = archived_at(session_dir)
    if existing:
        return existing
    stamp = time.time()
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump({"archived_at": stamp}, handle)
    os.replace(tmp, path)
    return stamp
