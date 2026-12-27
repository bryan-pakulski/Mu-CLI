"""Sandbox health (``mu.sandbox.health``) for every plane.

``GET  /api/sandbox/health``      the cached snapshot (probes on first use)
``POST /api/sandbox/health/run``  re-probe now; every client gets a ``sandbox_health`` event

The snapshot names host tools and paths but no secrets, so paired devices may read it.
Re-running only probes the host; it changes nothing.
"""

from __future__ import annotations

from dataclasses import asdict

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
    """Push every refreshed snapshot to connected clients as ``sandbox_health``.

    Also keeps the bus for ``session_access`` events (per-session settings changed).
    """
    global _bus
    _bus = bus
    health.subscribe(lambda snap: bus.publish_threadsafe(dict(snap.to_dict(), kind="sandbox_health")))


# ---------------------------------------------------------------- standing opt-ins
# Operator-only: set in Settings, never by a tool (mu/sandbox/optins.py).


@router.get("/api/sandbox/optins")
async def sandbox_optins():
    from mu.sandbox import optins

    return {"workspaces": {folder: o.to_dict() for folder, o in optins.load_all().items()}}


@router.get("/api/sandbox/optins/choices")
async def sandbox_optin_choices():
    """What the opt-in forms can offer: workspace folders, variable names (no values), GPUs."""
    import os

    from mu.sandbox import optins
    from utils import config

    from mu.sandbox import devices

    folders = await run_in_threadpool(optins.session_folders, os.path.join(config.HISTORY_DIR, "sessions"))
    pci = await run_in_threadpool(devices.choices)
    return {"folders": folders, "env": optins.env_name_choices(), "devices": pci}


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
            optins.WorkspaceOptIns(env=list(body.get("env") or []), ro_paths=list(body.get("ro_paths") or []),
                                   pci_devices=list(body.get("pci_devices") or [])),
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


# ---------------------------------------------------------------- window shares
# The operator's tab that holds a shared window (mu/sandbox/window_share.py). It proves
# itself with the secret from ``start``; captures arrive as the raw request body.

SHARE_SECRET_HEADER = "x-mu-share-secret"
_SHARE_STATUS = {"no_grant": 409, "already_shared": 409, "not_sharing": 409, "unknown_command": 404,
                 "whole_screen": 422, "bad_type": 415, "bad_size": 413}


def _share_call(call):
    from fastapi import HTTPException

    from mu.sandbox import window_share

    try:
        return call()
    except window_share.ShareError as exc:
        raise HTTPException(status_code=_SHARE_STATUS.get(exc.code, 422), detail=str(exc)) from exc


def _share_secret(request: Request) -> str:
    return request.headers.get(SHARE_SECRET_HEADER, "")


@router.post("/api/sandbox/windows/{grant_id}/start")
async def window_share_start(grant_id: str, request: Request):
    from mu.sandbox import window_share

    csrf.check_request(request)
    body = await request.json() if await request.body() else {}
    surface = str(body.get("surface") or "")[:20]
    return {"secret": _share_call(lambda: window_share.BROKER.start(grant_id, surface=surface))}


@router.post("/api/sandbox/windows/{grant_id}/heartbeat")
async def window_share_heartbeat(grant_id: str, request: Request):
    from mu.sandbox import window_share

    csrf.check_request(request)
    _share_call(lambda: window_share.BROKER.heartbeat(grant_id, _share_secret(request)))
    return {"ok": True}


@router.post("/api/sandbox/windows/{grant_id}/stop")
async def window_share_stop(grant_id: str, request: Request):
    from mu.sandbox import window_share

    csrf.check_request(request)
    _share_call(lambda: window_share.BROKER.stop(grant_id, _share_secret(request)))
    return {"ok": True}


