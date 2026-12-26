"""Cross-session Memory Ledger: persistence, scope, audit and UX contracts."""

from __future__ import annotations

import os
import subprocess
from types import SimpleNamespace

import pytest

from mu.memory.ledger import SQLiteMemoryLedger
from mu.memory.service import (
    DurableMemoryService,
    MemoryRejectedError,
    get_memory_service,
)
from mu.memory.stores import TaskMemoryStore


def _session(folder, name="session-a", provider="openai"):
    manager = SimpleNamespace(current_session_name=name, active_feature_id="")
    return SimpleNamespace(
        folder_context=SimpleNamespace(folders=[str(folder)] if folder else []),
        session_manager=manager,
        active_feature_id="",
        provider=SimpleNamespace(name=provider),
        variables={
            "durable_memory_enabled": True,
            "durable_memory_auto_capture": True,
        },
        task_memory=TaskMemoryStore(),
    )


def _git_repo(path):
    path.mkdir()
    subprocess.run(["git", "init", "-q", str(path)], check=True)
    subprocess.run(
        [
            "git",
            "-C",
            str(path),
            "remote",
            "add",
            "origin",
            "git@github.com:Example/Project.git",
        ],
        check=True,
    )
    return path


def test_memory_survives_distinct_sessions_in_same_repository(tmp_path):
    repo = _git_repo(tmp_path / "repo")
    service = DurableMemoryService(SQLiteMemoryLedger(tmp_path / "memory.db"))
    first = _session(repo, "first")
    second = _session(repo, "second")

    item, created = service.remember(
        first,
        "Tests run with uv run pytest.",
        kind="procedure",
        verification="tool_verified",
    )
    receipt = service.recall(second, "How do tests run?", limit=4, budget_tokens=500)

    assert created is True
    assert item.scope_type == "repository"
    assert item.scope_key == "repository:github.com/example/project"
    assert [candidate.item.id for candidate in receipt.included] == [item.id]
    assert service.ledger.get_recall(receipt.id)["session_name"] == "second"


def test_repository_scope_prevents_cross_repo_leakage(tmp_path):
    repo_a = _git_repo(tmp_path / "a")
    repo_b = _git_repo(tmp_path / "b")
    subprocess.run(
        [
            "git",
            "-C",
            str(repo_b),
            "remote",
            "set-url",
            "origin",
            "git@github.com:Example/Other.git",
        ],
        check=True,
    )
    service = DurableMemoryService(SQLiteMemoryLedger(tmp_path / "memory.db"))
    item, _ = service.remember(
        _session(repo_a), "Deploy with make release.", kind="procedure"
    )

    receipt = service.recall(
        _session(repo_b, "other"), "How do I deploy with make?", budget_tokens=500
    )

    assert item.id not in [candidate.item.id for candidate in receipt.included]


def test_browsing_is_non_mutating_but_committed_recall_is_audited(tmp_path):
    service = DurableMemoryService(SQLiteMemoryLedger(tmp_path / "memory.db"))
    session = _session(_git_repo(tmp_path / "repo"))
    item, _ = service.remember(
        session, "Parser entry point is mucli.py.", kind="finding"
    )

    before = service.ledger.get(item.id)
    listed = service.list_for_session(session, query="Parser")
    after_browse = service.ledger.get(item.id)
    receipt = service.recall(
        session, "Where is the parser entry point?", budget_tokens=500
    )
    after_recall = service.ledger.get(item.id)

    assert listed[0].id == item.id
    assert after_browse.recall_count == before.recall_count == 0
    assert after_browse.updated_at == before.updated_at
    assert receipt.included
    assert after_recall.recall_count == 1
    assert after_recall.last_recalled_at is not None
    assert any(
        event["type"] == "recalled"
        for event in service.ledger.events(memory_id=item.id)
    )


