import pytest

"""Interim messages: text sent while a turn runs joins it at the next safe point."""

from mu.session.interim import inbox_for

from mode_helpers import agent_session


def _texts(call):
    """Every text part the provider saw in one request, in order."""
    out = []
    for message in call["messages"]:
        parts = getattr(message, "parts", None) or (message.get("parts") if isinstance(message, dict) else []) or []
        for part in parts:
            text = getattr(part, "text", None) if not isinstance(part, dict) else part.get("text")
            if text:
                out.append(text)
    return out


def _index_of(texts, needle):
    """Position of the first text containing ``needle`` (-1 when absent)."""
    return next((i for i, t in enumerate(texts) if needle in t), -1)


def _queue_during_call(session, call_index, text):
    """Queue ``text`` while the provider is answering call number ``call_index``."""
    provider = session.provider
    original = provider.generate

    def generate(*args, **kwargs):
        if len(provider.calls) == call_index:
            inbox_for(session).queue(text)
        return original(*args, **kwargs)

    provider.generate = generate


def test_a_message_sent_during_a_tool_step_reaches_the_next_call(tmp_path):
    session = agent_session(tmp_path, steps=[[("save_scratchpad", {"content": "note"})], "all done"])
    _queue_during_call(session, 0, "also check the README")

    session.send_message("tidy the repo")

    assert len(session.provider.calls) == 2
    second = _texts(session.provider.calls[1])
    assert _index_of(second, "also check the README") >= 0
    assert _index_of(second, "tidy the repo") < _index_of(second, "also check the README")
    interim = [m for m in session.session_manager.history if m.get("interim")]
    assert [m["parts"][0]["text"] for m in interim] == ["also check the README"]
    assert inbox_for(session).pending() == []


def test_a_message_sent_while_the_model_finishes_keeps_the_turn_going(tmp_path):
    session = agent_session(tmp_path, steps=["first answer", "answer to the follow-up"])
    _queue_during_call(session, 0, "and what about tests?")

    session.send_message("summarise the change")

    assert len(session.provider.calls) == 2
    assert _index_of(_texts(session.provider.calls[1]), "and what about tests?") >= 0
    roles = [(m["role"], bool(m.get("interim"))) for m in session.session_manager.history]
    assert roles[-3:] == [("assistant", False), ("user", True), ("assistant", False)]


def test_without_interim_messages_the_turn_is_unchanged(tmp_path):
    session = agent_session(tmp_path, steps=["only answer"])
    session.send_message("hello")
    assert len(session.provider.calls) == 1
    assert not any(m.get("interim") for m in session.session_manager.history)


def test_the_inbox_cancels_and_bounds_messages():
    from types import SimpleNamespace

    import pytest

    inbox = inbox_for(SimpleNamespace())
    first = inbox.queue("one")
    inbox.queue("two")
    assert inbox.cancel(first["id"])["text"] == "one"
    assert [i["text"] for i in inbox.pending()] == ["two"]
    with pytest.raises(ValueError):
        inbox.queue("   ")


def test_guidance_is_framed_with_the_task_it_steers(tmp_path):
    session = agent_session(tmp_path, steps=[[("save_scratchpad", {"content": "note"})], "all done"])
    _queue_during_call(session, 0, "also check the README")

    session.send_message("tidy the repo and keep the tests green")

    framed = [t for t in _texts(session.provider.calls[1]) if "also check the README" in t]
    assert len(framed) == 1
    assert "tidy the repo and keep the tests green" in framed[0]
    assert "keep going with the task" in framed[0]
    interim = [m for m in session.session_manager.history if m.get("interim")]
    assert interim[0]["parts"][0]["text"] == "also check the README"


def test_late_guidance_continues_the_previous_task(tmp_path):
    session = agent_session(tmp_path, steps=["parser refactored", "switched to dataclasses"])
    session.send_message("refactor the parser module")

    session.send_message("use dataclasses for the nodes", origin="interim")

    framed = [t for t in _texts(session.provider.calls[1]) if "use dataclasses for the nodes" in t]
    assert len(framed) == 1
    assert "refactor the parser module" in framed[0]
    assert "continue or finish that task" in framed[0]
    late = session.session_manager.history[-2]
    assert late["interim"] and not late.get("synthetic")


def test_collapsing_a_turn_keeps_the_request_not_the_guidance(tmp_path):
    session = agent_session(tmp_path, steps=[[("save_scratchpad", {"content": "note"})], "all done"])
    _queue_during_call(session, 0, "also check the README")
    session.send_message("tidy the repo")

    manager = session.session_manager
    manager.compact_completed_turn()

    assert [(m["role"], m["parts"][0].get("text")) for m in manager.history[-2:]] == [
        ("user", "tidy the repo"), ("assistant", "all done"),
    ]


@pytest.mark.parametrize("interim, end", [(True, 6), (False, 4)])
def test_history_roll_never_anchors_on_guidance(tmp_path, interim, end):
    session = agent_session(tmp_path)
    manager = session.session_manager
    manager.history = [
        {"role": "user", "parts": [{"type": "text", "text": "first request"}]},
        {"role": "assistant", "parts": [{"type": "text", "text": "first answer"}]},
        {"role": "user", "parts": [{"type": "text", "text": "build the feature"}]},
        {"role": "assistant", "parts": [{"type": "text", "text": "working"}]},
        {"role": "user", "parts": [{"type": "text", "text": "use sqlite"}], "interim": interim},
        {"role": "assistant", "parts": [{"type": "text", "text": "done"}]},
        {"role": "user", "parts": [{"type": "text", "text": "next request"}]},
        {"role": "assistant", "parts": [{"type": "text", "text": "ok"}]},
    ]
    manager.summary_anchor = 0

    # keep_recent=4 lands on the guidance; a real request there would be the
    # boundary, guidance is not, so the roll moves on to the next request.
    planned_end, _entries = manager.plan_history_roll(keep_recent=4)

    assert planned_end == end
