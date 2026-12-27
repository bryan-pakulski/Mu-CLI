"""``request_access``: file a request for an expiring access grant (mu/sandbox/grants.py).

The tool only asks. The operator approves, narrows or denies on a Mu surface (web,
Android, terminal). When a person is at the session, the request opens the same
approval prompt as a tool call, so it shows where they are looking; the Access panel
can still decide it. No tool can decide, so YOLO and container automation cannot
approve a grant. Without a prompt, the tool waits a short while and reports.
"""

from __future__ import annotations

import time
from typing import Any

from mu.sandbox import grants
from mu.tools import tool
from mu.tools.capabilities import normalize_session_type, session_type_from_context

DEFAULT_WAIT_SECONDS = 120
MAX_WAIT_SECONDS = 600


def _error(code: str, message: str) -> dict[str, Any]:
    return {"ok": False, "error_code": code, "message": message, "data": {}}


def _ask_operator(context, grant: grants.Grant) -> grants.Grant:
    """Put the request in front of the person, through the session's approval prompt.

    Only surfaces with a person behind them (``asks_operator``) are asked; headless and
    job runs never are, so their auto-approval can't reach a grant. The answer is the
    person's decision. If the grant was decided elsewhere meanwhile, that decision stands.
    """
    ui = getattr(context, "ui", None)
    if not getattr(ui, "asks_operator", False):
        return grant
    minutes = max(1, grant.seconds // 60) if getattr(grant, "seconds", 0) else None
    shown = {"kind": grant.kind, "target": grant.target or "", "mode": grant.mode,
             "minutes": minutes, "reason": grant.reason}
    decision = ui.request_tool_approval(
        tool_name="request_access",
        tool_args={k: v for k, v in shown.items() if v not in (None, "")},
        approval_policy="always_human",
        prompt_text=f"Grant {grant.mode} access to {grant.target or grant.kind}?",
        choices=["y", "n"],
        default="n",
        grant_minutes={"value": minutes or grants.DEFAULT_SECONDS // 60,
                       "max": grants.MAX_SECONDS // 60},
    )
    seconds = None
    if isinstance(decision, dict):
        approved, answered = bool(decision.get("approved")), not decision.get("cancelled")
        if decision.get("minutes"):
            seconds = int(decision["minutes"]) * 60
    elif isinstance(decision, (tuple, list)) and decision:
        approved, answered = decision[0] in ("y", "a"), decision[0] in ("y", "a", "n", "e")
    else:
        approved, answered = False, False
    actor = "operator:prompt"
    try:
        if approved:
            return grants.STORE.approve(grant.id, actor=actor, seconds=seconds)
        if answered:
            return grants.STORE.deny(grant.id, actor=actor)
    except grants.GrantError:
        pass  # decided (or ended) elsewhere first: report that outcome
    return grants.STORE.get(grant.id) or grant


def _window_ready(grant: grants.Grant, args) -> dict[str, Any]:
    """Approval only allows a share: wait for the operator to pick and confirm the window."""
    from mu.sandbox import window_share

    wait = max(0, min(MAX_WAIT_SECONDS, int(args.get("wait_seconds", DEFAULT_WAIT_SECONDS) or 0)))
    deadline = time.monotonic() + wait
    while True:
        shared = grant.id in window_share.BROKER.live(grant.scope)
        current = grants.STORE.get(grant.id) or grant
        if shared or current.status != grants.ACTIVE or time.monotonic() >= deadline:
            break
        time.sleep(0.25)
    if current.status != grants.ACTIVE:
        return _error("grant_ended", f"The window grant is {current.status}.")
    message = ("The window is shared; use window_snapshot or window_record." if shared else
               "Approved, but the user hasn't picked a window yet. They choose it in Mu in a desktop browser.")
    return {"ok": True, "error_code": None, "message": message, "data": {**current.to_dict(), "shared": shared}}


@tool(
    name="request_access",
    description=(
        "Ask the operator for temporary access outside this session's sandbox: a host folder "
        "(kind=path, target=folder, mode=ro|rw), the SSH agent with read-only ssh config "
        "(kind=ssh; private keys are never shared), a local port (kind=port, target=port), "
        "one host on the local network (kind=host, target=host:port, e.g. a LAN git server) or "
        "the Docker engine (kind=docker; root-equivalent on the host, so ask only when the task "
        "needs containers) or one window on the user's desktop to look at and record (kind=window, "
        "target=which window you need, e.g. 'the Godot game window'; the user picks it, and you can't "
        "click or type in it). "
        "Every grant expires (default 15 min, max 8 h). Only the operator can approve, narrow "
        "or deny it; you cannot approve your own request. Waits up to wait_seconds for the "
        "decision, then returns the grant's status. Approved access applies to the next command."
    ),
    parameters={
        "type": "object",
        "properties": {
            "kind": {"type": "string", "enum": list(grants.KINDS)},
            "target": {"type": "string", "description": "Folder path, port number, host:port, or a description of the window. Ignored for ssh and docker."},
            "mode": {"type": "string", "enum": list(grants.MODES), "default": "ro",
                     "description": "Folders only: ro (default) or rw."},
            "duration_minutes": {"type": "integer", "minimum": 1, "maximum": grants.MAX_SECONDS // 60,
                                 "description": "How long the access is needed (default 15)."},
            "reason": {"type": "string", "description": "Why the access is needed; shown to the operator."},
            "wait_seconds": {"type": "integer", "minimum": 0, "maximum": MAX_WAIT_SECONDS,
                             "default": DEFAULT_WAIT_SECONDS},
        },
        "required": ["kind", "reason"],
    },
    # Filing a request changes nothing on the host; the operator's decision is the gate.
    requires_approval=False,
    execution_kind="coordination",
    preview_policy="none",
    server_policy="session_only",
    group="sandbox",
)
def request_access(args, context):
    session_type = normalize_session_type(session_type_from_context(context))
    if session_type not in ("chat", "workspace"):
        return _error("not_applicable", f"{session_type} sessions are not sandboxed; no grant is needed")
    folder_context = getattr(context, "folder_context", None)
    scope = grants.scope_of(folder_context)
    from mu.sandbox import session_access

    # No length asked for: the operator's default for this session (Access panel).
    access = session_access.get(scope or "")
    if str(args.get("kind") or "") == "ssh" and not access.ssh:
        return _error("grant_refused", "SSH is turned off for this session")
    if str(args.get("kind") or "") == "docker" and not access.docker:
        return _error("grant_refused", "Docker is turned off for this session")
    if str(args.get("kind") or "") == "window" and not access.window:
        return _error("grant_refused", "Window sharing is off for this session; the user can turn it on in Access")
    minutes = args.get("duration_minutes") or access.grant_minutes
    try:
        grant = grants.STORE.request(
            scope,
            str(args.get("kind") or ""),
            str(args.get("target") or ""),
            mode=str(args.get("mode") or "ro"),
            seconds=int(minutes) * 60 if minutes else None,
            reason=str(args.get("reason") or ""),
        )
    except (grants.GrantError, ValueError) as exc:
        return _error("grant_refused", str(exc))
    grant = _ask_operator(context, grant)
    if grant.status == grants.PENDING:
        wait = max(0, min(MAX_WAIT_SECONDS, int(args.get("wait_seconds", DEFAULT_WAIT_SECONDS) or 0)))
        grant = grants.STORE.wait(grant.id, wait)
    if grant.kind == "window" and grant.status == grants.ACTIVE:
        return _window_ready(grant, args)
    messages = {
        grants.ACTIVE: f"Granted until expiry in {grant.remaining() // 60} min; it applies to your next command.",
        grants.DENIED: "The operator denied this request.",
        grants.PENDING: "Still waiting for the operator. Check again later or continue without it.",
    }
    return {
        "ok": grant.status in (grants.ACTIVE, grants.PENDING),
        "error_code": None if grant.status != grants.DENIED else "grant_denied",
        "message": messages.get(grant.status, f"Grant is {grant.status}."),
        "data": grant.to_dict(),
    }
