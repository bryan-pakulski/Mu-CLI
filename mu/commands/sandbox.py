"""/sandbox health [run]: the sandbox health snapshot in the terminal.

Same snapshot as Settings → Sandbox on the web and Android (``mu.sandbox.health``).
``/sandbox health`` shows the cached snapshot; ``/sandbox health run`` re-probes.
"""

from __future__ import annotations

from typing import Any, List, Optional

from mu.sandbox import health
from mu.ui.markup import esc
from mu.ui.theme import glyphs

from . import CommandResult, command

_SIGN = {
    health.OK: (glyphs.DONE, "wash.ink"),
    health.WARN: (glyphs.WAITING, "wash.caution"),
    health.FAIL: (glyphs.FAILED, "wash.danger"),
}
_CAP_TITLES = {"file_tools": "File tools", "bash": "Shell", "network": "Network", "ssh": "SSH"}


def summary_line(snap: health.Snapshot) -> str:
    """One sentence: what the sandbox can do, or what is off and why."""
    off = [(k, c) for k, c in snap.capabilities.items() if not c.available]
    if not off:
        return "Sandbox ready: file tools, shell, network and SSH available."
    names = ", ".join(_CAP_TITLES.get(k, k).lower() for k, _ in off)
    return f"Sandbox degraded: {names} off. {off[0][1].reason or ''}".strip()


def startup_notice(session_type: str) -> Optional[str]:
    """One line for a chat/workspace session whose sandbox has something off, else ``None``."""
    from mu.tools.capabilities import normalize_session_type

    kind = normalize_session_type(session_type)
    if kind not in ("chat", "workspace"):
        return None
    needed = ("file_tools", "bash", "network") if kind == "chat" else ("bash", "network")
    caps = health.snapshot().capabilities
    off = [k for k in needed if k in caps and not caps[k].available]
    if not off:
        return None
    names = ", ".join(_CAP_TITLES.get(k, k).lower() for k in off)
    return f"Sandboxed · {names} off: {caps[off[0]].reason or 'see /sandbox health'}. Run /sandbox health for fixes."


def render_lines(snap: health.Snapshot) -> List[str]:
    """Rich-markup lines for the snapshot (values escaped)."""
    lines = [f"[wash.heading]Sandbox[/] [wash.muted]{esc(summary_line(snap))}[/]", ""]
    for key, cap in snap.capabilities.items():
        glyph, style = _SIGN[health.OK if cap.available else health.FAIL]
        reason = "" if cap.available else f" [wash.muted]{esc(cap.reason or '')}[/]"
        lines.append(f"[{style}]{glyph}[/] {esc(_CAP_TITLES.get(key, key))}{reason}")
    lines.append("")
    for check in snap.checks:
        glyph, style = _SIGN.get(check.status, _SIGN[health.WARN])
        lines.append(f"[{style}]{glyph}[/] {esc(check.title)} [wash.muted]{esc(check.detail)}[/]")
        if check.status != health.OK and check.fix:
            lines.append(f"    [wash.hint]{esc(check.fix)}[/]")
    return lines


def _emit(session: Any, lines: List[str], allow_prompt: bool) -> None:
    if not allow_prompt:
        return
    console = getattr(getattr(session, "ui", None), "console", None)
    if console is None:
        from mu.ui.theme import get_console

        console = get_console()
    for line in lines:
        console.print(line)


_USAGE = "usage: /sandbox health [run] | /sandbox optins"


def optins_lines(workspaces: dict) -> List[str]:
    """Read-only listing of standing workspace opt-ins (edited in web Settings only)."""
    if not workspaces:
        return ["No workspace opt-ins. Add them in Settings → Sandbox on the web."]
    lines: List[str] = []
    for folder, entry in sorted(workspaces.items()):
        lines.append(f"[wash.ink]{esc(folder)}[/]")
        env = ", ".join(entry.get("env") or []) or "none"
        ro = ", ".join(entry.get("ro_paths") or []) or "none"
        lines.append(f"  env: {esc(env)}")
        lines.append(f"  read-only: {esc(ro)}")
    lines.append("Edit opt-ins in Settings → Sandbox on the web.")
    return lines


@command("/sandbox", help="Sandbox health and opt-ins: /sandbox health [run] | /sandbox optins")
def sandbox_cmd(session: Any, args: str, *, allow_prompt: bool = True) -> CommandResult:
    parts = args.split()
    if parts == ["optins"]:
        from mu.sandbox import optins

        workspaces = {folder: o.to_dict() for folder, o in optins.load_all().items()}
        _emit(session, optins_lines(workspaces), allow_prompt)
        return CommandResult(ok=True, message=f"{len(workspaces)} workspace(s) with opt-ins",
                             data={"workspaces": workspaces})
    if not parts or parts[0] != "health" or parts[1:] not in ([], ["run"]):
        _emit(session, ["Usage: /sandbox health [run] | /sandbox optins"], allow_prompt)
        return CommandResult(ok=False, message=_USAGE)
    snap = health.refresh() if parts[1:] == ["run"] else health.snapshot()
    _emit(session, render_lines(snap), allow_prompt)
    return CommandResult(ok=True, message=summary_line(snap), data=snap.to_dict())
