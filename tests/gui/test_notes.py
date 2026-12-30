"""Notes (mu/notes, /api/notes): a confined Markdown/canvas corpus whose ``@[[note]]``
references attach the note to a message."""
from __future__ import annotations

import json
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from mu import notes
from mu.gui import csrf


@pytest.fixture(autouse=True)
def home(tmp_path, monkeypatch):
    monkeypatch.setattr(notes, "root", lambda: tmp_path / "notes")


@pytest.fixture
def client():
    from mu.gui.app import create_app

    app = create_app(args=SimpleNamespace(provider=None, model=None), build_session_fn=lambda *a, **k: None)
    with TestClient(app) as test_client:
        test_client.headers.update({csrf.HEADER: csrf.issue()})
        yield test_client


def test_save_link_rename_and_search(client):
    saved = client.put("/api/notes/doc", json={"id": "infra/Deploy", "content": "Ship it"}).json()
    client.put("/api/notes/doc", json={"id": "Index", "content": "See [[Deploy|how]]"})
    assert client.get("/api/notes/doc", params={"id": "Deploy"}).json()["backlinks"] == ["Index"]
    assert [n["id"] for n in client.get("/api/notes", params={"q": "ship"}).json()["notes"]] == ["infra/Deploy"]

    # A stale tab cannot overwrite a newer save.
    update = {"id": "infra/Deploy", "content": "v2", "version": saved["version"]}
    assert client.put("/api/notes/doc", json=update).status_code == 200
    update["version"] = "0"
    assert client.put("/api/notes/doc", json=update).status_code == 409

    client.post("/api/notes/rename", json={"id": "infra/Deploy", "to": "ops/Release"})
    assert client.get("/api/notes/doc", params={"id": "Index"}).json()["content"] == "See [[ops/Release|how]]"
    assert client.delete("/api/notes/doc", params={"id": "ops/Release"}).status_code == 200
    assert client.get("/api/notes/doc", params={"id": "ops/Release"}).status_code == 404


def test_changes_need_csrf_and_stay_inside_the_folder(client):
    refused = client.put("/api/notes/doc", json={"id": "a", "content": ""}, headers={csrf.HEADER: ""})
    assert refused.status_code == 403
    for bad in ("../escape", "/etc/passwd", "a/../../b", ".hidden"):
        assert client.put("/api/notes/doc", json={"id": bad, "content": "x"}).status_code == 400, bad


def test_references_attach_notes_and_mind_maps():
    notes.write("Plan", "Step one")
    notes.write("Map.canvas", json.dumps({
        "nodes": [{"id": "a", "type": "text", "text": "API"}, {"id": "b", "type": "text", "text": "DB"}],
        "edges": [{"id": "e", "fromNode": "a", "toNode": "b"}]}))
    sent = notes.expand_references("Follow @[[Plan]] and @[[Map.canvas]], not [[Plan]].")
    assert sent.startswith("Follow @[[Plan]]")
    assert "Step one" in sent and "API" in sent and "DB" in sent
    assert sent.count("<note ") == 2
    assert notes.expand_references(sent) == sent
    assert notes.expand_references("plain [[Plan]]") == "plain [[Plan]]"


def test_agents_search_read_and_draft_but_only_the_operator_approves(client):
    from types import SimpleNamespace as NS

    from mu import tools
    from mu.tools.capabilities import is_tool_allowed
    from mu.tools.descriptors import infer_contextual_tool_phases

    notes.write("infra/Deploy", "Tag the release")
    session = NS(variables={"session_type": "chat"})
    assert "notes" in infer_contextual_tool_phases(session)
    assert all(is_tool_allowed(n, "chat") for n in ("notes_search", "notes_read", "notes_draft"))

    def call(tool, **args):
        context = tools.ToolExecutionContext(folder_context=None, ui=None, variables=session.variables)
        return tools.execute(tool, args, context)

    assert "infra/Deploy" in json.dumps(call("notes_search", query="release"))
    assert "Tag the release" in json.dumps(call("notes_read", name="Deploy"))
    from mu.agent.plan_mode import WRITE_TOOLS
    assert "notes_draft" in WRITE_TOOLS  # plan mode stays read-only

    call("notes_draft", name="infra/Deploy", content="Tag, then announce", summary="add announce")
    assert notes.read("infra/Deploy")["content"] == "Tag the release"

    body = {"id": "infra/Deploy"}
    assert client.post("/api/notes/draft/approve", json=body, headers={csrf.HEADER: ""}).status_code == 403
    assert client.post("/api/notes/draft/approve", json=body).status_code == 200
    assert notes.read("infra/Deploy")["content"] == "Tag, then announce"

    # A draft written against an older version cannot overwrite the operator's edit.
    call("notes_draft", name="infra/Deploy", content="stale", summary="x")
    notes.write("infra/Deploy", "mine", version=notes.read("infra/Deploy")["version"])
    assert client.post("/api/notes/draft/approve", json=body).status_code == 409
    assert client.delete("/api/notes/draft", params=body).status_code == 200
    assert notes.read("infra/Deploy")["content"] == "mine"


