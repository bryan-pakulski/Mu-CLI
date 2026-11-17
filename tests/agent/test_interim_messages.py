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
    assert "also check the README" in second
    assert second.index("tidy the repo") < second.index("also check the README")
    interim = [m for m in session.session_manager.history if m.get("interim")]
    assert [m["parts"][0]["text"] for m in interim] == ["also check the README"]
    assert inbox_for(session).pending() == []


def test_a_message_sent_while_the_model_finishes_keeps_the_turn_going(tmp_path):
    session = agent_session(tmp_path, steps=["first answer", "answer to the follow-up"])
    _queue_during_call(session, 0, "and what about tests?")

    session.send_message("summarise the change")

    assert len(session.provider.calls) == 2
    assert "and what about tests?" in _texts(session.provider.calls[1])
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
