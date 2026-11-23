"""A client that missed events finds out, so it can reload instead of going stale.

A reconnect that names its last event (``Last-Event-ID`` or ``?last_event_id=``)
gets the missed events replayed. When the replay can't be complete, the stream
says so (``hello.resume == "partial"``); when a live client falls behind and
events are dropped, the stream sends one ``resync`` event.
"""

import asyncio

from mu.gui import bus as bus_module
from mu.gui.bus import EventBus


def _drain(queue):
    items = []
    while not queue.empty():
        items.append(queue.get_nowait())
    return items


def test_a_resume_inside_the_ring_replays_every_missed_event():
    async def scenario():
        bus = EventBus()
        bus.bind_loop(asyncio.get_running_loop())
        first = await bus.publish({"kind": "tool_call", "session_name": "s"})
        await bus.publish({"kind": "tool_result", "session_name": "s"})
        await bus.publish({"kind": "tool_call", "session_name": "s"})
        queue = bus.subscribe("s", last_event_id=first["seq"])
        return bus.resume_status(queue), [e["kind"] for e in _drain(queue)]

    resume, kinds = asyncio.run(scenario())
    assert resume == "complete"
    assert kinds == ["tool_result", "tool_call"]


def test_a_resume_older_than_the_ring_is_partial(monkeypatch):
    monkeypatch.setattr(bus_module, "_REPLAY_CAP", 3)

    async def scenario():
        bus = EventBus()
        bus.bind_loop(asyncio.get_running_loop())
        first = await bus.publish({"kind": "tool_call", "session_name": "s"})
        for _ in range(5):
            await bus.publish({"kind": "tool_result", "session_name": "s"})
        queue = bus.subscribe("s", last_event_id=first["seq"])
        return bus.resume_status(queue)

    assert asyncio.run(scenario()) == "partial"


def test_a_fresh_subscription_reports_no_resume():
    async def scenario():
        bus = EventBus()
        bus.bind_loop(asyncio.get_running_loop())
        return bus.resume_status(bus.subscribe("s"))

    assert asyncio.run(scenario()) is None


def test_a_client_whose_queue_overflows_is_told_to_resync_once():
    async def scenario():
        bus = EventBus()
        bus.bind_loop(asyncio.get_running_loop())
        queue = bus.subscribe("s")
        before = bus.take_lost(queue)
        for _ in range(queue.maxsize + 5):
            await bus.publish({"kind": "tool_result", "session_name": "s"})
        return before, bus.take_lost(queue), bus.take_lost(queue)

    before, first, second = asyncio.run(scenario())
    assert (before, first, second) == (False, True, False)


def test_events_for_other_sessions_never_mark_a_client_lost():
    async def scenario():
        bus = EventBus()
        bus.bind_loop(asyncio.get_running_loop())
        queue = bus.subscribe("s")
        for _ in range(queue.maxsize + 5):
            await bus.publish({"kind": "tool_result", "session_name": "other"})
        return bus.take_lost(queue)

    assert asyncio.run(scenario()) is False
