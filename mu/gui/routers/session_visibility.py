"""User-facing session discovery without durable-job execution sessions."""

from __future__ import annotations

import os
from typing import Any, Dict

from fastapi import APIRouter, HTTPException, Request

from mu.session import groups as session_groups
from mu.session.archive import archived_at, set_archived

from mu.session.visibility import is_user_visible_session
from mu.threads.model import ensure_thread_meta, thread_parents

from . import sessions as legacy
from ._session_summary import read_session_card


router = APIRouter()


def _saved_data(name: str) -> Dict[str, Any]:
    """Card fields (variables, thread_meta, ...) of a saved session; never the whole document."""
    try:
        path = os.path.join(legacy._safe_session_dir(name), "session.json")
    except Exception:  # noqa: BLE001 — an invalid name has no saved data
        return {}
    return read_session_card(path)


def _loaded_data(state, name: str) -> Dict[str, Any]:
    session = state.sessions.get(name)
    if session is None:
        return _saved_data(name)
    variables = getattr(session, "variables", None)
    return {"variables": dict(variables)} if isinstance(variables, dict) else _saved_data(name)


def _visible(state, name: str) -> bool:
    return is_user_visible_session(name, _loaded_data(state, name))


@router.get("/")
async def list_user_sessions(request: Request):
    """Return only conversations intended for the normal Sessions UI.

    Durable engineering-job sessions remain on disk and loadable by exact name
    for resume/trace purposes; they are simply excluded from discovery.
    """

    state = request.app.state
    paths = []
    metas = {}
    for path in legacy._session_dirs():
        name = os.path.basename(os.path.dirname(path))
        data = _saved_data(name)
        if is_user_visible_session(name, data):
            paths.append(path)
            metas[name] = ensure_thread_meta(name, data.get("thread_meta"))
    # Threads list under their group's root session, not as sessions.
    parents = thread_parents(metas)

    loaded = {name for name in state.sessions.keys() if _visible(state, name)}
    busy = {name for name in legacy._busy_session_names(request) if _visible(state, name)}
    awaiting = {name for name in legacy._awaiting_session_names(request) if _visible(state, name)}
    current_name = state.current_session_name
    current = current_name if current_name and _visible(state, current_name) else None
    members = session_groups.snapshot()["members"]

    return {
        "current": current,
        "active": current is not None,
        "loaded": sorted(loaded),
        "busy": sorted(busy),
        # Sessions with a pending prompt: they need the person (◆ in every client).
        "awaiting_input": sorted(awaiting),
        "sessions": [
            {
                **legacy._summarize(
                    path,
                    current=current,
                    loaded=loaded,
                    busy_names=busy,
                    awaiting_names=awaiting,
                ),
                "thread_parent": parents.get(os.path.basename(os.path.dirname(path)), ""),
                "group": members.get(os.path.basename(os.path.dirname(path))),
                "archived_at": archived_at(os.path.dirname(path)),
            }
            for path in paths
        ],
    }


def _family(name: str) -> list[str]:
    """The session and, when it heads a thread group, every thread listed beneath it."""
    metas = {}
    for path in legacy._session_dirs():
        member = os.path.basename(os.path.dirname(path))
        data = _saved_data(member)
        if is_user_visible_session(member, data):
            metas[member] = ensure_thread_meta(member, data.get("thread_meta"))
    if name not in metas:
        raise HTTPException(status_code=404, detail=f"Session '{name}' not found.")
    parents = thread_parents(metas)
    return [name] + sorted(n for n, parent in parents.items() if parent == name)


def _set_family_archived(request: Request, name: str, archived: bool) -> Dict[str, Any]:
    state = request.app.state
    names = _family(name)
    if archived:
        busy = [n for n in names if state.session_busy_for(n).is_set()]
        if busy:
            raise HTTPException(
                status_code=409,
                detail=f"'{busy[0]}' is running a turn. Stop it before archiving.",
            )
        # An archived conversation is out of the way: it leaves memory too.
        for n in names:
            if n in state.sessions:
                with state.session_lock_for(n):
                    state.unload_session(name=n)
    for n in names:
        set_archived(legacy._safe_session_dir(n), archived)
    return {"ok": True, "archived": archived, "sessions": names}


async def archive_session(name: str, request: Request):
    """Archive a session with its threads: kept on disk, listed under Archive."""
    return _set_family_archived(request, name, True)


async def unarchive_session(name: str, request: Request):
    """Bring an archived session (and its threads) back to the active list."""
    return _set_family_archived(request, name, False)


__all__ = ["router", "list_user_sessions", "archive_session", "unarchive_session"]