def test_forget_purges_content_revisions_and_search_index(tmp_path):
    service = DurableMemoryService(SQLiteMemoryLedger(tmp_path / "memory.db"))
    session = _session(_git_repo(tmp_path / "repo"))
    item, _ = service.remember(session, "Use a blue deployment.", kind="decision")
    item = service.ledger.revise(item.id, {"statement": "Use a green deployment."})
    receipt = service.recall(
        session, "Which deployment should we use?", budget_tokens=500
    )
    assert receipt.included

    forgotten = service.ledger.action(item.id, "forget", actor="user")

    assert forgotten.lifecycle == "forgotten"
    assert forgotten.statement == ""
    assert service.ledger.revisions(item.id) == []
    assert service.list_for_session(session, query="deployment") == []
    assert service.ledger.events(memory_id=item.id)[0]["type"] == "forgotten"
    forgotten_receipt = service.ledger.get_recall(receipt.id)
    # Round-49 F1: receipts are COMPACT — id/version/score/token_cost only,
    # no memory body (statement etc. lives solely in the memories table).
    # The redaction invariant is preserved: the receipt references the
    # forgotten version without copying content.
    copied_memory = forgotten_receipt["included"][0]
    assert copied_memory["id"] == item.id
    assert "statement" not in str(forgotten_receipt["included"])
    assert "Use a green deployment." not in str(forgotten_receipt)


def test_secret_like_memory_is_never_persisted(tmp_path):
    service = DurableMemoryService(SQLiteMemoryLedger(tmp_path / "memory.db"))
    session = _session(_git_repo(tmp_path / "repo"))

    with pytest.raises(MemoryRejectedError):
        service.remember(session, "api_key=sk-test-secret-value", kind="finding")

    assert service.ledger.stats()["total"] == 0


def test_model_managed_task_entries_promote_without_goal_noise(tmp_path):
    service = DurableMemoryService(SQLiteMemoryLedger(tmp_path / "memory.db"))
    session = _session(_git_repo(tmp_path / "repo"))
    finding = session.task_memory.save(
        "The GUI router is registered in mu/gui/app.py.",
        tags=["architecture"],
        source="read_file",
        kind="finding",
    )
    goal = session.task_memory.save(
        "Locked session goal: implement memory",
        tags=["goal", "session-goal", "locked"],
        source="session_goal",
        kind="goal",
    )

    captured = service.capture_task_entries(session)

    assert len(captured) == 1
    assert finding.durable_id == captured[0].id
    assert goal.durable_id == ""
    assert service.ledger.stats()["total"] == 1


def test_model_save_memory_commits_without_an_approval_round_trip(tmp_path):
    import mu.tools as memory_tools
    from mu.tools.memory.handlers import manage_durable_memory, save_memory

    service = DurableMemoryService(SQLiteMemoryLedger(tmp_path / "memory.db"))
    session = _session(_git_repo(tmp_path / "model-repo"), "model-session")
    session.get_durable_memory_service = lambda: service
    context = SimpleNamespace(session=session)
    assert memory_tools.get("manage_durable_memory") is not None

    result = save_memory(
        {
            "content": "The formatter is configured in pyproject.toml.",
            "kind": "finding",
            "scope": "repository",
            "verification": "source_backed",
            "source": "pyproject.toml",
        },
        context,
    )

    assert "No approval required" in result
    assert len(session.task_memory.entries) == 1
    durable_id = session.task_memory.entries[0].durable_id
    assert service.ledger.get(durable_id).statement.endswith("pyproject.toml.")
    assert [item.id for item in session._turn_durable_writes] == [durable_id]

    managed = manage_durable_memory(
        {
            "memory_id": durable_id[:8],
            "action": "archive",
            "reason": "finding no longer applies",
        },
        context,
    )
    assert "now archived" in managed
    assert service.ledger.get(durable_id).lifecycle == "archived"


def test_exact_duplicate_reinforces_one_record_with_new_revision(tmp_path):
    service = DurableMemoryService(SQLiteMemoryLedger(tmp_path / "memory.db"))
    session = _session(_git_repo(tmp_path / "repo"))
    first, created = service.remember(session, "Use Ruff for linting.", tags=["lint"])
    second, created_again = service.remember(
        session,
        "Use Ruff for linting.",
        tags=["python"],
        source_refs=[{"type": "file", "path": "pyproject.toml"}],
    )

    assert created is True
    assert created_again is False
    assert first.id == second.id
    assert second.version == 2
    assert second.tags == ["lint", "python"]
    assert len(service.ledger.revisions(first.id)) == 2


