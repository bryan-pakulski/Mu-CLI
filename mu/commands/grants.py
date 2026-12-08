"""/grants: list and decide sandbox access grants from the terminal.

Same store and rules as the web and Android (``mu.sandbox.grants``): agents only file
requests with ``request_access``; every decision here is the operator's, and the
operator can only narrow a request (ro instead of rw, a shorter time).

    /grants                        pending and active grants
    /grants approve ID [ro|rw] [MINUTES]
    /grants deny ID
    /grants revoke ID
"""

from __future__ import annotations

from typing import Any, List

from mu.sandbox import grants
from mu.ui.markup import esc
from mu.ui.theme import glyphs

from . import CommandResult, command
from .sandbox import _emit

ACTOR = "operator:terminal"
USAGE = "usage: /grants [approve ID [ro|rw] [MINUTES] | deny ID | revoke ID]"

_SIGN = {
    grants.PENDING: (glyphs.WAITING, "wash.caution"),
    grants.ACTIVE: (glyphs.DONE, "wash.ink"),
}


def _describe(grant: grants.Grant) -> str:
    what = {"path": grant.target, "ssh": "SSH agent (config read-only)", "port": f"port {grant.target}"}
    return f"{grant.kind} {what.get(grant.kind, grant.target)}"


def render_lines(items: List[grants.Grant]) -> List[str]:
    if not items:
        return ["[wash.muted]No pending or active grants.[/]"]
    lines = []
    for grant in items:
        glyph, style = _SIGN.get(grant.status, (glyphs.FAILED, "wash.muted"))
        if grant.status == grants.ACTIVE:
            when = f"{grant.remaining() // 60} min left"
        else:
            when = f"asks {grant.seconds // 60} min"
        lines.append(
            f"[{style}]{glyph}[/] {esc(grant.id)}  {esc(_describe(grant))}  "
            f"[wash.muted]{esc(grant.mode)} · {esc(when)} · {esc(grant.scope or '')}[/]"
        )
        if grant.reason:
            lines.append(f"    [wash.muted]{esc(grant.reason)}[/]")
    return lines


def _decide(action: str, rest: List[str]) -> grants.Grant:
    gid = rest[0]
    if action == "deny":
        return grants.STORE.deny(gid, actor=ACTOR)
    if action == "revoke":
        return grants.STORE.revoke(gid, actor=ACTOR)
    mode = next((a for a in rest[1:] if a in grants.MODES), None)
    minutes = next((int(a) for a in rest[1:] if a.isdigit()), None)
    return grants.STORE.approve(gid, actor=ACTOR, mode=mode, seconds=minutes * 60 if minutes else None)


@command("/grants", help="Sandbox access grants: /grants [approve ID [ro|rw] [MIN] | deny ID | revoke ID]")
def grants_cmd(session: Any, args: str, *, allow_prompt: bool = True) -> CommandResult:
    parts = args.split()
    if not parts or parts[0] == "list":
        items = grants.STORE.list()
        _emit(session, render_lines(items), allow_prompt)
        return CommandResult(ok=True, message=f"{len(items)} grant(s)", data={"grants": [g.to_dict() for g in items]})
    action, rest = parts[0], parts[1:]
    if action not in ("approve", "deny", "revoke") or not rest:
        _emit(session, [esc(USAGE)], allow_prompt)
        return CommandResult(ok=False, message=USAGE)
    try:
        grant = _decide(action, rest)
    except (grants.GrantError, ValueError) as exc:
        _emit(session, [f"[wash.danger]{glyphs.FAILED}[/] {esc(str(exc))}"], allow_prompt)
        return CommandResult(ok=False, message=str(exc))
    _emit(session, render_lines([grant]), allow_prompt)
    return CommandResult(ok=True, message=f"{grant.id} {grant.status}", data=grant.to_dict())
