"""Interim messages: text the user sends while a turn is running.

The turn is not interrupted. Messages wait in the session's inbox and the agent
loop delivers them at the next safe point (``mu.agent.loop_body``): before the
next provider call, after the current tool results are in history, or at the
point the model would otherwise finish. Delivered messages become user messages
in history (marked ``interim``), so every surface renders them in place.

Guidance steers the running task; it never replaces it. Each delivered message records
the task it steers (``steers``), and the request projection frames it with that task
(:func:`request_text`). History keeps exactly what the user typed. A message that arrives
after the turn's last delivery point starts a continuation turn (``origin="interim"``,
``interim_late``) that carries the same task.
"""

from __future__ import annotations

import threading
import time
import uuid
from typing import Any, Dict, List, Optional

MAX_PENDING = 20
MAX_CHARS = 20_000
TASK_CHARS = 2_000


class InterimInbox:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._items: List[Dict[str, Any]] = []

    def queue(self, text: str, *, source: str = "user") -> Dict[str, Any]:
        clean = str(text or "").strip()
        if not clean:
            raise ValueError("interim message is empty")
        if len(clean) > MAX_CHARS:
            raise ValueError(f"interim message is longer than {MAX_CHARS} characters")
        item = {"id": f"im-{uuid.uuid4().hex[:12]}", "text": clean, "source": source, "at": time.time()}
        with self._lock:
            if len(self._items) >= MAX_PENDING:
                raise ValueError(f"{MAX_PENDING} messages are already waiting")
            self._items.append(item)
        return dict(item)

    def adopt(self, item: Dict[str, Any]) -> bool:
        """Take a message queued elsewhere (the host, for a container worker), keeping its id."""
        clean = str(item.get("text") or "").strip()
        item_id = str(item.get("id") or "")
        if not clean or not item_id or len(clean) > MAX_CHARS:
            return False
        with self._lock:
            if any(i["id"] == item_id for i in self._items) or len(self._items) >= MAX_PENDING:
                return False
            self._items.append({
                "id": item_id, "text": clean,
                "source": str(item.get("source") or "user"), "at": float(item.get("at") or time.time()),
            })
        return True

    def pending(self) -> List[Dict[str, Any]]:
        with self._lock:
            return [dict(i) for i in self._items]

    def cancel(self, item_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            for index, item in enumerate(self._items):
                if item["id"] == item_id:
                    return self._items.pop(index)
        return None

    def drain(self) -> List[Dict[str, Any]]:
        with self._lock:
            items, self._items = self._items, []
        return items


def inbox_for(session: Any) -> InterimInbox:
    """The session's inbox, created on first use (sessions are built in many places)."""
    inbox = getattr(session, "_interim_inbox", None)
    if inbox is None:
        inbox = InterimInbox()
        session._interim_inbox = inbox
    return inbox


def drop_delivered(session: Any) -> List[str]:
    """Remove waiting messages that already joined the conversation elsewhere.

    A container turn delivers guidance inside the worker; the host keeps its copy until the
    reloaded history shows it (``interim_id``), so nothing is lost or sent twice.
    """
    delivered = {
        str(m.get("interim_id")) for m in session.session_manager.history
        if m.get("interim") and m.get("interim_id")
    }
    inbox = inbox_for(session)
    return [i["id"] for i in inbox.pending() if i["id"] in delivered and inbox.cancel(i["id"])]


def is_request_message(message: Dict[str, Any]) -> bool:
    """True for a user message that asks for something: not a tool result, not a
    harness nudge (``synthetic``) and not interim guidance on a running task."""
    if message.get("role") != "user" or message.get("synthetic") or message.get("interim"):
        return False
    parts = message.get("parts") or []
    if any(p.get("type") == "tool_result" for p in parts):
        return False
    return any(p.get("type") == "text" and str(p.get("text") or "").strip() for p in parts)


def current_task(session: Any) -> str:
    """The task guidance steers: the pinned goal, else the latest request in history."""
    goal = str((getattr(session, "variables", None) or {}).get("session_goal", "") or "").strip()
    if goal:
        return goal[:TASK_CHARS]
    history = session.session_manager.history
    for message in reversed(history):
        if is_request_message(message):
            texts = [str(p.get("text") or "") for p in message.get("parts") or [] if p.get("type") == "text"]
            return "\n".join(t for t in texts if t.strip()).strip()[:TASK_CHARS]
    return ""


def request_text(message: Dict[str, Any], text: str) -> str:
    """The text the model sees for one text part of ``message`` (request-only framing)."""
    if not message.get("interim"):
        return text
    task = str(message.get("steers") or "").strip()
    task_clause = f" The original task still stands: «{task}»." if task else ""
    if message.get("interim_late"):
        lead = (
            "[Guidance from the user that arrived as your previous turn ended."
            f"{task_clause} Apply this guidance and continue or finish that task;"
            " switch to something else only if the user explicitly says so.]"
        )
    else:
        lead = (
            "[Guidance from the user while you work."
            f"{task_clause} Take it into account and keep going with the task;"
            " stop or switch tasks only if the user explicitly says so.]"
        )
    return f"{lead}\n\n{text}"


def interim_history_message(item: Dict[str, Any], *, steers: str = "") -> Dict[str, Any]:
    return {
        "role": "user",
        "parts": [{"type": "text", "text": item["text"]}],
        "interim": True,
        "interim_id": item["id"],
        "steers": steers,
        "timestamp": item["at"],
    }


def deliver_pending(session: Any) -> List[Dict[str, Any]]:
    """Move waiting messages into history as user messages; tell the UI. Returns them."""
    items = inbox_for(session).drain()
    if not items:
        return []
    history = session.session_manager.history
    task = current_task(session)
    for item in items:
        history.append(interim_history_message(item, steers=task))
    ui = getattr(session, "ui", None)
    notify = getattr(ui, "interim_delivered", None)
    if callable(notify):
        try:
            notify(items)
        except Exception:  # noqa: BLE001 - delivery must not break the turn
            pass
    return items
