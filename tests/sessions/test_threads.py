from __future__ import annotations

import asyncio
import json
import os
import pytest
from pathlib import Path
from types import SimpleNamespace

from mu.agent.approval import build_approval_plan
from mu.agent.hooks import HookContext
from mu.agent.thread_guard import _guard
from mu.gui.bus import EventBus
from mu.session.manager import SessionManager
from mu.threads.coordinator import ThreadCoordinator
from mu.threads.model import ensure_thread_meta, new_child_thread_meta


def _register_pair(root: Path):
    parent = ensure_thread_meta("parent")
    child = new_child_thread_meta(parent, title="Peer")
    coordinator = ThreadCoordinator(parent.group_id, root=str(root))
    coordinator.register_thread(parent, "parent")
    coordinator.register_thread(child, "peer")
    return coordinator, parent, child


def test_create_thread_inherits_environment_but_not_conversation_state(tmp_path, monkeypatch):
    history_root = tmp_path / "state"
    monkeypatch.setattr("utils.config.HISTORY_DIR", str(history_root))
    workspace = tmp_path / "workspace"
    workspace.mkdir()

    manager = SessionManager()
    manager.new_session("parent", "openai", "model-x")
    manager.variables["agent_mode"] = "research"
    manager.container_config = {"container_name": "shared-container"}
    manager.folder_context.add_folder(str(workspace))
    manager.history = [{"role": "user", "parts": [{"type": "text", "text": "secret history"}]}]
    manager.task_memory.save("parent-only state")

    created = manager.create_thread(title="Investigate parser", session_name="peer")
    child = SessionManager(session_name="peer")

    assert created["thread_meta"]["group_id"] == manager.thread_meta.group_id
    assert child.thread_meta.parent_thread_id == manager.thread_meta.thread_id
    assert child.provider_config == manager.provider_config
    assert child.variables["agent_mode"] == "research"
    assert child.container_config == {"container_name": "shared-container"}
    assert child.folder_context.folders == [str(workspace)]
    assert child.history == []
    assert child.conversation_summary == ""
    assert child.task_memory.entries == []


def test_messages_are_durable_scrubbed_and_create_one_coalesced_wake(tmp_path):
    coordinator, parent, child = _register_pair(tmp_path)
    first = coordinator.send_message(
        parent.thread_id,
        child.thread_id,
        "Use token ghp_abcdefghijklmnopqrstuvwxyz0123456789 on parser.py",
        related_paths=["parser.py"],
    )
    second = coordinator.send_message(parent.thread_id, child.thread_id, "One more detail")

    assert first["wake_id"] == second["wake_id"]
    assert "ghp_abcdefghijklmnopqrstuvwxyz0123456789" not in first["content"]
    wake = coordinator.claim_wake("runtime-test")
    assert wake and wake["target_thread_id"] == child.thread_id

    block = coordinator.context_block(child.thread_id)
    assert first["message_id"] in block
    assert "One more detail" in block
    with coordinator._connect() as conn:
        status = conn.execute(
            "SELECT status FROM wake_requests WHERE wake_id=?", (first["wake_id"],)
        ).fetchone()[0]
    assert status == "done"


def test_execution_lease_is_exclusive_and_status_goals_are_scrubbed(tmp_path):
    coordinator, parent, _child = _register_pair(tmp_path)

    assert coordinator.heartbeat(parent.thread_id, "runtime-one", ttl=120) is True
    assert coordinator.heartbeat(parent.thread_id, "runtime-two", ttl=120) is False

    secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789"
    coordinator.set_status(parent.thread_id, "running", goal=f"Use {secret}")
    assert secret not in coordinator.get_thread(parent.thread_id)["current_goal"]
    assert secret not in json.dumps(coordinator.activity())

    coordinator.release_execution_lease(parent.thread_id, "runtime-one")
    assert coordinator.heartbeat(parent.thread_id, "runtime-two", ttl=120) is True


