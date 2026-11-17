"""Rosters register every member each time they are listed; an unchanged member is left alone."""

from __future__ import annotations

from mu.threads.coordinator import ThreadCoordinator
from mu.threads.model import ensure_thread_meta


def test_registering_an_unchanged_thread_again_changes_nothing(tmp_path):
    meta = ensure_thread_meta("alpha", {"thread_id": "th-alpha", "group_id": "tg-one", "title": "Alpha",
                                        "created_at": 1.0})
    coordinator = ThreadCoordinator("tg-one", root=str(tmp_path))
    first = coordinator.register_thread(meta, "alpha")
    events = coordinator.activity()
    again = coordinator.register_thread(meta, "alpha")
    assert again == first
    assert coordinator.activity() == events


def test_registering_a_renamed_thread_updates_its_row(tmp_path):
    coordinator = ThreadCoordinator("tg-one", root=str(tmp_path))
    meta = ensure_thread_meta("alpha", {"thread_id": "th-alpha", "group_id": "tg-one", "title": "Alpha",
                                        "created_at": 1.0})
    coordinator.register_thread(meta, "alpha")
    renamed = ensure_thread_meta("alpha", {"thread_id": "th-alpha", "group_id": "tg-one", "title": "Renamed",
                                           "created_at": 1.0})
    assert coordinator.register_thread(renamed, "alpha-2")["title"] == "Renamed"
    assert [t["session_name"] for t in coordinator.list_threads()] == ["alpha-2"]
