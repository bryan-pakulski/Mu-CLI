"""Session groups: nested folders that organise the session list (mu/session/groups.py)."""

from __future__ import annotations

from typing import Any, Dict

from fastapi import APIRouter, HTTPException, Request

from mu.gui import csrf
from mu.session import groups

router = APIRouter()


def _refuse(error: groups.GroupError):
    raise HTTPException(status_code=400, detail=str(error))


@router.get("/api/session-groups")
async def list_groups() -> Dict[str, Any]:
    return groups.snapshot()


@router.post("/api/session-groups")
async def create_group(request: Request, payload: Dict[str, Any]) -> Dict[str, Any]:
    csrf.check_request(request)
    try:
        group = groups.create(payload.get("name"), payload.get("parent") or None)
        if payload.get("sessions"):
            groups.assign([str(s) for s in payload["sessions"]], group["id"])
    except groups.GroupError as error:
        _refuse(error)
    return {"group": group, **groups.snapshot()}


@router.patch("/api/session-groups/{group_id}")
async def update_group(group_id: str, request: Request, payload: Dict[str, Any]) -> Dict[str, Any]:
    csrf.check_request(request)
    changes: Dict[str, Any] = {}
    if "name" in payload:
        changes["name"] = payload["name"]
    if "parent" in payload:
        changes["parent"] = payload["parent"] or None
    if "order" in payload:
        changes["order"] = int(payload["order"])
    try:
        groups.update(group_id, **changes)
    except groups.GroupError as error:
        _refuse(error)
    return groups.snapshot()


@router.delete("/api/session-groups/{group_id}")
async def delete_group(group_id: str, request: Request) -> Dict[str, Any]:
    """Delete a group; its sessions and sub-groups move up a level. No session is deleted."""
    csrf.check_request(request)
    try:
        groups.delete(group_id)
    except groups.GroupError as error:
        _refuse(error)
    return groups.snapshot()


@router.put("/api/session-groups/members")
async def move_sessions(request: Request, payload: Dict[str, Any]) -> Dict[str, Any]:
    """Put sessions in a group (``group: null`` takes them back to the top)."""
    csrf.check_request(request)
    sessions = [str(s) for s in payload.get("sessions") or [] if str(s).strip()]
    if not sessions:
        raise HTTPException(status_code=400, detail="Name at least one session.")
    try:
        groups.assign(sessions, payload.get("group") or None)
    except groups.GroupError as error:
        _refuse(error)
    return groups.snapshot()



@router.put("/api/session-groups/order")
async def order_sessions(request: Request, payload: Dict[str, Any]) -> Dict[str, Any]:
    """Save the order sessions and threads were dragged into (``sessions``: names, first to last)."""
    csrf.check_request(request)
    try:
        groups.reorder([str(s) for s in payload.get("sessions") or []])
    except groups.GroupError as error:
        _refuse(error)
    return groups.snapshot()

__all__ = ["router"]