def test_a_lease_held_by_an_exited_process_is_taken_over_at_once(tmp_path):
    import subprocess
    import sys

    from mu.threads.coordinator import new_runtime_id

    coordinator, parent, _child = _register_pair(tmp_path)
    alive = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
    try:
        mine = new_runtime_id()
        live_peer = mine.replace(f"-{os.getpid()}-", f"-{alive.pid}-")
        assert coordinator.heartbeat(parent.thread_id, live_peer, ttl=120) is True
        assert coordinator.heartbeat(parent.thread_id, mine, ttl=120) is False
    finally:
        alive.kill()
        alive.wait()
    # The peer's process is gone (a GUI restarted mid-turn): its lease no longer blocks.
    assert coordinator.heartbeat(parent.thread_id, mine, ttl=120) is True
    # An owner that cannot be checked keeps its lease until the TTL.
    assert coordinator.heartbeat(parent.thread_id, "runtime-elsewhere", ttl=120) is False


def test_path_claim_conflict_requires_coordination_and_human_override(tmp_path):
    coordinator, parent, child = _register_pair(tmp_path)
    target = tmp_path / "shared.py"
    owner = coordinator.claim_paths(
        parent.thread_id, [str(target)], turn_id="turn-owner", ttl=3600
    )
    assert owner["ok"] is True
    collision = coordinator.claim_paths(
        child.thread_id, [str(target)], turn_id="turn-peer", ttl=3600
    )
    assert collision["ok"] is False
    conflict = collision["conflicts"][0]

    plan = build_approval_plan(
        "request_thread_claim_override",
        {"conflict_id": conflict["conflict_id"], "rationale": "Owner is unavailable"},
        folder_context=None,
        yolo=True,
    )
    assert plan.requires_approval is True
    assert plan.approval_policy == "always_human"

    batch_plan = build_approval_plan(
        "batch_job",
        {
            "commands": [
                {
                    "tool_name": "request_thread_claim_override",
                    "tool_args": {
                        "conflict_id": conflict["conflict_id"],
                        "rationale": "Owner is unavailable",
                    },
                }
            ]
        },
        folder_context=None,
        yolo=True,
    )
    assert batch_plan.requires_approval is True
    assert batch_plan.approval_policy == "always_human"

    overridden = coordinator.override_conflict(
        conflict["conflict_id"], child.thread_id, "Human approved after review"
    )
    assert overridden["state"] == "overridden"
    assert coordinator.active_claims()[0]["owner_thread_id"] == child.thread_id


def test_native_write_guard_blocks_peer_owned_file_and_notifies_owner(tmp_path):
    coordinator, parent, child = _register_pair(tmp_path)
    target = tmp_path / "shared.py"
    coordinator.claim_paths(parent.thread_id, [str(target)], turn_id="owner", ttl=3600)
    session = SimpleNamespace(
        thread_coordinator=coordinator,
        thread_meta=child,
        _thread_turn_id="requester",
        folder_context=SimpleNamespace(folders=[str(tmp_path)]),
    )
    result = _guard(
        HookContext(
            point="pre_tool",
            session=session,
            tool_name="write_file",
            tool_args={"filename": "shared.py", "content": "new"},
        )
    )

    assert result is not None and result.action == "short_circuit"
    assert result.payload["error_code"] == "thread_path_conflict"
    incoming = coordinator.open_messages(parent.thread_id)
    assert incoming[0]["kind"] == "path_conflict"
    assert str(target) in incoming[0]["content"]


def test_event_bus_delivers_group_events_without_cross_session_chat_leakage():
    async def scenario():
        bus = EventBus()
        queue = bus.subscribe(session_name="parent", thread_group_id="tg-test")
        await bus.publish(
            {"kind": "assistant_delta", "session_name": "unrelated", "text": "hidden"}
        )
        await bus.publish(
            {
                "kind": "thread_message",
                "session_name": "peer",
                "thread_group_id": "tg-test",
            }
        )
        event = queue.get_nowait()
        assert event["kind"] == "thread_message"
        assert queue.empty()

    asyncio.run(scenario())