def test_supersession_is_audited_on_both_sides(tmp_path):
    service = DurableMemoryService(SQLiteMemoryLedger(tmp_path / "memory.db"))
    session = _session(_git_repo(tmp_path / "supersede-repo"))
    old, _ = service.remember(session, "Deployments use the blue pool.")
    new, _ = service.remember(
        session,
        "Deployments use the green pool.",
        supersedes_id=old.id,
        reason="deployment policy changed",
    )

    replaced = service.ledger.get(old.id)
    assert replaced.lifecycle == "superseded"
    assert len(service.ledger.revisions(old.id)) == 2
    assert replaced.relations == [{"type": "superseded_by", "target_id": new.id}]
    assert service.ledger.graph(new.id)["edges"] == [
        {"source": new.id, "target": old.id, "type": "supersedes"}
    ]


def test_compact_id_lookup_is_scoped_and_safe_edits_reject_secrets(tmp_path):
    service = DurableMemoryService(SQLiteMemoryLedger(tmp_path / "memory.db"))
    session = _session(_git_repo(tmp_path / "repo"))
    item, _ = service.remember(session, "Use the repository formatter.")

    assert service.get_for_session(session, item.id[:8]).id == item.id
    with pytest.raises(MemoryRejectedError):
        service.revise_for_session(
            session, item.id[:8], {"statement": "password=do-not-store-this"}
        )

    unchanged = service.ledger.get(item.id)
    assert unchanged.statement == item.statement


def test_tui_memory_center_supports_compact_model_managed_workflow(tmp_path):
    from mu.commands.memory import memory_cmd, remember_cmd

    service = DurableMemoryService(SQLiteMemoryLedger(tmp_path / "memory.db"))
    session = _session(_git_repo(tmp_path / "tui-repo"), "tui")
    session.get_durable_memory_service = lambda: service
    session.ui = None

    stored = remember_cmd(
        session,
        "Use make verify --scope repository --kind procedure --pin",
        allow_prompt=False,
    )
    assert stored.ok
    memory = stored.data["memory"]
    assert memory["pinned"] is True
    assert memory["scope"]["type"] == "repository"

    listed = memory_cmd(session, "list durable", allow_prompt=False)
    assert listed.ok and listed.data["memories"][0]["id"] == memory["id"]
    shown = memory_cmd(session, f"show {memory['id'][:8]}", allow_prompt=False)
    assert shown.ok and shown.data["id"] == memory["id"]

    service.recall(session, "How should we verify?", budget_tokens=500)
    why = memory_cmd(session, "why last", allow_prompt=False)
    assert why.ok and why.data["included"]


def test_versioned_memory_api_uses_explicit_session_scope_and_etags(tmp_path):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from mu.gui.bus import EventBus
    from mu.gui.routers import memories as memories_router

    service = DurableMemoryService(SQLiteMemoryLedger(tmp_path / "memory.db"))
    repo_a = _git_repo(tmp_path / "api-a")
    repo_b = _git_repo(tmp_path / "api-b")
    subprocess.run(
        [
            "git",
            "-C",
            str(repo_b),
            "remote",
            "set-url",
            "origin",
            "git@github.com:Example/Api-Other.git",
        ],
        check=True,
    )
    session_a = _session(repo_a, "api-a")
    session_b = _session(repo_b, "api-b")
    session_a.get_durable_memory_service = lambda: service
    session_b.get_durable_memory_service = lambda: service

    app = FastAPI()
    app.state.sessions = {"api-a": session_a, "api-b": session_b}
    app.state.session_by_name = lambda name=None: app.state.sessions.get(name)
    app.state.bus = EventBus()
    app.include_router(memories_router.router, prefix="/api/v1")
    client = TestClient(app)

    created = client.post(
        "/api/v1/memories?session_name=api-a",
        json={"statement": "Use API memory receipts.", "kind": "decision"},
    )
    assert created.status_code == 200
    memory = created.json()["memory"]

    other = client.post(
        "/api/v1/memories?session_name=api-b",
        json={"statement": "This belongs to another repository."},
    )
    assert other.status_code == 200

    listed = client.get("/api/v1/memories?session_name=api-a").json()["memories"]
    assert [row["id"] for row in listed] == [memory["id"]]

    revised = client.patch(
        f"/api/v1/memories/{memory['id']}?session_name=api-a",
        headers={"If-Match": memory["etag"]},
        json={"changes": {"statement": "Use auditable API memory receipts."}},
    )
    assert revised.status_code == 200
    assert revised.json()["memory"]["version"] == 2

    missing_etag = client.patch(
        f"/api/v1/memories/{memory['id']}?session_name=api-a",
        json={"changes": {"statement": "Blind overwrite."}},
    )
    assert missing_etag.status_code == 428

    stale = client.patch(
        f"/api/v1/memories/{memory['id']}?session_name=api-a",
        headers={"If-Match": memory["etag"]},
        json={"changes": {"statement": "A stale edit must not win."}},
    )
    assert stale.status_code == 409

    events = client.get("/api/v1/memory-events?session_name=api-a").json()["events"]
    assert events
    assert {event["memory_id"] for event in events} == {memory["id"]}


