"""Typing while a terminal turn runs: lines become interim messages, never interrupts.

The key reader turns raw keys into lines; a submitted line is queued for the
running turn; anything still waiting when the turn ends runs as the next turn.
"""

from types import SimpleNamespace

from mu.session.interim import inbox_for
from mu.ui.interim_input import SHIFT_TAB, InterimLineEditor


def test_editor_builds_lines_from_raw_keys():
    editor = InterimLineEditor()
    assert editor.feed("also chec") == ([], 0)
    assert editor.line == "also chec"
    assert editor.feed("k the docz\x7fs\r") == (["also check the docs"], 0)
    assert editor.line == ""


def test_editor_ignores_arrows_and_counts_shift_tab_even_when_split():
    editor = InterimLineEditor()
    lines, toggles = editor.feed("ab\x1b[D\x1b")  # left arrow, then half of Shift+Tab
    assert (lines, toggles) == ([], 0)
    lines, toggles = editor.feed("[Zc\n")
    assert (lines, toggles) == (["abc"], 1)
    assert editor.feed(SHIFT_TAB * 2) == ([], 2)


def test_editor_drops_blank_lines_and_ctrl_u_clears():
    editor = InterimLineEditor()
    assert editor.feed("   \r") == ([], 0)
    assert editor.feed("wrong\x15right\n") == (["right"], 0)


def test_a_submitted_line_goes_to_the_running_turn_and_is_acknowledged():
    from mu.ui.rich_ui import RichUI

    ui = RichUI()
    printed = []
    ui.console = SimpleNamespace(print=lambda *a, **k: printed.append(str(a[0])))
    queued = []
    ui.begin_turn_input(queued.append)  # stdin is not a TTY here: no key reader, sink still set
    ui._submit_interim("also check the docs")
    assert queued == ["also check the docs"]
    assert any("queued" in line for line in printed)

    def _full(_text):
        raise ValueError("20 messages are already waiting")

    ui._interim_sink = _full
    ui._submit_interim("one more")
    assert any("Not sent: 20 messages are already waiting" in line for line in printed)
    ui.end_turn_input()
    assert ui._interim_sink is None


class _FakeUI:
    def __init__(self):
        self.delivered = []
        self.info = []

    def begin_turn_input(self, sink):
        self.sink = sink

    def end_turn_input(self):
        pass

    def interim_delivered(self, items):
        self.delivered.append([i["text"] for i in items])

    def show_info(self, text):
        self.info.append(text)


class _Session:
    """A turn that ends before its interim message could be delivered in-loop."""

    def __init__(self, ui, status="done"):
        self.ui = ui
        self.variables = {}
        self.turns = []
        self.origins = []
        self.status = status

    def send_message(self, text, *, origin="user"):
        self.turns.append(text)
        self.origins.append(origin)
        if len(self.turns) == 1:
            self.ui.sink("and the changelog")  # typed after the turn's last step
        return {"status": self.status}


def test_a_message_left_over_when_the_turn_ends_continues_the_task():
    import threading

    from mucli import run_tui_turn

    ui = _FakeUI()
    session = _Session(ui)
    result = run_tui_turn(session, ui, "fix the tests", threading.RLock())
    assert session.turns == ["fix the tests", "and the changelog"]
    assert session.origins == ["user", "interim"]
    assert ui.delivered == [["and the changelog"]]
    assert result["status"] == "done"
    assert inbox_for(session).pending() == []


def test_a_stopped_turn_hands_leftovers_back_instead_of_running_them():
    import threading

    from mucli import run_tui_turn

    ui = _FakeUI()
    session = _Session(ui, status="interrupted")
    run_tui_turn(session, ui, "fix the tests", threading.RLock())
    assert session.turns == ["fix the tests"]
    assert ui.info and "and the changelog" in ui.info[0]
