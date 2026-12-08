"""``request_access``: file a request for an expiring access grant (mu/sandbox/grants.py).

The tool only asks. The operator approves, narrows or denies on a Mu surface (web,
Android, terminal). No tool can decide, so YOLO and container automation cannot
approve a grant. The tool waits a short while for the decision and reports it.
"""

from __future__ import annotations

from typing import Any

from mu.sandbox import grants
from mu.tools import tool
from mu.tools.capabilities import normalize_session_type, session_type_from_context

DEFAULT_WAIT_SECONDS = 120
MAX_WAIT_SECONDS = 600


def _error(code: str, message: str) -> dict[str, Any]:
    return {"ok": False, "error_code": code, "message": message, "data": {}}


@tool(
    name="request_access",
    description=(
        "Ask the operator for temporary access outside this session's sandbox: a host folder "
        "(kind=path, target=folder, mode=ro|rw), the SSH agent with read-only ssh config "
        "(kind=ssh; private keys are never shared) or a local port (kind=port, target=port). "
        "Every grant expires (default 15 min, max 8 h). Only the operator can approve, narrow "
        "or deny it; you cannot approve your own request. Waits up to wait_seconds for the "
        "decision, then returns the grant's status. Approved access applies to the next command."
    ),
    parameters={
        "type": "object",
        "properties": {
            "kind": {"type": "string", "enum": list(grants.KINDS)},
            "target": {"type": "string", "description": "Folder path, or port number. Ignored for ssh."},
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
    minutes = args.get("duration_minutes")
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
    wait = max(0, min(MAX_WAIT_SECONDS, int(args.get("wait_seconds", DEFAULT_WAIT_SECONDS) or 0)))
    grant = grants.STORE.wait(grant.id, wait)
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
