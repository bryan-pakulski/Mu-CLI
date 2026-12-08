"""Sandbox health (``mu.sandbox.health``) for every plane.

``GET  /api/sandbox/health``      the cached snapshot (probes on first use)
``POST /api/sandbox/health/run``  re-probe now; every client gets a ``sandbox_health`` event

The snapshot names host tools and paths but no secrets, so paired devices may read it.
Re-running only probes the host; it changes nothing.
"""

from __future__ import annotations

from fastapi import APIRouter, Request
from starlette.concurrency import run_in_threadpool

from mu.gui import csrf
from mu.sandbox import health

router = APIRouter()


@router.get("/api/sandbox/health")
async def sandbox_health():
    snap = await run_in_threadpool(health.snapshot)
    return snap.to_dict()


@router.post("/api/sandbox/health/run")
async def sandbox_health_run(request: Request):
    csrf.check_request(request)
    snap = await run_in_threadpool(health.refresh)
    return snap.to_dict()


def publish_changes(bus) -> None:
    """Push every refreshed snapshot to connected clients as ``sandbox_health``."""
    health.subscribe(lambda snap: bus.publish_threadsafe(dict(snap.to_dict(), kind="sandbox_health")))


# ---------------------------------------------------------------- standing opt-ins
# Operator-only: set in Settings, never by a tool (mu/sandbox/optins.py).


@router.get("/api/sandbox/optins")
async def sandbox_optins():
    from mu.sandbox import optins

    return {"workspaces": {folder: o.to_dict() for folder, o in optins.load_all().items()}}


@router.put("/api/sandbox/optins")
async def sandbox_optins_set(request: Request):
    from fastapi import HTTPException

    from mu.sandbox import optins

    csrf.check_request(request)
    body = await request.json()
    folder = str(body.get("folder") or "").strip()
    if not folder:
        raise HTTPException(status_code=400, detail="folder is required")
    try:
        clean = optins.set_for(
            folder,
            optins.WorkspaceOptIns(env=list(body.get("env") or []), ro_paths=list(body.get("ro_paths") or [])),
        )
    except optins.OptInError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return {"folder": folder, **clean.to_dict()}


# ---------------------------------------------------------------- access grants
# Agents only file requests (request_access). Every decision here is the operator's:
# a loopback browser or a paired device. mu/sandbox/grants.py refuses AI actors.


def _operator(request: Request) -> str:
    device = getattr(request.state, "device", None)
    name = getattr(device, "name", "") if device is not None else ""
    return f"operator:{name or 'local'}"


def _grant_or_error(call):
    from fastapi import HTTPException

    from mu.sandbox import grants

    try:
        return call().to_dict()
    except grants.GrantNotFound as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except grants.GrantConflict as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except grants.GrantError as exc:  # e.g. an approval that would widen the request
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.get("/api/sandbox/grants")
async def sandbox_grants(scope: str = "", include_ended: bool = False):
    from mu.sandbox import grants

    items = grants.STORE.list(scope or None, include_ended=include_ended)
    return {"grants": [g.to_dict() for g in items]}


@router.post("/api/sandbox/grants/{grant_id}/approve")
async def sandbox_grant_approve(grant_id: str, request: Request):
    from mu.sandbox import grants

    csrf.check_request(request)
    body = await request.json() if await request.body() else {}
    minutes = body.get("duration_minutes")
    return _grant_or_error(lambda: grants.STORE.approve(
        grant_id,
        actor=_operator(request),
        mode=body.get("mode") or None,
        seconds=int(minutes) * 60 if minutes else None,
        target=body.get("target") or None,
    ))


@router.post("/api/sandbox/grants/{grant_id}/deny")
async def sandbox_grant_deny(grant_id: str, request: Request):
    from mu.sandbox import grants

    csrf.check_request(request)
    return _grant_or_error(lambda: grants.STORE.deny(grant_id, actor=_operator(request)))


@router.post("/api/sandbox/grants/{grant_id}/revoke")
async def sandbox_grant_revoke(grant_id: str, request: Request):
    from mu.sandbox import grants

    csrf.check_request(request)
    return _grant_or_error(lambda: grants.STORE.revoke(grant_id, actor=_operator(request)))


def publish_grants(bus) -> None:
    """Push every grant change (request, decision, expiry) as ``sandbox_grant``."""
    from mu.sandbox import grants

    grants.STORE.subscribe(
        lambda event, grant: bus.publish_threadsafe(
            {"kind": "sandbox_grant", "event": event, "grant": grant.to_dict()}
        )
    )
