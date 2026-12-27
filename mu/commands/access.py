"""/access: what this session's sandbox can reach, and its operator-only settings.

Same data as the session Access panel on the web and Android
(``/api/sessions/{name}/access``). Settings changed here are recorded as the
terminal operator; tools can never change them.

    /access                         show reach, settings, grants and health
    /access check                   re-run the health checks
    /access network on|off          keep this session's shell offline (off)
    /access docker on|off           allow this session to ask for a Docker grant
    /access window on|off           allow this session to ask to see a window you pick
    /access limits on|off           CPU-time and file-size limits (off for long builds)
    /access unconfined on|off       run this workspace session's shell without the sandbox
    /access grant-minutes N         default length of access grants this session asks for
"""

from __future__ import annotations

from typing import Any, List

from mu.sandbox import health, session_access
from mu.ui.markup import esc
from mu.ui.theme import glyphs

from . import CommandResult, command
from .sandbox import _emit

USAGE = ("usage: /access [check | network on|off | docker on|off | window on|off | limits on|off | unconfined on|off | grant-minutes N]")
ACTOR = "operator:terminal"


def _session_name(session: Any) -> str:
    manager = getattr(session, "session_manager", None)
    return str(getattr(manager, "current_session_name", "") or "")


def render_lines(name: str, access: session_access.SessionAccess, snap: health.Snapshot) -> List[str]:
    on, off = f"[wash.ink]{glyphs.DONE}[/]", f"[wash.caution]{glyphs.FAILED}[/]"
    lines = [f"[wash.ink]Access · {esc(name or 'this session')}[/]"]
    if access.unconfined:
        lines.append(f"[wash.danger]{glyphs.FAILED} Unconfined:[/] the shell runs without the sandbox "
                     "(workspace sessions). Turn off with /access unconfined off.")
    lines.append(f"  {esc(snap.headline())}")
    for name_, cap in snap.capabilities.items():
        label = health.CAPABILITY_LABELS.get(name_, (name_, name_))[0]
        state = on if cap.available else off
        note = "" if cap.available else f" — {esc(cap.reason)}"
        lines.append(f"  {state} {esc(label)}{note}")
    lines.append(f"  network for this session: {'on' if access.network else 'off'}")
    lines.append(f"  docker grants: {'allowed' if access.docker else 'off'}")
    lines.append(f"  window sharing: {'allowed' if access.window else 'off'}")
    lines.append(f"  resource limits: {'on' if access.limits else 'off'}")
    lines.append(f"  default grant length: {access.grant_minutes} min")
    if access.env or access.ro_paths:
        lines.append(f"  extra env: {esc(', '.join(access.env) or 'none')}")
        lines.append(f"  extra read-only: {esc(', '.join(access.ro_paths) or 'none')}")
    for problem in snap.problems():
        lines.append(f"  {off} {esc(problem['title'])}: {esc(problem['detail'])}")
        if problem.get("fix"):
            lines.append(f"      fix: {esc(problem['fix'])}")
    return lines


def _toggle(value: str) -> bool:
    if value not in ("on", "off"):
        raise ValueError("expected on or off")
    return value == "on"


@command("/access", help="This session's sandbox access: /access [check | network on|off | docker on|off | window on|off | limits on|off | unconfined on|off | grant-minutes N]")
def access_cmd(session: Any, args: str, *, allow_prompt: bool = True) -> CommandResult:
    name = _session_name(session)
    parts = args.split()
    snap = health.snapshot()
    if parts == ["check"]:
        snap = health.refresh()
    elif parts:
        if not name:
            return CommandResult(ok=False, message="no active session")
        if len(parts) != 2 or parts[0] not in ("network", "docker", "window", "limits", "unconfined", "grant-minutes"):
            _emit(session, [esc(USAGE)], allow_prompt)
            return CommandResult(ok=False, message=USAGE)
        current = session_access.get(name).to_dict()
        try:
            if parts[0] == "grant-minutes":
                current["grant_minutes"] = int(parts[1])
            else:
                current[parts[0]] = _toggle(parts[1])
            session_access.set_for(name, session_access.SessionAccess(**current), actor=ACTOR)
        except (session_access.SessionAccessError, ValueError) as exc:
            _emit(session, [f"[wash.danger]{glyphs.FAILED}[/] {esc(str(exc))}"], allow_prompt)
            return CommandResult(ok=False, message=str(exc))
    access = session_access.get(name)
    _emit(session, render_lines(name, access, snap), allow_prompt)
    return CommandResult(ok=True, message=snap.headline(),
                         data={"session": name, "settings": access.to_dict(), "health": snap.to_dict()})