@router.post("/api/sandbox/windows/{grant_id}/results/{command_id}")
async def window_share_result(grant_id: str, command_id: str, request: Request, meta: str = "", error: str = ""):
    import json

    from fastapi import HTTPException

    from mu.sandbox import window_share

    csrf.check_request(request)
    secret = _share_secret(request)
    # Check the tab holds the share before reading what may be a large body.
    _share_call(lambda: window_share.BROKER.heartbeat(grant_id, secret))
    try:
        details = json.loads(meta) if meta else {}
    except ValueError:
        details = None
    if not isinstance(details, dict):
        raise HTTPException(status_code=422, detail="meta must be a JSON object")
    data = bytearray()
    async for chunk in request.stream():
        data += chunk
        if len(data) > window_share.MAX_VIDEO_BYTES:
            raise HTTPException(status_code=413, detail="the capture is too large")
    _share_call(lambda: window_share.BROKER.resolve(
        grant_id, secret, command_id, data=bytes(data),
        mime_type=request.headers.get("content-type", ""), meta=details, error=error))
    return {"ok": True}


def publish_windows(bus) -> None:
    """Push share changes and capture commands to the tabs as ``window_share``."""
    from mu.sandbox import window_share

    window_share.BROKER.subscribe(lambda event: bus.publish_threadsafe({**event, "kind": "window_share"}))


# ---------------------------------------------------------------- per-session access
# What one session can reach, plus its operator-only settings (mu/sandbox/session_access.py).


def _session_access_view(name: str, folders: list | None = None) -> dict:
    from mu.sandbox import grants, health, optins, session_access
    from mu.sandbox.workspace import toolchain_paths

    access = session_access.get(name)
    snap = health.snapshot()
    return {
        "session": name,
        "folders": list(folders or []),
        "settings": access.to_dict(),
        "health": {"status": snap.status, "headline": snap.headline(), "problems": snap.problems(),
                   "capabilities": {k: asdict(c) for k, c in snap.capabilities.items()}},
        "toolchains": toolchain_paths(),
        "optins": {folder: o.to_dict() for folder, o in optins.load_all().items()},
        "grants": [g.to_dict() for g in grants.STORE.list(name, include_ended=False)],
    }


@router.get("/api/sessions/{name}/access")
async def session_access_get(name: str, request: Request):
    return await run_in_threadpool(_session_access_view, name, _folders_of(request, name))


def _folders_of(request: Request, name: str) -> list:
    from mu.gui.routers.sessions import _workspace_paths_for

    try:
        return _workspace_paths_for(request, name)
    except Exception:  # noqa: BLE001 — unknown session: no folders, still show its settings
        return []


@router.put("/api/sessions/{name}/access")
async def session_access_put(name: str, request: Request):
    from fastapi import HTTPException

    from mu.sandbox import grants, session_access

    csrf.check_request(request)
    body = await request.json()
    current = session_access.get(name).to_dict()
    merged = {**current, **{k: body[k] for k in current if k in body}}
    try:
        session_access.set_for(name, session_access.SessionAccess(**merged), actor=_operator(request))
    except (session_access.SessionAccessError, grants.GrantError, TypeError, ValueError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    view = await run_in_threadpool(_session_access_view, name, _folders_of(request, name))
    _publish_access(name)
    return view


@router.get("/api/sandbox/defaults")
async def session_defaults_get():
    from mu.sandbox import session_access

    return {"settings": session_access.defaults().to_dict()}


@router.put("/api/sandbox/defaults")
async def session_defaults_put(request: Request):
    from fastapi import HTTPException

    from mu.sandbox import grants, session_access

    csrf.check_request(request)
    body = await request.json()
    current = session_access.defaults().to_dict()
    merged = {**current, **{k: body[k] for k in session_access.DEFAULT_FIELDS if k in body}}
    try:
        saved = session_access.set_defaults(session_access.SessionAccess(**merged), actor=_operator(request))
    except (session_access.SessionAccessError, grants.GrantError, TypeError, ValueError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return {"settings": saved.to_dict()}


_bus = None


def _publish_access(name: str) -> None:
    if _bus is not None:
        _bus.publish_threadsafe({"kind": "session_access", "session": name})
