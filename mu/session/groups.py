"""Session groups: folders in the session list, which can nest.

A group holds sessions (a session's threads go with it) and other groups. Groups only
organise the list; they never change what a session can do. The store also keeps the order the
person dragged sessions and threads into. It is one small JSON file beside the sessions, written
atomically.
"""

from __future__ import annotations

import json
import os
import secrets
import threading
from typing import Any, Dict, List, Optional

from utils import config as _config

MAX_NAME = 80
MAX_DEPTH = 6
MAX_ORDER = 5000
_LOCK = threading.Lock()


class GroupError(ValueError):
    """A request the store refuses; the message is shown to the person."""


def _path() -> str:
    return os.path.join(_config.HISTORY_DIR, "session_groups.json")


def _empty() -> Dict[str, Any]:
    return {"groups": [], "members": {}, "order": []}


def _read() -> Dict[str, Any]:
    try:
        with open(_path(), encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError):
        return _empty()
    groups = [g for g in data.get("groups") or [] if isinstance(g, dict) and g.get("id")]
    ids = {g["id"] for g in groups}
    for g in groups:
        if g.get("parent") not in ids:
            g["parent"] = None
    members = {str(k): v for k, v in (data.get("members") or {}).items() if v in ids}
    order = [str(n) for n in data.get("order") or [] if isinstance(n, str)]
    return {"groups": groups, "members": members, "order": order}


def _write(data: Dict[str, Any]) -> None:
    path = _path()
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = f"{path}.{os.getpid()}.{threading.get_ident()}"
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(data, handle, indent=1, sort_keys=True)
    os.replace(tmp, path)


def _name(value: Any) -> str:
    name = " ".join(str(value or "").split())
    if not name:
        raise GroupError("A group needs a name.")
    if len(name) > MAX_NAME:
        raise GroupError(f"Group names are at most {MAX_NAME} characters.")
    return name


def _group(data: Dict[str, Any], group_id: Optional[str]) -> Optional[Dict[str, Any]]:
    if group_id is None:
        return None
    for g in data["groups"]:
        if g["id"] == group_id:
            return g
    raise GroupError("That group no longer exists.")


def _depth(data: Dict[str, Any], group_id: Optional[str]) -> int:
    depth = 0
    by_id = {g["id"]: g for g in data["groups"]}
    while group_id:
        depth += 1
        group_id = by_id[group_id].get("parent")
    return depth


def _subtree_height(data: Dict[str, Any], group_id: str) -> int:
    children = [g["id"] for g in data["groups"] if g.get("parent") == group_id]
    return 1 + max((_subtree_height(data, c) for c in children), default=0)


def _check_parent(data: Dict[str, Any], group_id: Optional[str], parent: Optional[str]) -> None:
    _group(data, parent)
    walk = parent
    by_id = {g["id"]: g for g in data["groups"]}
    while walk:
        if walk == group_id:
            raise GroupError("A group can't go inside itself.")
        walk = by_id[walk].get("parent")
    height = _subtree_height(data, group_id) if group_id else 1
    if _depth(data, parent) + height > MAX_DEPTH:
        raise GroupError(f"Groups nest at most {MAX_DEPTH} deep.")


def _next_order(data: Dict[str, Any], parent: Optional[str]) -> int:
    return 1 + max((g.get("order", 0) for g in data["groups"] if g.get("parent") == parent), default=-1)


def snapshot() -> Dict[str, Any]:
    """Every group (id, name, parent, order), which group each session is in, and the session order."""
    with _LOCK:
        data = _read()
    data["groups"].sort(key=lambda g: (g.get("order", 0), g["name"].lower()))
    return data


def create(name: Any, parent: Optional[str] = None) -> Dict[str, Any]:
    with _LOCK:
        data = _read()
        _check_parent(data, None, parent)
        group = {"id": "g_" + secrets.token_hex(5), "name": _name(name), "parent": parent,
                 "order": _next_order(data, parent)}
        data["groups"].append(group)
        _write(data)
        return group


def update(group_id: str, *, name: Any = None, parent: Any = ..., order: Optional[int] = None) -> Dict[str, Any]:
    """Rename a group, move it under another (``parent=None`` is the top) or reorder it."""
    with _LOCK:
        data = _read()
        group = _group(data, group_id)
        if name is not None:
            group["name"] = _name(name)
        if parent is not ...:
            _check_parent(data, group_id, parent)
            if group.get("parent") != parent:
                group["parent"] = parent
                group["order"] = _next_order(data, parent)
        if order is not None:
            siblings = sorted((g for g in data["groups"] if g.get("parent") == group.get("parent") and g is not group),
                              key=lambda g: g.get("order", 0))
            siblings.insert(max(0, min(int(order), len(siblings))), group)
            for index, g in enumerate(siblings):
                g["order"] = index
        _write(data)
        return group


def delete(group_id: str) -> None:
    """Remove a group. What it held moves up to its parent; no session is touched."""
    with _LOCK:
        data = _read()
        group = _group(data, group_id)
        parent = group.get("parent")
        for g in data["groups"]:
            if g.get("parent") == group_id:
                g["parent"] = parent
                g["order"] = _next_order(data, parent)
        data["members"] = {s: (parent if gid == group_id else gid) for s, gid in data["members"].items()
                           if not (gid == group_id and parent is None)}
        data["groups"] = [g for g in data["groups"] if g["id"] != group_id]
        _write(data)


def assign(sessions: List[str], group_id: Optional[str]) -> None:
    """Put sessions in a group, or back at the top with ``None``."""
    with _LOCK:
        data = _read()
        _group(data, group_id)
        for session in sessions:
            if group_id is None:
                data["members"].pop(session, None)
            else:
                data["members"][session] = group_id
        _write(data)


def reorder(sessions: List[str]) -> None:
    """Set the list order of sessions and threads; names not listed sort as the list does by default."""
    names = list(dict.fromkeys(str(s) for s in sessions if str(s).strip()))
    if len(names) > MAX_ORDER:
        raise GroupError(f"At most {MAX_ORDER} sessions can be ordered.")
    with _LOCK:
        data = _read()
        data["order"] = names
        _write(data)


def forget(session: str) -> None:
    """Drop a deleted session from its group and the order."""
    with _LOCK:
        data = _read()
        gone = data["members"].pop(session, None) is not None
        if session in data["order"]:
            data["order"].remove(session)
            gone = True
        if gone:
            _write(data)


__all__ = ["GroupError", "MAX_DEPTH", "assign", "create", "delete", "forget", "reorder", "snapshot", "update"]