def test_model_memories_hold_one_short_fact_but_user_edits_keep_the_wide_floor(tmp_path):
    # A model save is one durable fact: oversized saves, narration and failure reports are
    # refused with a reason; the person editing a memory is not held to the model's limit.
    service = DurableMemoryService(SQLiteMemoryLedger(str(tmp_path / "memory.db")))
    session = _session(tmp_path)
    for statement in (
        "x" * 601,
        "I'll start by reading the config files and then check the tests.",
        "Specialist general (sa-1a2b3c4d): Sub-agent failed after starting: busy.",
        "Sub-agent failed after starting: This thread already has an active turn.",
    ):
        with pytest.raises(MemoryRejectedError):
            service.remember(session, statement, actor="model")
    item, created = service.remember(session, "Ruff is the linter for this repo.", actor="model")
    assert created is True
    long_user_text = "Release notes: " + "y" * 1500
    user_item, _ = service.remember(session, long_user_text, actor="user")
    assert user_item.statement == long_user_text
    session.variables["durable_memory_max_chars"] = 0
    unlimited, _ = service.remember(session, "z" * 2000, actor="model")
    assert len(unlimited.statement) == 2000


def test_model_restatement_revises_the_existing_memory_instead_of_adding(tmp_path):
    # A near-copy of an active memory of the same kind and scope updates it in place (one record,
    # a new revision); a different fact, another kind, or a user-written memory stays separate.
    service = DurableMemoryService(SQLiteMemoryLedger(str(tmp_path / "memory.db")))
    session = _session(tmp_path)
    first, created = service.remember(
        session, "GUI server listens on port 30311 bound to 0.0.0.0 for paired phones.",
        kind="finding", actor="model",
    )
    merged, created_again = service.remember(
        session, "GUI server listens on port 30311 bound to 0.0.0.0 for paired phones and browsers.",
        kind="finding", actor="model",
    )
    assert created is True and created_again is False
    assert merged.id == first.id and merged.version == 2
    assert merged.statement.endswith("phones and browsers.")
    other, other_created = service.remember(
        session, "Android builds use make apk and output dist/mucli-mobile-<ver>.apk.",
        kind="finding", actor="model",
    )
    assert other_created is True and other.id != first.id
    decision, decision_created = service.remember(
        session, "GUI server listens on port 30311 bound to 0.0.0.0 for paired phones and tablets.",
        kind="decision", actor="model",
    )
    assert decision_created is True
    mine, _ = service.remember(
        session, "Use Ruff for linting the Python code in this repository today.",
        actor="user", trust_origin="user_explicit",
    )
    restated, restated_created = service.remember(
        session, "Use Ruff for linting the Python code in this repository.", actor="model",
    )
    assert restated_created is True and restated.id != mine.id
    assert len(service.ledger.list(lifecycle="active")) == 5


