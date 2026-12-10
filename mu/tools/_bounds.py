"""Filesystem boundary checks shared by file and shell tools.

Workspace sessions remain constrained to explicitly attached host folders and
respect their ignore rules.  Container sessions are different: the Docker
sandbox itself is the execution boundary, so tools may inspect and modify any
path that exists inside the container, including system directories and all
mounted paths.

Secret-path denial remains unconditional in every session type.  Removing the
workspace boundary must never expose SSH keys, cloud credentials, provider
configuration, private key material, shell histories, or MuCLI's credential
state.
"""

from __future__ import annotations

import os
from typing import Any

from mu.security.secret_paths import CREDENTIAL_DIR_NAMES
from mu.tools.capabilities import normalize_session_type
from utils.logger import logger


def _secret_allowed(filename: str) -> bool:
    from mu.security.secret_paths import is_denied_path

    denied, reason = is_denied_path(filename)
    if denied:
        logger.warning("check_bounds: blocked secret path %r: %s", filename, reason)
        return False
    return True


def check_bounds(
    filename: str,
    folder_context: Any,
    *,
    session_type: str = "workspace",
) -> bool:
    """Return whether ``filename`` is reachable by filesystem tools.

    * Secret paths are always refused.
    * Container sessions may access the complete container filesystem.
    * Every other session is closed: only paths beneath one of its roots
      (``session_roots``) are reachable, and ignore rules apply. A session
      with no roots reaches nothing.
    """
    if not _secret_allowed(filename):
        return False

    if normalize_session_type(session_type) == "container":
        return True

    root = containing_root(filename, folder_context, session_type)
    if root is None:
        return False
    abs_path = os.path.realpath(os.path.abspath(os.path.expanduser(filename)))
    # Credential directories (.ssh, .gnupg, .aws) stay hidden wherever they sit in a root.
    if any(part in CREDENTIAL_DIR_NAMES for part in os.path.relpath(abs_path, root).split(os.sep)):
        return False
    return not folder_context.is_ignored(abs_path)


def session_roots(folder_context: Any, session_type: str) -> list[str]:
    """Return the real paths a non-container session may reach."""
    if normalize_session_type(session_type) == "container" or not folder_context:
        return []
    roots = [
        os.path.realpath(os.path.abspath(os.path.expanduser(str(folder))))
        for folder in (getattr(folder_context, "folders", None) or [])
    ]
    access = _session_access(folder_context)
    if access is not None and access.folders:
        roots = [r for r in roots if access.folder_mode(r) != "off"]
    scratch = _chat_scratch(folder_context, session_type)
    if scratch:
        roots.append(scratch)
    roots.extend(_granted_folders(folder_context))
    return roots


def _granted_folders(folder_context: Any, *, writable_only: bool = False) -> list[str]:
    """Folders the operator granted this session for now (mu/sandbox/grants.py)."""
    from mu.sandbox import grants

    return [g.target for g in grants.path_roots(folder_context)
            if not writable_only or g.mode == "rw"]


def _session_access(folder_context: Any):
    """This session's operator settings (mu/sandbox/session_access.py), or ``None``."""
    from mu.sandbox import session_access

    scope = session_access.scope_of(folder_context)
    return session_access.get(scope) if scope else None


def writable_root(filename: str, folder_context: Any, session_type: str) -> bool:
    """Whether writes to ``filename`` are allowed: its root is not read-only (a grant or
    the session's folder setting)."""
    if normalize_session_type(session_type) == "container":
        return True
    root = containing_root(filename, folder_context, session_type)
    if root is None:
        return False
    access = _session_access(folder_context)
    if access is not None and access.folder_mode(root) == "ro":
        return False
    if root in _granted_folders(folder_context) and root not in _granted_folders(
        folder_context, writable_only=True
    ):
        own = [os.path.realpath(os.path.expanduser(str(f))) for f in (folder_context.folders or [])]
        return root in own or root == _chat_scratch(folder_context, session_type)
    return True


