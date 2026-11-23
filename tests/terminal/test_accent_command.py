"""/accent recolours the terminal's accent role, persists the choice and offers every accent."""

import pytest

from mu.commands import dispatch
from mu.design import accent_choices, load_tokens, pigment
from mu.ui import theme
from mu.ui.theme import accent
from mu.ui.theme.palette import role_ansi16, role_hex


@pytest.fixture
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("MUCLI_HOME", str(tmp_path))
    accent.reset()
    yield tmp_path
    accent.reset()
    theme.refresh()


class _Session:
    ui = None


def test_automatic_keeps_the_semantic_accent(home):
    default = load_tokens()["semantic"]["accent"]
    assert role_hex("accent", "paper") == pigment("paper", default, "ink")
    result = dispatch(_Session(), "/accent")
    assert result.ok and result.data["accent"] == "auto"
    assert result.data["choices"] == ["auto", *[row["name"] for row in accent_choices()]]


def test_choosing_an_accent_recolours_and_persists(home):
    result = dispatch(_Session(), "/accent jade")
    assert result.ok and result.data["accent"] == "jade"
    assert role_hex("accent", "dusk") == pigment("dusk", "jade", "ink")
    assert role_ansi16("accent")  # still a usable 16-colour fallback
    # A new process reads the stored choice.
    accent.reset()
    assert accent.current() == "jade"
    assert (home / "terminal.json").exists()


def test_auto_clears_and_unknown_names_are_refused(home):
    dispatch(_Session(), "/accent ember")
    refused = dispatch(_Session(), "/accent volcano")
    assert not refused.ok and accent.current() == "ember"
    dispatch(_Session(), "/accent auto")
    accent.reset()
    assert accent.current() is None
    default = load_tokens()["semantic"]["accent"]
    assert role_hex("accent", "paper") == pigment("paper", default, "ink")