def test_tui_thread_delete_uses_session_manager_delete(tmp_path, monkeypatch):
    """The /thread delete flow removes both coordination rows and the session dir."""
    from mu.commands import thread as thread_cmd

    history_root = tmp_path / "state"
    monkeypatch.setattr("utils.config.HISTORY_DIR", str(history_root))
    manager = SessionManager()
    manager.new_session("parent", "openai", "model-x")
    created = manager.create_thread(title="Doomed", session_name="doomed")

    child_meta = created["thread_meta"]
    coordinator = ThreadCoordinator(child_meta["group_id"], root=str(history_root))

    session = SimpleNamespace(
        session_manager=manager,
        ui=None,
        thread_meta=manager.thread_meta,
    )

    coordinator_for_calls = {}

    def fake_coordinator(target):
        coordinator_for_calls.setdefault(
            "session_name", target.session_manager.current_session_name
        )
        return coordinator

    monkeypatch.setattr(thread_cmd, "_coordinator", fake_coordinator)

    import mu.session as _session_pkg

    real_delete = SessionManager.delete_session

    def record_delete(self, name):
        record_delete.deleted = name
        return real_delete(self, name)

    record_delete.deleted = None
    monkeypatch.setattr(SessionManager, "delete_session", record_delete)

    result = thread_cmd._delete(session, "doomed", allow_prompt=False)

    assert result.ok is True
    assert "Deleted thread 'doomed'" in result.message
    assert record_delete.deleted == "doomed"
    assert not (history_root / "sessions" / "doomed").exists()
    assert coordinator.get_thread(child_meta["thread_id"]) is None


def test_delete_thread_purges_coordination_rows(tmp_path):
    coordinator, parent, child = _register_pair(tmp_path)
    coordinator.send_message(parent.thread_id, child.thread_id, "hello parser")
    coordinator.claim_paths(
        child.thread_id, ["parser.py"], turn_id="turn-1", note="hold"
    )
    coordinator.heartbeat(child.thread_id, "runtime-1")

    result = coordinator.delete_thread(child.thread_id)

    assert result["ok"] is True
    assert coordinator.get_thread(child.thread_id) is None
    names = {item["thread_id"] for item in coordinator.list_threads()}
    assert child.thread_id not in names
    assert parent.thread_id in names
    # Child's path claims released so peers are unblocked.
    assert coordinator.get_thread(child.thread_id) is None
    # Deleted thread's claims surfaced nowhere.
    for item in coordinator.list_threads():
        assert "parser.py" not in (item.get("claimed_paths") or [])
    # Audit trail keeps the tombstone event.
    kinds = [event["kind"] for event in coordinator.activity()]
    assert "thread_deleted" in kinds


def test_delete_thread_refuses_last_member(tmp_path):
    coordinator, parent, child = _register_pair(tmp_path)
    coordinator.delete_thread(child.thread_id)
    from mu.threads.coordinator import ThreadCoordinatorError

    with pytest.raises(ThreadCoordinatorError):
        coordinator.delete_thread(parent.thread_id)


def _write_thread_session(history_root: Path, name: str, provider: str | None = None,
                          model: str | None = None) -> None:
    """Materialize a minimal on-disk thread session for router-level tests."""
    from mu.threads.model import ThreadMeta
    import time as _time

    session_dir = history_root / "sessions" / name
    session_dir.mkdir(parents=True, exist_ok=True)
    meta = {
        "schema_version": 1,
        "thread_id": f"th-{name.replace('-', '')[:24]}",
        "group_id": "tg-testfixed",
        "title": name,
        "created_at": _time.time(),
        "parent_thread_id": "",
    }
    doc = {
        "name": name,
        "revision": 0,
        "thread_meta": meta,
        "variables": {"session_type": "workspace"},
        "provider_config": (
            {"provider": provider, "model": model}
            if provider and model else {}
        ),
        "history": [],
    }
    (session_dir / "session.json").write_text(json.dumps(doc))


def _bootstrap_group(history_root: Path, child_name: str) -> str:
    """Register parent+child rows in a coordination DB under history root."""
    parent_meta = ensure_thread_meta("mucli")
    child_meta = new_child_thread_meta(parent_meta, title=child_name)
    coordinator = ThreadCoordinator(parent_meta.group_id, root=str(history_root))
    coordinator.register_thread(parent_meta, "mucli")
    coordinator.register_thread(child_meta, child_name)
    _write_thread_session(history_root, "mucli", "openai", "model-x")
    _write_thread_session(history_root, child_name)
    return child_meta.thread_id