def _chat_scratch(folder_context: Any, session_type: str) -> str | None:
    """A chat session's scratch folder, when its file tools can be confined."""
    if normalize_session_type(session_type) != "chat":
        return None
    from mu.sandbox import scratch

    return scratch.scratch_root(folder_context) if scratch.file_tools_available() else None


def containing_root(filename: str, folder_context: Any, session_type: str) -> str | None:
    """Return the session root that contains ``filename``, or ``None``."""
    abs_path = os.path.realpath(os.path.abspath(os.path.expanduser(filename)))
    for root in session_roots(folder_context, session_type):
        try:
            if os.path.commonpath([abs_path, root]) == root:
                return root
        except ValueError:
            continue
    return None


def safe_root_for(filename: str, folder_context: Any, session_type: str):
    """Return ``(SafeRoot, relative_path)`` for a confined session, else ``None``.

    Container sessions return ``None``: the container is the boundary. For
    every other session the caller must perform the I/O through the returned
    ``SafeRoot`` so the kernel (``openat2`` RESOLVE_BENEATH) enforces the
    boundary at open time, closing the gap between ``check_bounds`` and the
    open.
    """
    from mu.sandbox.safe_fs import SafeRoot

    if normalize_session_type(session_type) == "container":
        return None
    root = containing_root(filename, folder_context, session_type)
    if root is None:
        raise PermissionError(f"Access denied: '{filename}' is outside the session roots")
    quota = None
    if root == _chat_scratch(folder_context, session_type):
        from mu.sandbox.scratch import SCRATCH_QUOTA, ensure_scratch

        ensure_scratch(root)
        quota = SCRATCH_QUOTA
    # Resolve the lexical path only; symlinks are resolved by the kernel beneath the root.
    lexical = os.path.normpath(os.path.abspath(os.path.expanduser(filename)))
    lexical_root = next(
        (
            os.path.normpath(os.path.abspath(os.path.expanduser(str(folder))))
            for folder in folder_context.folders
            if os.path.realpath(os.path.abspath(os.path.expanduser(str(folder)))) == root
        ),
        root,
    )
    for base in (lexical_root, root):
        try:
            if os.path.commonpath([lexical, base]) == base:
                return SafeRoot(root, quota=quota), os.path.relpath(lexical, base)
        except ValueError:
            continue
    # The lexical path reaches the root only through a symlink outside it.
    raise PermissionError(f"Access denied: '{filename}' is outside the session roots")


def resolve_tool_path(filename: str, folder_context: Any, session_type: str = "workspace") -> str:
    """Anchor a tool-supplied path to the session's working directory.

    Relative paths must resolve against the attached workspace (or the
    container cwd), never the host process cwd: the GUI may be launched from
    any directory, which previously turned ``mu/x.py`` into a path outside the
    workspace (spurious access_denied) or, worse, a write to the wrong file.
    Absolute and ``~`` paths are returned expanded but otherwise unchanged, so
    ``check_bounds`` still decides containment, ``..`` escapes, and secrets.
    """
    text = os.path.expanduser(str(filename or ""))
    if not text or os.path.isabs(text):
        return text
    base = default_working_directory(folder_context, session_type)
    return os.path.normpath(os.path.join(base, text))


def default_working_directory(folder_context: Any, session_type: str) -> str:
    """Choose a useful cwd without turning mounts into a container boundary."""
    if normalize_session_type(session_type) == "container":
        configured = os.environ.get("MUCLI_CONTAINER_CWD", "").strip()
        if configured and os.path.isdir(configured) and _secret_allowed(configured):
            return configured
        if os.path.isdir("/workspace"):
            return "/workspace"
        return os.getcwd()
    if folder_context and folder_context.folders:
        return str(folder_context.folders[0])
    scratch = _chat_scratch(folder_context, session_type)
    if scratch:
        from mu.sandbox.scratch import ensure_scratch

        return ensure_scratch(scratch)
    return os.getcwd()


__all__ = ["check_bounds", "default_working_directory", "resolve_tool_path", "writable_root"]
