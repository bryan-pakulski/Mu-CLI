"""User-facing session discovery without durable-job execution sessions."""

from __future__ import annotations

import os
from typing import Any, Dict

from fastapi import APIRouter, Request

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
            }
            for path in paths
        ],
    }


__all__ = ["router", "list_user_sessions"]