def test_agents_draft_mind_maps_that_keep_the_operators_layout(client):
    from mu import tools

    def draft(content):
        context = tools.ToolExecutionContext(folder_context=None, ui=None, variables={"session_type": "chat"})
        return tools.execute("notes_draft", {"name": "Map.canvas", "content": content, "summary": "s"}, context)

    def approve():
        assert client.post("/api/notes/draft/approve", json={"id": "Map.canvas"}).status_code == 200
        data = json.loads(notes.read("Map.canvas")["content"])
        return {n["text"]: n for n in data["nodes"]}, data

    # The first thing in an empty corpus can come from an agent.
    assert draft("- App\n  - API\n  - DB")["ok"]
    cards, data = approve()
    assert len(data["edges"]) == 2
    assert cards["API"]["x"] > cards["App"]["x"] and cards["API"]["y"] != cards["DB"]["y"]

    cards["API"].update(x=999, y=555, color="4")
    notes.write("Map.canvas", json.dumps(data), version=notes.read("Map.canvas")["version"])
    draft("- App\n  - API\n  - DB\n  - Cache")
    cards, data = approve()
    assert (cards["API"]["x"], cards["API"]["y"], cards["API"]["color"]) == (999, 555, "4")
    assert len(data["edges"]) == 3
    assert "  - Cache" in notes.as_text("Map.canvas")

    assert not draft("just prose")["ok"]


def test_uploaded_media_is_served_safely(client):
    def upload(name, body, **kwargs):
        return client.put("/api/notes/media", params={"name": name}, content=body, **kwargs)

    assert upload("a.png", b"x", headers={csrf.HEADER: ""}).status_code == 403
    image = upload("../../My shot.PNG", b"png-bytes").json()
    assert "/" not in image["name"] and image["name"].endswith(".png")
    served = client.get(image["url"])
    assert served.content == b"png-bytes" and served.headers["content-type"] == "image/png"
    assert "sandbox" in served.headers["content-security-policy"]
    # Anything a browser could execute downloads instead of rendering.
    page = client.get(upload("x.html", b"<script>1</script>").json()["url"])
    assert page.headers["content-disposition"].startswith("attachment")
    assert client.get("/api/notes/media/.upload-x").status_code == 400


def test_redrafting_a_board_keeps_frames_and_media_and_renames_repoint_cards(client):
    board = {"nodes": [
        {"id": "f", "type": "group", "label": "Zone", "x": 0, "y": 0, "width": 900, "height": 600},
        {"id": "a", "type": "text", "text": "App", "x": 20, "y": 20, "width": 200, "height": 64},
        {"id": "m", "type": "file", "file": ".media/shot.png", "x": 320, "y": 20, "width": 320, "height": 180},
        {"id": "n", "type": "file", "file": "Deploy.md", "x": 320, "y": 260, "width": 300, "height": 180},
    ], "edges": [{"id": "e", "fromNode": "a", "toNode": "m"}]}
    notes.write("Deploy", "x")
    notes.write("Board.canvas", json.dumps(board, indent=2))

    notes.save_draft("Board.canvas", "- App\n  - Screens\n    - .media/shot.png\n- Deploy.md", summary="s")
    notes.approve_draft("Board.canvas")
    nodes = {n["id"]: n for n in json.loads(notes.read("Board.canvas")["content"])["nodes"]}
    assert nodes["f"] == board["nodes"][0]
    assert nodes["m"]["file"] == ".media/shot.png" and nodes["m"]["width"] == 320

    notes.rename("Deploy", "infra/Deploy")
    assert '"infra/Deploy.md"' in notes.read("Board.canvas")["content"]


