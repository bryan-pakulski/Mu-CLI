"""An access request asks the person through the same approval prompt as a tool call.

The prompt is what web, Android and the terminal already put in front of the user, so the
request shows where they are looking instead of only in the Access panel.
"""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from mu.sandbox import grants
from mu.tools.sandbox.handlers import request_access
from mu.ui.subagent import SubagentUI


class _Folders:
    def __init__(self, work, scope):
        self.folders = [str(work)]
        self.sandbox_home = str(work)
        self.scratch_root = None
        self.grant_scope = scope

    def is_ignored(self, _path):
        return False


class _PersonUI:
    """Stands in for WebUI / RichUI: a person answers the approval prompt."""

    asks_operator = True

    def __init__(self, answer):
        self.answer = answer
        self.asked = []

    def request_tool_approval(self, **kwargs):
        self.asked.append(kwargs)
        return self.answer


class _HeadlessUI:
    """No person behind it; it would approve everything if asked."""

    def __init__(self):
        self.asked = []

    def request_tool_approval(self, **kwargs):
        self.asked.append(kwargs)
        return {"approved": True}


@pytest.fixture()
def place(tmp_path, monkeypatch):
    monkeypatch.setenv("MUCLI_HOME", str(tmp_path / "home"))
    work = tmp_path / "project"
    work.mkdir()
    downloads = tmp_path / "Downloads"
    downloads.mkdir()
    grants.STORE.clear()
    yield _Folders(work, "sess-a"), downloads
    grants.STORE.clear()


def _ask(folders, ui, target):
    context = SimpleNamespace(folder_context=folders, variables={"session_type": "workspace"},
                              session=None, ui=ui)
    return request_access({"kind": "path", "target": str(target), "reason": "read the report",
                           "wait_seconds": 0}, context)


@pytest.mark.parametrize("answer", [{"approved": True}, ("y", None)])
def test_approving_the_prompt_grants_the_access(place, answer):
    folders, downloads = place
    ui = _PersonUI(answer)
    result = _ask(folders, ui, downloads)

    assert result["data"]["status"] == grants.ACTIVE
    assert result["error_code"] is None
    prompt = ui.asked[0]
    assert prompt["tool_name"] == "request_access"
    assert prompt["approval_policy"] == "always_human"
    assert prompt["tool_args"]["target"] == str(downloads)
    assert prompt["tool_args"]["reason"] == "read the report"


@pytest.mark.parametrize("answer", [{"approved": False}, ("n", None)])
def test_denying_the_prompt_denies_the_request(place, answer):
    folders, downloads = place
    result = _ask(folders, _PersonUI(answer), downloads)

    assert result["data"]["status"] == grants.DENIED
    assert result["error_code"] == "grant_denied"


def test_a_dismissed_prompt_leaves_the_request_for_the_access_panel(place):
    folders, downloads = place
    result = _ask(folders, _PersonUI({"approved": False, "cancelled": True}), downloads)

    assert result["data"]["status"] == grants.PENDING
    assert [g.status for g in grants.STORE.list("sess-a")] == [grants.PENDING]


def test_a_request_decided_in_the_access_panel_first_keeps_that_decision(place):
    folders, downloads = place

    class _PanelWins(_PersonUI):
        def request_tool_approval(self, **kwargs):
            pending = grants.STORE.list("sess-a")[0]
            grants.STORE.deny(pending.id, actor="operator:web")
            return {"approved": True}

    result = _ask(folders, _PanelWins(None), downloads)

    assert result["data"]["status"] == grants.DENIED


def test_surfaces_without_a_person_never_prompt(place):
    folders, downloads = place
    headless = _HeadlessUI()
    result = _ask(folders, headless, downloads)

    assert headless.asked == []
    assert result["data"]["status"] == grants.PENDING


def test_a_subagent_asks_the_person_at_its_root(place):
    folders, downloads = place
    person = _PersonUI({"approved": True})
    sub = SubagentUI(person)
    result = _ask(folders, sub, downloads)

    assert len(person.asked) == 1
    assert result["data"]["status"] == grants.ACTIVE
