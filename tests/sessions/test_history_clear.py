"""/history clear starts the conversation over: nothing derived from the old
conversation may keep steering the next one."""

from mu.modes.work import work_state
from mu.session.manager import SessionManager


def test_clear_drops_everything_derived_from_the_conversation(monkeypatch, tmp_path):
    home = tmp_path / "mucli-home"
    (home / "sessions").mkdir(parents=True)
    monkeypatch.setenv("MUCLI_HOME", str(home))
    monkeypatch.setattr("utils.config.HISTORY_DIR", str(home))
    sm = SessionManager()
    sm.current_session_name = "clearme"
    sm.variables["agent_mode"] = "research"

    sm.history = [{"role": "user", "content": "old ask"}]
    sm.conversation_summary = "old summary"
    sm.context_checkpoint = {"next_action": "fix the GUI that will not start"}
    sm.task_memory.save("stale finding")
    sm.turn_scratchpad.save("stale note")
    sm.variables["session_goal"] = "old goal"
    work_state(sm).add("old todo")

    sm.clear_current_history()

    reloaded = SessionManager(session_name="clearme")
    for manager in (sm, reloaded):
        assert manager.history == []
        assert manager.conversation_summary == ""
        assert manager.context_checkpoint == {}
        assert manager.task_memory.list_entries() == []
        assert manager.turn_scratchpad.list_entries() == []
        assert not manager.variables.get("session_goal")
        assert work_state(manager).list() == []
        # Session settings survive the clear.
        assert manager.variables["agent_mode"] == "research"