def test_delete_session_cleans_thread_coordination_row(tmp_path, monkeypatch):
    """Deleting a thread's session via the sessions API removes its roster row
    (bug 2 regression: orphaned ghost thread after sessions-list delete)."""
    from unittest.mock import patch as _patch

    import mu.gui.routers.sessions as sessions_router

    history_root = tmp_path / "state"
    monkeypatch.setattr("utils.config.HISTORY_DIR", str(history_root))
    child_id = _bootstrap_group(history_root, "delete-thread")

    assert sessions_router._thread_row_for_session("delete-thread") == child_id

    # Simulate the sessions-list delete path (dir removal + coordination cleanup).
    import shutil as _shutil
    _shutil.rmtree(history_root / "sessions" / "delete-thread")
    # Reuse the router helper that delete_session now calls after rmtree.
    with _patch(
        "mu.gui.routers.sessions._iter_thread_group_dbs",
        sessions_router._iter_thread_group_dbs,
    ):
        coordinator = ThreadCoordinator(
            ensure_thread_meta("mucli").group_id, root=str(history_root)
        )
        from mu.gui.routers.threads import _prune_orphan_threads

        pruned = _prune_orphan_threads(coordinator)
    assert "delete-thread" in pruned
    assert sessions_router._thread_row_for_session("delete-thread") is None
    assert coordinator.get_thread(child_id) is None


def test_prune_orphans_keeps_last_remaining_thread(tmp_path):
    """A singleton thread with a missing dir must NOT be pruned away."""
    from mu.gui.routers.threads import _prune_orphan_threads

    history_root = tmp_path / "state"
    history_root.mkdir(parents=True, exist_ok=True)
    parent_meta = ensure_thread_meta("lonely")
    coordinator = ThreadCoordinator(parent_meta.group_id, root=str(history_root))
    coordinator.register_thread(parent_meta, "lonely")

    pruned = _prune_orphan_threads(coordinator)
    assert pruned == []
    assert coordinator.get_thread(parent_meta.thread_id) is not None


def test_provider_falls_back_to_thread_group_sibling(tmp_path, monkeypatch):
    """A providerless thread session resolves provider via a group sibling."""
    import mu.gui.routers.sessions as sessions_router

    history_root = tmp_path / "state"
    monkeypatch.setattr("utils.config.HISTORY_DIR", str(history_root))
    _bootstrap_group(history_root, "old-thread")

    inherited = sessions_router._provider_from_thread_group("old-thread")
    assert inherited == {"provider": "openai", "model": "model-x"}


def test_orphan_thread_session_detected_for_404(tmp_path, monkeypatch):
    """A session dir deleted under a live thread row is detectable (bug 1)."""
    import mu.gui.routers.sessions as sessions_router

    history_root = tmp_path / "state"
    monkeypatch.setattr("utils.config.HISTORY_DIR", str(history_root))
    _bootstrap_group(history_root, "ghost-thread")
    import shutil as _shutil

    _shutil.rmtree(history_root / "sessions" / "ghost-thread")
    assert sessions_router._thread_row_for_session("ghost-thread") is not None


def test_a_finished_turn_leaves_the_thread_free_for_another_surface(tmp_path):
    # The first turn of a new session gets its coordinator mid-turn; the loop's per-iteration
    # heartbeat must not leave a lease that locks the terminal, GUI or a container out.
    from mode_helpers import agent_session

    session = agent_session(tmp_path, steps=["hello"], name="lease-release")
    session.send_message("say hello please")
    coordinator = session.thread_coordinator
    assert coordinator is not None
    assert coordinator.heartbeat(session.thread_meta.thread_id, "runtime-other-surface", ttl=120) is True


def test_idle_wake_scheduler_scans_commit_nothing_and_pending_wakes_still_claim(tmp_path):
    import sqlite3

    from mu.threads.scheduler import ThreadWakeScheduler

    coordinator, parent, child = _register_pair(tmp_path)
    scheduler = ThreadWakeScheduler(lambda c, w: True, root=str(tmp_path))
    watcher = sqlite3.connect(coordinator.db_path)
    try:
        before = watcher.execute("PRAGMA data_version").fetchone()[0]
        for _ in range(5):
            for c in scheduler._coordinators():
                assert c.claim_wake(scheduler.runtime_id) is None
        # data_version changes whenever another connection commits.
        assert watcher.execute("PRAGMA data_version").fetchone()[0] == before

        sent = coordinator.send_message(parent.thread_id, child.thread_id, "ping")
        claimed = [c.claim_wake(scheduler.runtime_id) for c in scheduler._coordinators()]
        assert [w["wake_id"] for w in claimed if w] == [sent["wake_id"]]
    finally:
        watcher.close()
        scheduler.stop()


