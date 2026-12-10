"""A session's "last active" time is its last message, not the last time it was loaded or saved."""

import json
import os
import time

import pytest

from mu.session.manager import SessionManager


@pytest.fixture
def home(monkeypatch, tmp_path):
    root = tmp_path / "home"
    monkeypatch.setenv("MUCLI_HOME", str(root))
    monkeypatch.setattr("utils.config.HISTORY_DIR", str(root))
    return root


def _saved(home, name):
    with open(home / "sessions" / name / "session.json") as fh:
        return json.load(fh)


def _talk(sm, text):
    sm.history.append({"role": "user", "parts": [{"type": "text", "text": text}]})
    sm.save_history()


def test_loading_and_resaving_keep_the_time_a_new_message_moves_it(home):
    sm = SessionManager()
    sm.new_session("work", provider_name="openai", model_name="gpt")
    _talk(sm, "hello")
    first = _saved(home, "work")["last_active_at"]
    assert first > 0

    time.sleep(0.05)
    other = SessionManager()
    other.switch_session("work")  # a load, e.g. another surface opening it
    other.save_history()
    sm.save_history()
    assert _saved(home, "work")["last_active_at"] == first

    time.sleep(0.05)
    _talk(other, "next step")
    assert _saved(home, "work")["last_active_at"] > first


def test_session_saved_before_the_field_starts_from_its_file_time(home):
    folder = home / "sessions" / "old"
    folder.mkdir(parents=True)
    path = folder / "session.json"
    path.write_text(json.dumps({"history": [{"role": "user", "parts": [{"type": "text", "text": "hi"}]}]}))
    os.utime(path, (1_700_000_000, 1_700_000_000))

    sm = SessionManager()
    sm.switch_session("old")
    sm.save_history()

    # The first save keeps the old file time rather than stamping "now".
    assert _saved(home, "old")["last_active_at"] == pytest.approx(1_700_000_000)


def test_session_tree_reports_last_activity(home):
    sm = SessionManager()
    sm.new_session("work", provider_name="openai", model_name="gpt")
    _talk(sm, "hello")
    stamp = _saved(home, "work")["last_active_at"]
    os.utime(home / "sessions" / "work" / "session.json", (stamp + 500, stamp + 500))

    rows = {r["name"]: r for r in sm.get_session_tree()}
    assert rows["work"]["last_active_unix"] == pytest.approx(stamp)
