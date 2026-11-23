"""Per-turn model / context / cost analysis: each turn records which model ran and how full the
context got; the analysis turns saved history into per-turn rows, per-model totals and insights."""

from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient

from mu.gui.routers import memory as memory_router
from mu.session.session import Session, SessionManager
from mu.session.turn_analysis import build_turn_analysis, summarize_turn_calls
from mu.workspace.folder_context import FolderContext
from providers.base import LLMProvider, MessagePart, ProviderResponse


class _Provider(LLMProvider):
    def get_available_models(self):
        return ["model-a"]

    def generate(self, messages, system_prompt=None, thinking=False, tools=None):
        return ProviderResponse(text="ok", parts=[MessagePart(type="text", text="ok")],
                                input_tokens=100, output_tokens=10, total_tokens=110)

    def upload_file(self, *a, **kw):
        return None


def _turn(text, *, model=None, cost=0.0, pct=None, tools=0):
    stats = {"input": 1000, "output": 100, "cost": cost, "tool_calls": tools}
    if model:
        stats.update({"model": model, "models": {model: 1}})
    if pct is not None:
        stats["context"] = {"peak_tokens": int(pct * 1000), "limit": 100_000, "peak_pct": pct}
    return [{"role": "user", "parts": [{"type": "text", "text": text}], "turn_stats": stats},
            {"role": "assistant", "parts": [{"type": "text", "text": "done"}]}]


def _history():
    history = _turn("old question", cost=0.01)                      # predates tracking
    for i, (model, cost, pct) in enumerate([
        ("small", 0.01, 10), ("small", 0.02, 20), ("big", 0.30, 60),
        ("small", 0.03, 30), ("big", 0.50, 85), ("big", 0.40, 70),
    ]):
        history += _turn(f"question {i}", model=model, cost=cost, pct=pct, tools=i)
    return history


def test_a_turn_records_its_model(tmp_path, monkeypatch):
    monkeypatch.setattr("utils.config.HISTORY_DIR", str(tmp_path / "history"))
    session = Session(_Provider("model-a"), False, "system", SessionManager())
    fc = FolderContext()
    fc.add_folder(str(tmp_path))
    session.folder_context = fc
    stats = session.send_message("hello")["turn_stats"]
    assert stats["model"] == "model-a" and stats["models"] == {"model-a": 1}
    saved = next(m for m in session.session_manager.history if m.get("role") == "user")
    assert saved["turn_stats"]["model"] == "model-a"


def test_calls_fold_into_the_main_model_and_peak_context():
    summary = summarize_turn_calls([
        {"model": "a", "cost": 0.1, "context_tokens": 20_000, "context_limit": 100_000},
        {"model": "b", "cost": 0.5, "context_tokens": 90_000, "context_limit": 100_000},
        {"model": "a", "cost": 0.1, "context_tokens": 0, "context_limit": 100_000},
    ])
    assert summary["model"] == "a" and summary["models"] == {"a": 2, "b": 1}
    assert summary["context"] == {"peak_tokens": 90_000, "limit": 100_000, "peak_pct": 90.0}
    assert summarize_turn_calls([]) == {}


def test_rows_keep_untracked_turns_missing_not_zero():
    analysis = build_turn_analysis(_history())
    first, second = analysis["turns"][0], analysis["turns"][1]
    assert first["model"] is None and first["context_pct"] is None and first["cost"] == 0.01
    assert second["model"] == "small" and second["context_pct"] == 10
    assert second["preview"] == "question 0"
    assert analysis["totals"]["turns"] == 7


def test_models_and_insights_explain_the_spend():
    analysis = build_turn_analysis(_history())
    big = next(m for m in analysis["models"] if m["model"] == "big")
    assert big["turns"] == 3 and round(big["cost"], 2) == 1.20
    kinds = {i["kind"]: i["text"] for i in analysis["insights"]}
    assert "big" in kinds["model_cost"]                    # the costly model is named
    assert "rises" in kinds["context_cost"]                # cost climbs with context here
    assert kinds["near_limit"].startswith("1 of 6")        # one turn at >= 80% full
    assert "Turn 6" in kinds["costliest_turn"]
    assert "changed 3 times" in kinds["model_switches"]
    assert "1 older turn" in kinds["missing"]


def test_limit_keeps_the_newest_turns():
    analysis = build_turn_analysis(_history(), limit=2)
    assert [t["n"] for t in analysis["turns"]] == [6, 7]
    assert analysis["totals"]["all_turns"] == 7


def test_the_api_serves_the_analysis():
    app = FastAPI()
    session = SimpleNamespace(session_manager=SimpleNamespace(history=_history()))
    app.state.session_by_name = lambda name=None: session
    app.include_router(memory_router.router, prefix="/api/memory")
    body = TestClient(app).get("/api/memory/turns", params={"limit": 3}).json()
    assert [t["n"] for t in body["turns"]] == [5, 6, 7]
    assert body["models"][0]["model"] == "big" and body["insights"]
