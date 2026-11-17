"""Interim messages: text the user sends while a turn is running.

The turn is not interrupted. Messages wait in the session's inbox and the agent
loop delivers them at the next safe point (``mu.agent.loop_body``): before the
next provider call, after the current tool results are in history, or at the
point the model would otherwise finish. Delivered messages become ordinary user
messages in history (marked ``interim``), so every surface renders them in place.
"""

from __future__ import annotations

import threading
import time
import uuid
from typing import Any, Dict, List, Optional

MAX_PENDING = 20
MAX_CHARS = 20_000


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


def interim_history_message(item: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "role": "user",
        "parts": [{"type": "text", "text": item["text"]}],
        "interim": True,
        "interim_id": item["id"],
        "timestamp": item["at"],
    }


def deliver_pending(session: Any) -> List[Dict[str, Any]]:
    """Move waiting messages into history as user messages; tell the UI. Returns them."""
    items = inbox_for(session).drain()
    if not items:
        return []
    history = session.session_manager.history
    for item in items:
        history.append(interim_history_message(item))
    ui = getattr(session, "ui", None)
    notify = getattr(ui, "interim_delivered", None)
    if callable(notify):
        try:
            notify(items)
        except Exception:  # noqa: BLE001 - delivery must not break the turn
            pass
    return items
