"""The persistent shell (mu/gui/shell.py; Mu revision 2): browsers get one shell document
and every destination becomes a keep-alive view inside it, so moving between destinations
never reloads a page. API clients and ?standalone=1 still get the standalone pages."""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[2]
GUI = ROOT / "mu" / "gui"
BROWSER = {"accept": "text/html,application/xhtml+xml,*/*;q=0.8", "sec-fetch-dest": "document"}


@pytest.fixture
def client(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    from mu.gui.app import create_app
    monkeypatch.setenv("MUCLI_HOME", str(tmp_path / "home"))
    app = create_app(args=SimpleNamespace(provider=None, model=None), build_session_fn=lambda *a, **k: None)
    return TestClient(app)


@pytest.mark.parametrize("path,nav,mode", [
    ("/", "chat", "chat"), ("/work", "work", "work"), ("/orchestration", "orchestration", "orchestration"),
    ("/containers", "environments", "environments"), ("/notes", "notes", "chat"),
    ("/trace", "insights", "insights"),
    ("/models/costs", "insights", "insights"), ("/settings", "settings", "settings"),
])
def test_browsers_get_the_shell_for_every_destination(client, path, nav, mode):
    page = client.get(path, headers=BROWSER).text
    assert '<html lang="en" data-shell-root data-mode="%s">' % mode in page
    assert '<main class="w-stage mu-views" id="w-main" tabindex="-1" data-views></main>' in page
    assert '/static/js/mu_shell.js' in page and "window.MU_DESTINATIONS = " in page
    assert 'data-nav="%s" title=' % nav in page and 'aria-current="page"' in page
    # Two watercolour layers cross-fade between modes.
    assert page.count("data-ambient-layer") == 2


def test_views_api_clients_and_standalone_get_the_page(client):
    # A view inside the shell: embed mode, no rail, no ambient wash plane.
    view = client.get("/work?embed=1", headers=BROWSER).text
    assert "<html lang=\"en\" data-embed data-mode=\"work\">" in view
    assert 'class="w-sidebar"' not in view and "data-shell-menu" not in view
    framed = client.get("/work", headers={**BROWSER, "sec-fetch-dest": "iframe"}).text
    assert "data-embed" in framed and "data-shell-root" not in framed
    # Non-browser clients and ?standalone=1 keep the standalone page with its rail.
    api = client.get("/work").text
    assert "data-shell-root" not in api and 'class="w-sidebar"' in api
    standalone = client.get("/work?standalone=1", headers=BROWSER).text
    assert "data-shell-root" not in standalone and 'class="w-sidebar"' in standalone
    # Non-destination pages never get the shell.
    assert "data-shell-root" not in client.get("/design", headers=BROWSER).text

