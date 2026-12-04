"""Where a turn's time goes: observation only, never changes what the loop does.

The loop marks the start of each phase; every moment of a turn falls in exactly one
phase, so the phases add up to the turn's wall time:

- ``setup``: turn start until the first step (recall, context assembly).
- Per step: ``prep`` (context build, compaction, pre-call checks), ``api`` (provider
  call including retries), ``response`` (handling the reply), ``approval`` (approval
  and decision phase), ``tools`` (tool execution wall time), ``post`` (result
  processing and anything until the next step).
- ``end_of_turn``: context fold, turn summary, memory capture.

Inside ``api`` the stream records time to first content (``ttft_ms``) and retry
back-off sleeps. Tool records add summed tool time (more than ``tools`` when tools
ran in parallel) and time spent in tools that wait on people or peers.

Each finished step is written as a ``step_timing`` trace record; the turn summary
rides on ``turn_end`` as ``timing``. Every function swallows errors: telemetry never
breaks a turn.
"""
from __future__ import annotations

import time
from typing import Any, Dict, List, Optional

STEP_PHASES = ("prep", "api", "response", "approval", "tools", "post")
TURN_PHASES = ("setup",) + STEP_PHASES + ("end_of_turn",)
# Tools whose time is spent waiting on a person or a peer, not working.
WAITING_TOOLS = frozenset({
    "ask_user_choice",
    "raise_blocker",
    "await_subagent",
    "wait_for_thread_reply",
})


def _ms(seconds: float) -> int:
    return int(round(max(0.0, seconds) * 1000))


class _Timing:
    def __init__(self, now: float) -> None:
        self.turn_start = now
        self.seg_phase = "setup"
        self.seg_start = now
        self.turn: Dict[str, float] = {}
        self.step: Optional[Dict[str, Any]] = None
        self.steps = 0
        self.ttfts: List[int] = []
        self.retry_wait = 0.0
        self.tools_sum_ms = 0
        self.waiting_ms = 0
        self.attempt_start: Optional[float] = None

    def close_segment(self, now: float) -> None:
        elapsed = max(0.0, now - self.seg_start)
        self.turn[self.seg_phase] = self.turn.get(self.seg_phase, 0.0) + elapsed
        if self.step is not None and self.seg_phase in STEP_PHASES:
            phases = self.step["phases"]
            phases[self.seg_phase] = phases.get(self.seg_phase, 0.0) + elapsed
        self.seg_start = now

    def step_record(self, now: float) -> Dict[str, Any]:
        step = self.step or {}
        phases = {name: _ms(step["phases"].get(name, 0.0)) for name in STEP_PHASES}
        ttft = step.get("ttft_ms")
        api_ms = phases["api"]
        retry_ms = _ms(step.get("retry_wait", 0.0))
        return {
            "type": "step_timing",
            "iter": step.get("iter"),
            "wall_ms": _ms(now - step.get("start", now)),
            "phases_ms": phases,
            "ttft_ms": ttft,
            "generation_ms": max(0, api_ms - retry_ms - int(ttft)) if ttft is not None else None,
            "attempts": step.get("attempts", 0),
            "retry_wait_ms": retry_ms,
            "tool_count": step.get("tool_count", 0),
            "tools_sum_ms": step.get("tools_sum_ms", 0),
            "waiting_ms": step.get("waiting_ms", 0),
        }


def _state(session: Any) -> Optional[_Timing]:
    state = getattr(session, "_trace_timing", None)
    return state if isinstance(state, _Timing) else None


def _emit(session: Any, record: Dict[str, Any]) -> None:
    from mu.trace.emitter import get_emitter

    emitter = get_emitter(session)
    if emitter is not None and not getattr(emitter, "_closed", False):
        emitter.emit(record)


def _close_step(session: Any, state: _Timing, now: float) -> None:
    if state.step is None:
        return
    record = state.step_record(now)
    state.step = None
    _emit(session, record)


