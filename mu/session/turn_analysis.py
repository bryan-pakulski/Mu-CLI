"""Per-turn model / context / cost analysis for the context map (web + mobile).

``summarize_turn_calls`` folds the agent loop's per-provider-call records (``session._turn_calls``)
into the turn's stats: which models ran, and how full the context got. ``build_turn_analysis``
reads those stats back from history and derives a few plain-language insights.

Turns saved before model/context were recorded keep those fields missing (``None``), never zero.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional

NEAR_LIMIT_PCT = 80.0
MIN_TURNS_FOR_TREND = 5


def summarize_turn_calls(calls: List[Dict[str, Any]]) -> Dict[str, Any]:
    """Models used (calls per model), the main model, and the turn's peak context use."""
    if not calls:
        return {}
    models: Dict[str, int] = {}
    model_cost: Dict[str, float] = {}
    for call in calls:
        name = str(call.get("model") or "unknown")
        models[name] = models.get(name, 0) + 1
        model_cost[name] = model_cost.get(name, 0.0) + float(call.get("cost") or 0.0)
    # The main model is the one with the most calls; cost breaks ties.
    main = max(models, key=lambda name: (models[name], model_cost[name]))
    out: Dict[str, Any] = {"models": models, "model": main}
    sized = [c for c in calls if int(c.get("context_tokens") or 0) > 0 and int(c.get("context_limit") or 0) > 0]
    if sized:
        peak = max(sized, key=lambda c: int(c["context_tokens"]) / int(c["context_limit"]))
        out["context"] = {
            "peak_tokens": int(peak["context_tokens"]),
            "limit": int(peak["context_limit"]),
            "peak_pct": round(100.0 * int(peak["context_tokens"]) / int(peak["context_limit"]), 1),
        }
    return out


def _preview(message: Dict[str, Any]) -> str:
    for part in message.get("parts") or []:
        if part.get("type") == "text" and part.get("text"):
            text = " ".join(str(part["text"]).split())
            return text if len(text) <= 80 else text[:79] + "…"
    return ""


def _pearson(xs: List[float], ys: List[float]) -> Optional[float]:
    n = len(xs)
    if n < 2:
        return None
    mx, my = sum(xs) / n, sum(ys) / n
    sxx = sum((x - mx) ** 2 for x in xs)
    syy = sum((y - my) ** 2 for y in ys)
    if sxx <= 0 or syy <= 0:
        return None
    sxy = sum((x - mx) * (y - my) for x, y in zip(xs, ys))
    return sxy / (sxx ** 0.5 * syy ** 0.5)


def _money(value: float) -> str:
    return f"${value:,.2f}" if value >= 0.1 else f"${value:,.4f}"