def test_model_memories_expire_by_kind_and_people_and_pins_are_untouched(tmp_path):
    # Handoffs expire after a week or a day after first being read; observations after 30 days
    # unused; decisions never. Pinned and person-written memories never expire. Archived, not lost.
    service = DurableMemoryService(SQLiteMemoryLedger(str(tmp_path / "memory.db")))
    session = _session(tmp_path)
    day = 86400.0

    def save(text, kind, **kw):
        return service.remember(session, text, kind=kind, actor=kw.pop("actor", "model"), **kw)[0]

    old_handoff = save("Next turn: rerun the Android jest suite after the drawer change.", "handoff")
    read_handoff = save("Next turn: rebuild the APK with versionCode 49 and install it.", "handoff")
    fresh_handoff = save("Next turn: restart the GUI server once the session is idle.", "handoff")
    old_note = save("The trace directory held forty runs on the first of December.", "observation")
    decision = save("Sub-agents have no wall-clock limit; iterations bound them.", "decision")
    pinned = save("The phone reaches the GUI over the LAN on port 30311.", "observation", pinned=True)
    mine = save("I prefer plain bullets over tables in status reports.", "observation",
                actor="user", trust_origin="user_explicit")
    now = old_handoff.created_at + 40 * day
    with service.ledger._write() as connection:
        connection.execute("UPDATE memories SET created_at=?", (now - 40 * day,))
        connection.execute("UPDATE memories SET created_at=? WHERE id=?", (now - 2 * day, read_handoff.id))
        connection.execute("UPDATE memories SET last_recalled_at=? WHERE id=?", (now - 1.5 * day, read_handoff.id))
        connection.execute("UPDATE memories SET created_at=? WHERE id=?", (now - 2 * day, fresh_handoff.id))

    expired = {item.id for item in service.expire(now=now)}
    assert expired == {old_handoff.id, read_handoff.id, old_note.id}
    for item in (fresh_handoff, decision, pinned, mine):
        assert service.ledger.get(item.id).lifecycle == "active"
    assert service.ledger.get(old_note.id).lifecycle == "archived"
    assert service.expire(now=now, handoff_days=0, observation_days=0) == []


def test_model_pins_stop_at_the_project_core_limit(tmp_path):
    # Pinned memories are a project's core, recalled every turn; the model may not grow it past
    # the limit, while unpinning frees a slot.
    from mu.tools.memory.handlers import manage_durable_memory

    service = DurableMemoryService(SQLiteMemoryLedger(tmp_path / "memory.db"))
    session = _session(_git_repo(tmp_path / "core-repo"), "core-session")
    session.get_durable_memory_service = lambda: service
    session.variables["durable_memory_core_max"] = 2
    context = SimpleNamespace(session=session)
    facts = [
        "The API server lives in services/api and uses FastAPI.",
        "Database migrations are managed with Alembic in db/migrations.",
        "Frontend builds use Vite with the config in web/vite.config.ts.",
    ]
    items = [service.remember(session, fact, kind="finding", scope="repository", actor="model")[0] for fact in facts]
    for item in items[:2]:
        manage_durable_memory({"memory_id": item.id, "action": "pin"}, context)
        assert service.ledger.get(item.id).pinned is True
    refused = manage_durable_memory({"memory_id": items[2].id, "action": "pin"}, context)
    assert refused.startswith("Not pinned")
    assert service.ledger.get(items[2].id).pinned is False
    manage_durable_memory({"memory_id": items[0].id, "action": "unpin"}, context)
    manage_durable_memory({"memory_id": items[2].id, "action": "pin"}, context)
    assert service.ledger.get(items[2].id).pinned is True


def test_memory_health_flags_match_the_expiry_rules(tmp_path):
    # Memory Center flags what expire() will act on: a handoff a day after it is read, an unused
    # observation, and memories longer than a model may write. Pinned memories never expire.
    service = DurableMemoryService(SQLiteMemoryLedger(str(tmp_path / "memory.db")))
    session = _session(tmp_path)
    handoff, _ = service.remember(session, "Resume the cache work in loop_body next turn.", kind="handoff", actor="model")
    note, _ = service.remember(session, "The nightly build runs at 02:00 on the CI runner.", kind="observation", actor="model")
    now = handoff.created_at
    health = service.health(handoff, session, now=now)
    assert health["never_used"] is True and health["oversized"] is False
    assert health["expires_at"] == handoff.created_at + 7 * 86400 and health["expiring"] is False
    assert service.health(handoff, session, now=now + 6 * 86400)["expiring"] is True
    assert service.health(note, session, now=now)["expires_at"] == note.created_at + 30 * 86400
    pinned = service.ledger.action(note.id, "pin", actor="user", expected_version=note.version)
    assert service.health(pinned, session, now=now)["expires_at"] is None
    session.variables["durable_memory_max_chars"] = 20
    assert service.health(handoff, session, now=now)["oversized"] is True
    # expire() archives exactly what health() said would expire.
    expired = service.expire(now=now + 8 * 86400)
    assert [item.id for item in expired] == [handoff.id]


