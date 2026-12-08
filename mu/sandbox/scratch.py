"""The chat session scratch folder: the only host files a chat session can reach.

It lives at ``<session dir>/scratch`` and is created on first use; deleting the
session deletes it. File tools reach it through ``SafeRoot`` with
``SCRATCH_QUOTA``; ``bash`` runs in bwrap with only the scratch folder writable.
"""

from __future__ import annotations

import os
from typing import Any, Optional

from mu.sandbox.safe_fs import Quota

# 50 GiB total; no file-count or per-file limit (user decision, 2026-12-08).
SCRATCH_QUOTA = Quota(max_total_bytes=50 << 30, max_files=None, max_file_bytes=None)


def scratch_root(folder_context: Any) -> Optional[str]:
    """The session's scratch path (it may not exist yet), or ``None``."""
    path = getattr(folder_context, "scratch_root", None)
    return os.path.realpath(path) if path else None


def ensure_scratch(path: str) -> str:
    os.makedirs(path, mode=0o700, exist_ok=True)
    return path


def file_tools_available() -> bool:
    from mu.sandbox import health

    return health.capability("file_tools").available


def shell_available() -> bool:
    from mu.sandbox import health

    return health.capability("bash").available


__all__ = [
    "SCRATCH_QUOTA",
    "ensure_scratch",
    "file_tools_available",
    "scratch_root",
    "shell_available",
]