def _insights(turns: List[Dict[str, Any]], models: List[Dict[str, Any]], total_cost: float) -> List[Dict[str, str]]:
    out: List[Dict[str, str]] = []
    known = [t for t in turns if t["model"]]

    if len(models) > 1 and total_cost > 0:
        top = max(models, key=lambda m: m["cost"])
        cost_share = 100.0 * top["cost"] / total_cost
        turn_share = 100.0 * top["turns"] / max(1, len(known))
        out.append({"kind": "model_cost", "text": (
            f"{top['model']} ran {turn_share:.0f}% of turns but cost {cost_share:.0f}% of the total "
            f"({_money(top['avg_cost'])} a turn on average).")})

    sized = [t for t in turns if t["context_pct"] is not None]
    if len(sized) >= MIN_TURNS_FOR_TREND:
        r = _pearson([t["context_pct"] for t in sized], [t["cost"] for t in sized])
        ordered = sorted(t["context_pct"] for t in sized)
        median = ordered[len(ordered) // 2]
        high = [t["cost"] for t in sized if t["context_pct"] >= median]
        low = [t["cost"] for t in sized if t["context_pct"] < median]
        if r is not None and low and high:
            low_avg, high_avg = sum(low) / len(low), sum(high) / len(high)
            ratio = f"{high_avg / low_avg:.1f}×" if low_avg > 0 else "more than"
            strength = "strongly" if abs(r) >= 0.6 else "somewhat" if abs(r) >= 0.3 else "barely"
            direction = "rises" if r > 0 else "falls"
            out.append({"kind": "context_cost", "text": (
                f"Cost {strength} {direction} with context (r = {r:.2f}): turns at least {median:.0f}% full "
                f"cost {ratio} the turns below it on average.")})
        near = [t for t in sized if t["context_pct"] >= NEAR_LIMIT_PCT]
        if near:
            out.append({"kind": "near_limit", "text": (
                f"{len(near)} of {len(sized)} turns ran at {NEAR_LIMIT_PCT:.0f}% of the context window or more.")})

    if total_cost > 0 and len(turns) > 1:
        top_turn = max(turns, key=lambda t: t["cost"])
        detail = []
        if top_turn["model"]:
            detail.append(top_turn["model"])
        if top_turn["context_pct"] is not None:
            detail.append(f"{top_turn['context_pct']:.0f}% full")
        if top_turn["tool_calls"]:
            detail.append(f"{top_turn['tool_calls']} tool calls")
        suffix = f" ({', '.join(detail)})" if detail else ""
        out.append({"kind": "costliest_turn", "text": (
            f"Turn {top_turn['n']} was the most expensive: {_money(top_turn['cost'])}, "
            f"{100.0 * top_turn['cost'] / total_cost:.0f}% of the total{suffix}.")})

    switches = sum(1 for a, b in zip(known, known[1:]) if a["model"] != b["model"])
    if switches:
        out.append({"kind": "model_switches", "text": f"The model changed {switches} time{'s' if switches != 1 else ''} between turns."})

    missing = len(turns) - len(known)
    if missing:
        out.append({"kind": "missing", "text": (
            f"{missing} older turn{'s' if missing != 1 else ''} predate model and context tracking; "
            "they show cost only.")})
    return out


def build_turn_analysis(history: List[Dict[str, Any]], *, limit: int = 200) -> Dict[str, Any]:
    """Rows for every turn with stats (newest ``limit``), per-model totals and insights."""
    rows: List[Dict[str, Any]] = []
    n = 0
    for index, message in enumerate(history or []):
        stats = message.get("turn_stats") if message.get("role") == "user" else None
        if not isinstance(stats, dict):
            continue
        n += 1
        context = stats.get("context") if isinstance(stats.get("context"), dict) else None
        rows.append({
            "index": index,
            "n": n,
            "model": stats.get("model") or None,
            "models": dict(stats.get("models") or {}),
            "cost": float(stats.get("cost") or 0.0),
            "input": int(stats.get("input") or 0),
            "output": int(stats.get("output") or 0),
            "tool_calls": int(stats.get("tool_calls") or 0),
            "context_pct": float(context["peak_pct"]) if context else None,
            "context_tokens": int(context["peak_tokens"]) if context else None,
            "context_limit": int(context["limit"]) if context else None,
            "preview": _preview(message),
        })
    turns = rows[-limit:] if limit else rows

    by_model: Dict[str, Dict[str, Any]] = {}
    for turn in turns:
        if not turn["model"]:
            continue
        row = by_model.setdefault(turn["model"], {"model": turn["model"], "turns": 0, "cost": 0.0, "_ctx": []})
        row["turns"] += 1
        row["cost"] += turn["cost"]
        if turn["context_pct"] is not None:
            row["_ctx"].append(turn["context_pct"])
    models = []
    for row in sorted(by_model.values(), key=lambda r: -r["cost"]):
        ctx = row.pop("_ctx")
        row["avg_cost"] = row["cost"] / row["turns"] if row["turns"] else 0.0
        row["avg_context_pct"] = round(sum(ctx) / len(ctx), 1) if ctx else None
        models.append(row)

    total_cost = sum(t["cost"] for t in turns)
    return {
        "turns": turns,
        "models": models,
        "insights": _insights(turns, models, total_cost),
        "totals": {"turns": len(turns), "all_turns": len(rows), "cost": total_cost,
                   "input": sum(t["input"] for t in turns), "output": sum(t["output"] for t in turns)},
    }


__all__ = ["build_turn_analysis", "summarize_turn_calls"]