def test_model_progress_logs_are_refused_but_people_may_save_them(tmp_path):
    service = DurableMemoryService(SQLiteMemoryLedger(tmp_path / "memory.db"))
    session = _session(tmp_path)
    for log in (
        "mucli codex round-16 SHIPPED: first review of mu/trace with 6 findings fixed.",
        "Increment 14 of the drawer work done; NEXT: wire the sheet.",
        "Parser rewrite (2026-08-28, commit 7b19fad): tokens now carry spans.",
    ):
        with pytest.raises(MemoryRejectedError):
            service.remember(session, log, kind="finding", actor="model")
    item, created = service.remember(
        session, "Round-16 SHIPPED with 6 findings fixed.", kind="finding", actor="user"
    )
    assert created is True and item.lifecycle == "active"
    kept, _ = service.remember(
        session, "The step 3 migration needs Postgres 15 or newer.", kind="finding", actor="model"
    )
    assert kept.lifecycle == "active"


def test_recall_prefers_a_focused_recent_fact_over_a_long_or_old_one(tmp_path):
    service = DurableMemoryService(SQLiteMemoryLedger(tmp_path / "memory.db"))
    session = _session(tmp_path)
    filler = " ".join(f"topic{i} detail{i}" for i in range(60))
    long_log, _ = service.remember(
        session, f"Android build notes: gradle release apk signing {filler}", actor="user",
        kind="finding",
    )
    focused, _ = service.remember(
        session, "Android release apk builds with gradle assembleRelease.", actor="user",
        kind="finding",
    )
    receipt = service.recall(session, "How do I build the android release apk with gradle?")
    order = [candidate.item.id for candidate in receipt.included]
    assert order.index(focused.id) < order.index(long_log.id)

    stale, _ = service.remember(
        session, "The GUI server listens on port 30311 by default.", actor="user", kind="finding"
    )
    fresh, _ = service.remember(
        session, "The GUI server listens on port 30312 by default now.", actor="user",
        kind="finding",
    )
    with service.ledger._write() as connection:
        connection.execute(
            "UPDATE memories SET updated_at=updated_at-? WHERE id=?", (200 * 86400, stale.id)
        )
    receipt = service.recall(session, "Which port does the GUI server listen on?")
    order = [candidate.item.id for candidate in receipt.included]
    assert order.index(fresh.id) < order.index(stale.id)


def test_review_flags_clutter_and_archives_it_on_request(tmp_path):
    # /memory review lists the model's own clutter with reasons; people's and pinned memories
    # are never flagged, and archiving can target one reason or specific ids.
    from mu.commands import dispatch

    service = DurableMemoryService(SQLiteMemoryLedger(tmp_path / "memory.db"))
    session = _session(_git_repo(tmp_path / "review-repo"), "review-session")
    session.get_durable_memory_service = lambda: service

    def save(text, **kw):
        kw.setdefault("actor", "maintenance")
        return service.remember(session, text, kind="finding", scope="repository", **kw)[0]

    log = save("round-16 SHIPPED (2026-08-28, commit 7b19fad); NEXT: wire the tray")
    big = save("The tray sheet " + "lists downloads with progress and retry " * 20)
    fact = save("Downloads use MediaStore on Android 10 and later")
    mine = save("round-3 SHIPPED by hand", actor="user", trust_origin="user")
    pinned = save("round-4 SHIPPED and pinned", pinned=True)

    flagged = {row["memory"].id: row["reasons"] for row in service.review(session)}
    assert "progress_log" in flagged[log.id]
    assert "oversized" in flagged[big.id]
    assert fact.id not in flagged and mine.id not in flagged and pinned.id not in flagged
    # A month on, an unused fact is stale and was never recalled.
    later = service.review(session, now=fact.created_at + 40 * 86400)
    assert {"stale", "never_used"} <= set(next(r["reasons"] for r in later if r["memory"].id == fact.id))

    shown = dispatch(session, "/memory review", allow_prompt=False)
    assert shown.ok and shown.data["counts"]["progress_log"] == 1
    archived = dispatch(session, "/memory review archive progress_log", allow_prompt=False)
    assert archived.ok
    assert service.ledger.get(log.id).lifecycle == "archived"
    assert service.ledger.get(big.id).lifecycle == "active"
    dispatch(session, f"/memory review archive {big.id[:10]}", allow_prompt=False)
    assert service.ledger.get(big.id).lifecycle == "archived"
    assert service.ledger.get(fact.id).lifecycle == "active"
    assert not dispatch(session, "/memory review archive nonsense", allow_prompt=False).ok
