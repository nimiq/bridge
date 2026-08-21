"""Tests for the per-job event stream."""

import asyncio
import json
import threading

import pytest
from hexbytes import HexBytes

from bridge_web.events import DONE, LOG, STEP, EventBus, jsonable


def test_jsonable_passes_through_plain_values():
    assert jsonable({"a": 1, "b": "x", "c": 1.5, "d": True, "e": None}) == {
        "a": 1,
        "b": "x",
        "c": 1.5,
        "d": True,
        "e": None,
    }


def test_jsonable_renders_bytes_as_prefixed_hex():
    # The burn result carries `raw_transaction` as HexBytes, which json.dumps
    # refuses — this is what broke the SSE stream on a real burn.
    assert jsonable(HexBytes(b"\x12\x34")) == "0x1234"
    assert jsonable(b"\xab\xcd") == "0xabcd"
    assert jsonable(bytearray(b"\x01")) == "0x01"


def test_jsonable_recurses_into_containers():
    payload = {"tx": {"raw": HexBytes(b"\xaa")}, "proof": [HexBytes(b"\xbb"), b"\xcc"]}

    assert jsonable(payload) == {"tx": {"raw": "0xaa"}, "proof": ["0xbb", "0xcc"]}


def test_jsonable_degrades_unknown_types_to_string():
    class Opaque:
        def __str__(self):
            return "opaque"

    assert jsonable(Opaque()) == "opaque"


def test_published_events_are_always_serializable():
    bus = EventBus()

    event = bus.publish(DONE, {"result": {"raw_transaction": HexBytes(b"\xde\xad\xbe\xef")}})

    # Must not raise; this is the regression guard for the live failure.
    encoded = json.dumps(event.to_json())
    assert "0xdeadbeef" in encoded
    assert bus.snapshot()[0].data["result"]["raw_transaction"] == "0xdeadbeef"


def test_events_are_numbered_in_order():
    bus = EventBus()

    bus.publish(STEP, {"step": "validate"})
    bus.publish(LOG, {"message": "hello"})

    events = bus.snapshot()
    assert [e.seq for e in events] == [0, 1]
    assert [e.type for e in events] == [STEP, LOG]


def test_snapshot_can_start_from_an_offset():
    bus = EventBus()
    for index in range(5):
        bus.publish(LOG, {"message": str(index)})

    assert [e.data["message"] for e in bus.snapshot(since=3)] == ["3", "4"]


def test_to_json_flattens_the_payload():
    bus = EventBus()

    event = bus.publish(STEP, {"step": "validate", "state": "start"})

    body = event.to_json()
    assert body["seq"] == 0
    assert body["type"] == STEP
    assert body["step"] == "validate"
    assert body["state"] == "start"
    assert body["ts"] > 0


def test_publishing_after_close_is_dropped():
    bus = EventBus()
    bus.publish(LOG, {"message": "before"})
    bus.close()

    bus.publish(LOG, {"message": "after"})

    assert len(bus.snapshot()) == 1
    assert bus.closed is True


def test_close_is_idempotent():
    bus = EventBus()
    bus.close()
    bus.close()

    assert bus.closed is True


async def test_wait_returns_immediately_when_events_exist():
    bus = EventBus()
    bus.publish(LOG, {"message": "already here"})

    events = await bus.wait_for_events(since=0, timeout=5)

    assert len(events) == 1


async def test_wait_returns_empty_on_timeout():
    bus = EventBus()

    events = await bus.wait_for_events(since=0, timeout=0.05)

    assert events == []


async def test_wait_returns_immediately_when_closed():
    bus = EventBus()
    bus.close()

    events = await bus.wait_for_events(since=0, timeout=5)

    assert events == []


async def test_wait_wakes_on_a_publish_from_another_thread():
    """The real topology: the job thread publishes, the server loop consumes."""
    bus = EventBus()

    def publish_soon():
        threading.Event().wait(0.05)
        bus.publish(DONE, {"result": {"ok": True}})

    threading.Thread(target=publish_soon, daemon=True).start()

    events = await bus.wait_for_events(since=0, timeout=5)

    assert len(events) == 1
    assert events[0].type == DONE


async def test_wait_wakes_on_close_from_another_thread():
    bus = EventBus()

    def close_soon():
        threading.Event().wait(0.05)
        bus.close()

    threading.Thread(target=close_soon, daemon=True).start()

    events = await bus.wait_for_events(since=0, timeout=5)

    assert events == []
    assert bus.closed is True


async def test_a_late_subscriber_replays_the_whole_history():
    # A browser reloading mid-burn must not lose the steps it already missed.
    bus = EventBus()
    bus.publish(STEP, {"step": "validate", "state": "done"})
    bus.publish(STEP, {"step": "polygon_burn", "state": "start"})

    replayed = await bus.wait_for_events(since=0, timeout=1)

    assert [e.data["step"] for e in replayed] == ["validate", "polygon_burn"]


async def test_concurrent_subscribers_all_see_the_event():
    bus = EventBus()

    waiters = [asyncio.create_task(bus.wait_for_events(since=0, timeout=5)) for _ in range(3)]
    await asyncio.sleep(0.05)
    bus.publish(LOG, {"message": "fan out"})

    results = await asyncio.gather(*waiters)

    assert all(len(r) == 1 for r in results)


async def test_waiters_are_cleaned_up_after_timeout():
    bus = EventBus()

    await bus.wait_for_events(since=0, timeout=0.05)

    # A leaked waiter would accumulate for every keepalive tick of every stream.
    assert bus._waiters == []


async def test_no_event_is_missed_between_snapshot_and_registration():
    """Guards the re-check inside the lock in wait_for_events."""
    bus = EventBus()
    seen = []

    async def follow():
        position = 0
        for _ in range(20):
            batch = await bus.wait_for_events(since=position, timeout=1)
            position += len(batch)
            seen.extend(batch)
            if len(seen) == 20:
                return

    follower = asyncio.create_task(follow())
    for index in range(20):
        bus.publish(LOG, {"message": str(index)})
        await asyncio.sleep(0)

    await asyncio.wait_for(follower, timeout=5)

    assert [e.data["message"] for e in seen] == [str(i) for i in range(20)]


@pytest.mark.parametrize("timeout", [None, 5])
async def test_wait_supports_blocking_and_bounded_modes(timeout):
    bus = EventBus()
    asyncio.get_running_loop().call_later(0.05, lambda: bus.publish(LOG, {"message": "x"}))

    events = await bus.wait_for_events(since=0, timeout=timeout)

    assert len(events) == 1
