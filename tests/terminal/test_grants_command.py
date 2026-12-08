"""/grants lists sandbox access grants and lets the operator decide them in the terminal."""

import pytest

from mu.commands import dispatch
from mu.sandbox import grants


@pytest.fixture(autouse=True)
def _clean_store():
    grants.STORE.clear()
    yield
    grants.STORE.clear()


def _pending(tmp_path, mode="rw"):
    folder = tmp_path / "downloads"
    folder.mkdir(exist_ok=True)
    return grants.STORE.request("sess-t", "path", str(folder), mode=mode, seconds=1800, reason="read the report")


def test_lists_pending_and_active_grants(tmp_path):
    grant = _pending(tmp_path)
    result = dispatch(None, "/grants", allow_prompt=False)
    assert result.ok
    assert [g["id"] for g in result.data["grants"]] == [grant.id]
    assert result.data["grants"][0]["status"] == grants.PENDING


def test_approve_can_narrow_and_is_recorded_as_the_terminal_operator(tmp_path):
    grant = _pending(tmp_path)
    result = dispatch(None, f"/grants approve {grant.id} ro 5", allow_prompt=False)
    assert result.ok
    approved = grants.STORE.get(grant.id)
    assert approved.status == grants.ACTIVE
    assert approved.mode == "ro" and approved.seconds == 300
    assert approved.decided_by.startswith("operator:")


def test_approve_cannot_widen(tmp_path):
    grant = _pending(tmp_path, mode="ro")
    result = dispatch(None, f"/grants approve {grant.id} rw", allow_prompt=False)
    assert not result.ok
    assert grants.STORE.get(grant.id).status == grants.PENDING


def test_deny_and_revoke(tmp_path):
    denied = _pending(tmp_path)
    assert dispatch(None, f"/grants deny {denied.id}", allow_prompt=False).ok
    assert grants.STORE.get(denied.id).status == grants.DENIED

    active = _pending(tmp_path)
    dispatch(None, f"/grants approve {active.id}", allow_prompt=False)
    assert dispatch(None, f"/grants revoke {active.id}", allow_prompt=False).ok
    assert grants.STORE.get(active.id).status == grants.REVOKED


def test_unknown_grant_and_bad_usage_fail(tmp_path):
    assert not dispatch(None, "/grants deny nope", allow_prompt=False).ok
    result = dispatch(None, "/grants frobnicate", allow_prompt=False)
    assert not result.ok and "usage" in result.message
