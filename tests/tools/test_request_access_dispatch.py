"""request_access through the real tool registry, the way the agent calls it."""

from types import SimpleNamespace

from mu.sandbox import grants
from mu.tools import ToolExecutionContext, execute


def test_the_registered_tool_files_a_grant_request(tmp_path):
    folder = tmp_path / "logs"
    folder.mkdir()
    work = tmp_path / "work"
    work.mkdir()
    fc = SimpleNamespace(folders=[str(work)], sandbox_home=str(tmp_path / "home"), scratch_root=None,
                         grant_scope="dispatch-test", is_ignored=lambda _p: False)
    grants.STORE.clear()
    try:
        out = execute("request_access",
                      {"kind": "path", "target": str(folder), "reason": "read logs", "wait_seconds": 0},
                      ToolExecutionContext(folder_context=fc, ui=None, variables={"session_type": "workspace"}))
        assert out["ok"], out
        assert out["data"]["status"] == grants.PENDING
        assert grants.STORE.get(out["data"]["id"]) is not None
    finally:
        grants.STORE.clear()
