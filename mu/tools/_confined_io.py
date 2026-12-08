"""File I/O for tools, confined by the kernel to the session's roots.

``check_bounds`` decides policy (secrets, ignore rules, which roots). These
helpers perform the actual open: for every non-container session the path is
opened with ``openat2(RESOLVE_BENEATH)`` relative to the containing root, so a
symlink swapped in after the check cannot redirect the I/O outside it.
Container sessions use plain I/O: the container is the boundary.
"""

from __future__ import annotations

import os
from typing import Any, List

from mu.tools._bounds import safe_root_for, writable_root


def read_bytes(filename: str, folder_context: Any, session_type: str) -> bytes:
    confined = safe_root_for(filename, folder_context, session_type)
    if confined is None:
        with open(filename, "rb") as handle:
            return handle.read()
    root, rel = confined
    with root:
        return root.read_bytes(rel)


def read_text(filename: str, folder_context: Any, session_type: str) -> str:
    """Strict UTF-8; raises ``UnicodeDecodeError`` for binary files."""
    return read_bytes(filename, folder_context, session_type).decode("utf-8")


def write_text(filename: str, text: str, folder_context: Any, session_type: str) -> None:
    write_bytes(filename, text.encode("utf-8"), folder_context, session_type)


def write_bytes(filename: str, data: bytes, folder_context: Any, session_type: str) -> None:
    if not writable_root(filename, folder_context, session_type):
        raise PermissionError(f"Access denied: '{filename}' is in a read-only access grant")
    confined = safe_root_for(filename, folder_context, session_type)
    if confined is None:
        parent = os.path.dirname(filename)
        if parent:
            os.makedirs(parent, exist_ok=True)
        with open(filename, "wb") as handle:
            handle.write(data)
        return
    root, rel = confined
    with root:
        root.write_bytes(rel, data)


def stat(filename: str, folder_context: Any, session_type: str) -> os.stat_result:
    confined = safe_root_for(filename, folder_context, session_type)
    if confined is None:
        return os.stat(filename)
    root, rel = confined
    with root:
        return root.stat(rel)


def listdir(path: str, folder_context: Any, session_type: str) -> List[str]:
    confined = safe_root_for(path, folder_context, session_type)
    if confined is None:
        return os.listdir(path)
    root, rel = confined
    with root:
        return root.listdir(rel)


__all__ = ["listdir", "read_bytes", "read_text", "stat", "write_bytes", "write_text"]