def test_uploads_are_stored_once_and_only_harmless_types_show_inline(client):
    def upload(name, data):
        return client.put("/api/notes/media", params={"name": name}, content=data).json()

    first = upload("shot.png", b"png-bytes")
    assert upload("shot.png", b"png-bytes")["name"] == first["name"]
    assert client.get(first["url"]).headers["content-type"] == "image/png"
    page = client.get(upload("x.html", b"<script>alert(1)</script>")["url"])
    assert page.headers["content-type"] == "application/octet-stream"
    assert "attachment" in page.headers["content-disposition"]
    assert client.get("/api/notes/media/..%2Fsecret").status_code in (400, 404)
    assert client.put("/api/notes/media", params={"name": "a.png"}, content=b"x",
                      headers={csrf.HEADER: ""}).status_code == 403


def test_history_comments_files_and_cleanup(client):
    import io
    import os

    from mu import tools
    from mu.notes import media

    def call(tool, **args):
        context = tools.ToolExecutionContext(folder_context=None, ui=None, variables={"session_type": "chat"})
        return tools.execute(tool, args, context)

    used = media.save("shot.png", io.BytesIO(b"\x89PNG used"))
    table = media.save("data.csv", io.BytesIO(b"a,b\n1,2\n"))
    stale = media.save("old.png", io.BytesIO(b"\x89PNG stale"))
    first = f"![s](/api/notes/media/{used}) [d](/api/notes/media/{table})"
    notes.write("Page", first)
    call("notes_draft", name="Page", content=first + "\nmore", summary="Add more")
    client.post("/api/notes/draft/approve", json={"id": "Page"})

    versions = call("notes_history", name="Page")["data"]["versions"]
    assert [v["author"] for v in versions] == ["agent", "you"]
    assert "+more" in call("notes_history", name="Page", version=versions[0]["version"])["data"]["diff"]
    assert client.post("/api/notes/restore", json={"id": "Page", "version": versions[1]["version"]}).status_code == 200
    assert notes.read("Page")["content"] == first

    added = call("notes_comment", name="Page", text="Out of date?")
    assert added["ok"] and call("notes_read", name="Page")["data"]["comments"][0]["author"] == "agent"
    client.post("/api/notes/comments/resolve", json={"id": "Page", "comment": added["data"]["id"], "resolved": True})
    assert call("notes_read", name="Page")["data"]["comments"] == []
    assert not call("notes_comment", name="Missing", text="x")["ok"]

    fetched = call("notes_files", name="Page")
    assert fetched["data"]["total"] == 2 and len(fetched["artifacts"]) == 1
    assert any(f.get("text") == "a,b\n1,2\n" for f in fetched["data"]["files"])
    assert call("notes_files")["data"]["total"] == 2

    for name in (used, table, stale):
        os.utime(media.path(name), (1, 1))
    assert [f["name"] for f in client.get("/api/notes/files/unused").json()["files"]] == [stale]
    assert client.post("/api/notes/files/cleanup", json={"names": [stale, used]}).json()["removed"] == 1
    assert media.path(used).is_file()


def test_folders_nest_move_and_delete_with_their_notes(client):
    from mu import notes

    assert client.post("/api/notes/folder", json={"id": "infra/hosts"}).status_code == 200
    notes.write("infra/hosts/Web", "web")
    notes.write("Index", "see [[infra/hosts/Web]]")
    assert client.get("/api/notes").json()["folders"] == ["infra", "infra/hosts"]

    moved = client.post("/api/notes/folder/rename", json={"id": "infra", "to": "ops/infra"})
    assert moved.json()["id"] == "ops/infra"
    assert notes.read("Index")["content"] == "see [[ops/infra/hosts/Web]]"
    assert notes.list_folders() == ["ops", "ops/infra", "ops/infra/hosts"]

    notes.delete("ops/infra/hosts/Web")
    assert "ops/infra/hosts" in notes.list_folders()
    assert client.delete("/api/notes/folder?id=ops/infra/hosts").status_code == 200
    assert client.post("/api/notes/folder", json={"id": "../x"}).status_code == 400