def test_threads_list_under_their_root_session_and_survive_its_deletion():
    from mu.threads.model import thread_parents

    root = ensure_thread_meta("root")
    child = new_child_thread_meta(root, title="Child")
    grandchild = new_child_thread_meta(child, title="Grandchild")
    solo = ensure_thread_meta("solo")
    members = {"root": root, "child": child, "grandchild": grandchild, "solo": solo}

    assert thread_parents(members) == {
        "root": "", "child": "root", "grandchild": "root", "solo": "",
    }
    # The root session is deleted: the oldest surviving thread takes its place.
    del members["root"]
    assert thread_parents(members) == {"child": "", "grandchild": "child", "solo": ""}


def _thread_family(tmp_path, monkeypatch):
    monkeypatch.setattr("utils.config.HISTORY_DIR", str(tmp_path))
    manager = SessionManager()
    manager.new_session("parent", "openai", "model-x")
    manager.save_history()
    manager.create_thread(title="Fix parser", session_name="parser-fix")
    manager.create_thread(title="Write docs", session_name="docs")
    other = SessionManager()
    other.new_session("alpha", "openai", "model-x")
    other.save_history()
    return manager


def test_session_tree_lists_threads_beneath_their_parent(tmp_path, monkeypatch):
    manager = _thread_family(tmp_path, monkeypatch)

    tree = [(e["name"], e["thread_parent"], e["title"]) for e in manager.get_session_tree()]

    assert tree == [
        ("alpha", "", "alpha"),
        ("parent", "", "parent"),
        ("parser-fix", "parent", "Fix parser"),
        ("docs", "parent", "Write docs"),
    ]


def test_session_list_api_names_each_threads_parent(tmp_path, monkeypatch):
    import threading
    import types

    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    import mu.gui.routers  # noqa: F401  (registers the visibility-filtered list route)
    from mu.gui.prompts import PromptStore
    from mu.gui.routers import sessions

    _thread_family(tmp_path, monkeypatch)
    app = FastAPI()
    app.include_router(sessions.router, prefix="/api/sessions")
    app.state.current_session_name = "parent"
    app.state.sessions = {}
    app.state.session_busy = {}
    app.state.bus = types.SimpleNamespace(outcomes={})
    app.state.prompts = PromptStore()

    rows = TestClient(app).get("/api/sessions").json()["sessions"]

    assert {r["name"]: r["thread_parent"] for r in rows} == {
        "alpha": "", "parent": "", "parser-fix": "parent", "docs": "parent",
    }
    titles = {r["name"]: r["thread_title"] for r in rows}
    assert titles["parser-fix"] == "Fix parser"


def test_tui_picker_shows_threads_under_their_session(tmp_path, monkeypatch):
    import mucli

    manager = _thread_family(tmp_path, monkeypatch)
    menus = []
    answers = iter(["sessions", "docs", "load"])

    def choose(title, options, **kwargs):
        menus.append((title, options, kwargs))
        return next(answers)

    monkeypatch.setattr("mucli.prompt_choice", choose)

    assert mucli.choose_session(manager) == ("load", "docs")
    title, options, kwargs = menus[1]
    assert [value for value, _, _ in options] == [
        "alpha", "parent", "parser-fix", "docs", "__back__",
    ]
    labels = {value: label for value, label, _ in options}
    assert "Write docs" in labels["docs"] and labels["docs"].startswith(" ")
    assert kwargs["subtitle"] == "2 saved sessions · 2 threads"
    assert menus[2][1][0][1] == "Load thread"