def begin_turn(session: Any) -> None:
    try:
        session._trace_timing = _Timing(time.monotonic())
    except Exception:  # noqa: BLE001
        pass


def begin_step(session: Any, iteration: int) -> None:
    try:
        state = _state(session)
        if state is None:
            return
        now = time.monotonic()
        state.close_segment(now)
        _close_step(session, state, now)
        state.steps += 1
        state.step = {"iter": iteration, "start": now, "phases": {}, "attempts": 0,
                      "retry_wait": 0.0, "tool_count": 0, "tools_sum_ms": 0, "waiting_ms": 0}
        state.seg_phase = "prep"
    except Exception:  # noqa: BLE001
        pass


def mark(session: Any, phase: str) -> None:
    """Time from now on counts toward ``phase`` (one of STEP_PHASES, or ``end_of_turn``)."""
    try:
        state = _state(session)
        if state is None or phase == state.seg_phase:
            return
        now = time.monotonic()
        state.close_segment(now)
        if phase == "end_of_turn":
            _close_step(session, state, now)
        state.seg_phase = phase
    except Exception:  # noqa: BLE001
        pass


def attempt(session: Any) -> None:
    """A provider call attempt starts (first try or a retry)."""
    try:
        state = _state(session)
        if state is None:
            return
        state.attempt_start = time.monotonic()
        if state.step is not None:
            state.step["attempts"] += 1
    except Exception:  # noqa: BLE001
        pass


def first_content(session: Any) -> None:
    """The stream delivered its first text, thinking or tool-call event."""
    try:
        state = _state(session)
        if state is None or state.step is None or state.attempt_start is None:
            return
        if state.step.get("ttft_ms") is None:
            ttft = _ms(time.monotonic() - state.attempt_start)
            state.step["ttft_ms"] = ttft
            state.ttfts.append(ttft)
    except Exception:  # noqa: BLE001
        pass


def retry_wait(session: Any, seconds: float) -> None:
    try:
        state = _state(session)
        if state is None:
            return
        state.retry_wait += max(0.0, float(seconds))
        if state.step is not None:
            state.step["retry_wait"] += max(0.0, float(seconds))
    except Exception:  # noqa: BLE001
        pass


def tool(session: Any, name: str, latency_ms: int) -> None:
    try:
        state = _state(session)
        if state is None:
            return
        latency_ms = max(0, int(latency_ms or 0))
        waiting = latency_ms if name in WAITING_TOOLS else 0
        state.tools_sum_ms += latency_ms
        state.waiting_ms += waiting
        if state.step is not None:
            state.step["tool_count"] += 1
            state.step["tools_sum_ms"] += latency_ms
            state.step["waiting_ms"] += waiting
    except Exception:  # noqa: BLE001
        pass


def finish_turn(session: Any) -> Optional[Dict[str, Any]]:
    """Close the turn: emit the last step and return the summary for ``turn_end``."""
    try:
        state = _state(session)
        if state is None:
            return None
        session._trace_timing = None
        now = time.monotonic()
        state.close_segment(now)
        _close_step(session, state, now)
        ttfts = sorted(state.ttfts)
        return {
            "wall_ms": _ms(now - state.turn_start),
            "phases_ms": {name: _ms(state.turn.get(name, 0.0)) for name in TURN_PHASES},
            "steps": state.steps,
            "ttft_ms": {
                "mean": int(sum(ttfts) / len(ttfts)),
                "p50": ttfts[len(ttfts) // 2],
                "max": ttfts[-1],
            } if ttfts else None,
            "retry_wait_ms": _ms(state.retry_wait),
            "tools_sum_ms": state.tools_sum_ms,
            "waiting_ms": state.waiting_ms,
        }
    except Exception:  # noqa: BLE001
        return None


__all__ = [
    "STEP_PHASES", "TURN_PHASES", "WAITING_TOOLS", "begin_turn", "begin_step", "mark",
    "attempt", "first_content", "retry_wait", "tool", "finish_turn",
]