def test_uploads_stream_to_disk_and_stop_at_the_limit(client, monkeypatch):
    from mu.notes import media

    stored = client.put("/api/notes/media?name=My%20clip.webm", content=b"x" * 3_000_000)
    assert media.path(stored.json()["name"]).stat().st_size == 3_000_000
    monkeypatch.setattr(media, "MAX_MEDIA_BYTES", 10)
    assert client.put("/api/notes/media?name=big.bin", content=b"y" * 11).status_code == 413
    assert [f["name"] for f in media.files()] == [stored.json()["name"]]
    assert not list(media.path(stored.json()["name"]).parent.glob(".upload-*"))


def test_an_upload_over_the_limit_is_refused_and_leaves_nothing(client, monkeypatch):
    from mu.notes import media

    assert media.MAX_MEDIA_BYTES == 4 * 1024 ** 3
    monkeypatch.setattr(media, "MAX_MEDIA_BYTES", 4)
    refused = client.put("/api/notes/media", params={"name": "big.bin"}, content=b"12345")
    assert refused.status_code == 413
    assert not list((notes.root() / ".media").iterdir())


def test_folders_nest_move_with_their_links_and_delete_with_their_notes(client):
    assert client.post("/api/notes/folder", json={"id": "infra/db"}).status_code == 200
    assert client.post("/api/notes/folder", json={"id": "infra"}).status_code == 409
    notes.write("infra/db/Backups", "Nightly.")
    notes.write("Home", "See [[infra/db/Backups]].")
    assert {"infra", "infra/db"} <= set(client.get("/api/notes").json()["folders"])

    assert client.post("/api/notes/folder/rename",
                       json={"id": "infra", "to": "infra/db/inside"}).status_code >= 400
    moved = client.post("/api/notes/folder/rename", json={"id": "infra", "to": "ops/platform"})
    assert moved.status_code == 200
    assert notes.read("ops/platform/db/Backups")["content"] == "Nightly."
    assert notes.read("Home")["content"] == "See [[ops/platform/db/Backups]]."

    assert client.post("/api/notes/folder", json={"id": "../outside"}).status_code >= 400
    client.post("/api/notes/folder", json={"id": "empty"})
    assert client.delete("/api/notes/folder", params={"id": "empty"}).status_code == 200
    assert "empty" not in client.get("/api/notes").json()["folders"]
    assert client.delete("/api/notes/folder", params={"id": "ops"}).status_code == 200
    assert [n["id"] for n in notes.list_notes()] == ["Home"]


def test_archived_notes_leave_the_list_but_keep_their_history_and_files(client):
    from mu.notes import archive, history, media

    name = client.put("/api/notes/media", params={"name": "a.png"}, content=b"png").json()["name"]
    notes.write("old/Plan", f"![a](/api/notes/media/{name})")
    client.post("/api/notes/comments", json={"id": "old/Plan", "text": "keep this"})

    assert client.post("/api/notes/archive", json={"id": "old", "folder": True}).json() == {"count": 1}
    assert notes.list_notes() == [] and "old" not in notes.list_folders()
    assert [n["id"] for n in client.get("/api/notes/archive").json()["notes"]] == ["old/Plan"]
    assert media.unused(min_age_s=0) == []

    # A new note may take the old name without inheriting anything.
    notes.write("old/Plan", "new one")
    assert client.get("/api/notes/comments", params={"id": "old/Plan"}).json()["comments"] == []
    assert client.post("/api/notes/archive/restore", json={"id": "old/Plan"}).status_code == 409
    notes.delete("old/Plan")

    assert client.post("/api/notes/archive/restore", json={"id": "old/Plan"}).status_code == 200
    assert client.get("/api/notes/comments", params={"id": "old/Plan"}).json()["comments"]
    assert history.versions("old/Plan")

    client.post("/api/notes/archive", json={"id": "old/Plan"})
    assert client.delete("/api/notes/archive", params={"id": "old/Plan"}).status_code == 200
    assert archive.listing() == []
    assert [f["name"] for f in media.unused(min_age_s=0)] == [name]