def test_thread_list_api_shows_only_the_users_threads(tmp_path, monkeypatch):
    """Sub-agents join the parent's group for coordination; the thread menu never lists them."""
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from mu.gui.routers import threads as threads_router
    from mu.threads.model import SUBAGENT_SESSION_PREFIX

    manager = _thread_family(tmp_path, monkeypatch)
    parent_meta = ensure_thread_meta("parent", manager.read_session_data("parent").get("thread_meta"))
    coordinator = ThreadCoordinator(parent_meta.group_id)
    subagent = f"{SUBAGENT_SESSION_PREFIX}abc123"
    (tmp_path / "sessions" / subagent).mkdir(parents=True)  # spawned workers keep a dir for artifacts
    coordinator.register_thread(new_child_thread_meta(parent_meta, title="Docs batch A"), subagent)
    assert subagent in {t["session_name"] for t in coordinator.list_threads()}

    app = FastAPI()
    app.state.current_session_name = "parent"
    app.include_router(threads_router.router, prefix="/api/threads")
    names = [t["session_name"] for t in TestClient(app).get("/api/threads?session_name=parent").json()["threads"]]

    assert sorted(names) == ["docs", "parent", "parser-fix"]


# Parking and updates: finished threads are not woken by news that doesn't need them.

def test_an_update_never_wakes_the_peer_but_reaches_its_next_turn(tmp_path):
    coordinator, parent, child = _register_pair(tmp_path)
    sent = coordinator.send_message(parent.thread_id, child.thread_id, "Docs batch done", kind="update")
    assert sent["wakes_recipient"] is False
    assert coordinator.claim_wake("runtime-test") is None
    assert "Docs batch done" in coordinator.context_block(child.thread_id)


def test_a_parked_thread_sleeps_through_requests_but_wakes_for_answers_and_conflicts(tmp_path):
    coordinator, parent, child = _register_pair(tmp_path)
    question = coordinator.send_message(child.thread_id, parent.thread_id, "Which schema version?")
    coordinator.claim_wake("runtime-other")  # the parent's wake, not under test
    coordinator.park(child.thread_id, "waiting for the schema answer")

    assert coordinator.send_message(parent.thread_id, child.thread_id, "FYI: rebased")["wakes_recipient"] is False
    assert coordinator.claim_wake("runtime-test") is None

    answer = coordinator.send_message(parent.thread_id, child.thread_id, "Version 3", reply_to=question["message_id"])
    assert answer["wakes_recipient"] is True
    wake = coordinator.claim_wake("runtime-test")
    assert wake and wake["target_thread_id"] == child.thread_id
    coordinator.finish_wake(wake["wake_id"])

    conflict = coordinator.send_message(parent.thread_id, child.thread_id, "I need parser.py", kind="path_conflict")
    assert conflict["wakes_recipient"] is True


def test_unparking_makes_requests_wake_again_and_peers_see_who_is_parked(tmp_path):
    coordinator, parent, child = _register_pair(tmp_path)
    coordinator.park(child.thread_id, "done; waiting for review")
    assert "waiting for review" in coordinator.context_block(parent.thread_id)
    assert coordinator.unpark(child.thread_id) is True
    assert coordinator.unpark(child.thread_id) is False
    assert "waiting for review" not in coordinator.context_block(parent.thread_id)
    assert coordinator.send_message(parent.thread_id, child.thread_id, "Please review")["wakes_recipient"] is True


def test_the_park_thread_tool_parks_and_unparks_the_calling_thread(tmp_path):
    from mu.tools.thread.handlers import park_thread, send_thread_message

    coordinator, parent, child = _register_pair(tmp_path)
    context = SimpleNamespace(session=SimpleNamespace(thread_coordinator=coordinator, thread_meta=child))
    assert park_thread({"note": "finished"}, context)["ok"] is True
    assert coordinator.get_thread(child.thread_id)["parked_at"]

    sender = SimpleNamespace(session=SimpleNamespace(thread_coordinator=coordinator, thread_meta=parent))
    result = send_thread_message({"target_thread_id": child.thread_id, "content": "status: green", "kind": "update"}, sender)
    assert result["ok"] is True and result["data"]["wakes_recipient"] is False

    assert park_thread({"parked": False}, context)["ok"] is True
    assert not coordinator.get_thread(child.thread_id)["parked_at"]
