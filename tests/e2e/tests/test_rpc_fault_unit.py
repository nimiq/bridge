"""The Nimiq WebSocket proxy against a stand-in node: no chains, no docker.

Calls go as the relayer sends them, in binary frames with named parameters, and
the node answers in the frame type it was asked in.
"""

import asyncio
import json
import threading
from contextlib import contextmanager

import pytest
from websockets.asyncio.client import connect
from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed

from harness.rpc_fault import NimiqWsProxy

pytestmark = pytest.mark.unit


def call(method: str, params, call_id: int) -> bytes:
    request = {"jsonrpc": "2.0", "method": method, "params": params, "id": call_id}
    return json.dumps(request).encode()


def send(raw_tx: str, call_id: int) -> bytes:
    return call("sendRawTransaction", {"raw_tx": raw_tx}, call_id)


@contextmanager
def stand_in_node(received: list):
    """A node on its own thread that answers every call with its method's name and
    records the methods it was sent. Yields its URL."""
    loop = asyncio.new_event_loop()
    started = threading.Event()
    server = None

    async def handler(ws) -> None:
        async for message in ws:
            request = json.loads(message)
            received.append(request["method"])
            answer = {"data": f"node:{request['method']}", "metadata": None}
            body = json.dumps({"jsonrpc": "2.0", "result": answer, "id": request["id"]})
            await ws.send(body.encode() if isinstance(message, bytes) else body)

    async def start():
        return await serve(handler, "127.0.0.1", 0)

    def run_loop() -> None:
        nonlocal server
        server = loop.run_until_complete(start())
        started.set()
        loop.run_forever()

    thread = threading.Thread(target=run_loop, daemon=True)
    thread.start()
    assert started.wait(timeout=10)
    try:
        yield f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}/ws"
    finally:

        async def stop() -> None:
            server.close()
            await server.wait_closed()

        asyncio.run_coroutine_threadsafe(stop(), loop).result(timeout=10)
        loop.call_soon_threadsafe(loop.stop)
        thread.join(timeout=5)


def run(scenario) -> None:
    """Run `scenario(proxy, received)` with a proxy in front of a stand-in node."""
    received: list[str] = []
    with stand_in_node(received) as node_url, NimiqWsProxy(node_url) as proxy:
        asyncio.run(scenario(proxy, received))


async def answer(ws, request) -> dict:
    """Send `request` and read the answer, which must come in the same frame type."""
    await ws.send(request)
    reply = await ws.recv()
    assert type(reply) is type(request), "answered in another frame type"
    return json.loads(reply)


def test_passes_calls_and_answers_through():
    async def scenario(proxy, received):
        async with connect(proxy.local_url) as ws:
            got = await answer(ws, call("getBlockNumber", {}, 1))
            assert (got["id"], got["result"]["data"]) == (1, "node:getBlockNumber")
            got = await answer(ws, send("aa", 2))
            assert (got["id"], got["result"]["data"]) == (2, "node:sendRawTransaction")
            # A text frame with positional parameters passes too.
            text = call("sendRawTransaction", ["bb"], 3).decode()
            got = await answer(ws, text)
            assert (got["id"], got["result"]["data"]) == (3, "node:sendRawTransaction")
        assert received == [
            "getBlockNumber",
            "sendRawTransaction",
            "sendRawTransaction",
        ]
        assert (proxy.sent, proxy.swallowed, proxy.dropped) == (["aa", "bb"], [], 0)

    run(scenario)


def test_swallows_a_send_the_node_never_sees():
    async def scenario(proxy, received):
        proxy.swallow_sends()
        async with connect(proxy.local_url) as ws:
            first = await answer(ws, send("aa", 1))
            again = await answer(ws, send("aa", 2))
            other = await answer(ws, call("getBlockNumber", {}, 3))
        assert (first["id"], again["id"]) == (1, 2)
        assert len(first["result"]["data"]) == 64
        assert first["result"] == again["result"], "the same bytes, the same hash"
        assert other["result"]["data"] == "node:getBlockNumber"
        assert received == ["getBlockNumber"], "the node saw a swallowed send"
        assert (proxy.sent, proxy.swallowed) == ([], ["aa", "aa"])

    run(scenario)


async def trip(proxy) -> None:
    """Send a call whose parameters the proxy cannot read, which fails the proxy."""
    async with connect(proxy.local_url) as ws:
        with pytest.raises(ConnectionClosed):
            await answer(ws, call("sendRawTransaction", {"rawTx": "aa"}, 1))


def test_a_failure_of_its_own_is_raised_on_exit():
    """The relayer sees only a dropped connection, so the failure must name the
    proxy's own error rather than pass for a fault the test injected."""

    async def scenario(proxy, received):
        await trip(proxy)
        assert received == []
        assert [type(error) for error in proxy.errors] == [KeyError]

    with pytest.raises(AssertionError, match="proxy failed") as raised:
        run(scenario)
    assert isinstance(raised.value.__cause__, KeyError)


def test_a_failure_of_its_own_is_noted_on_the_tests_failure():
    """A test that fails for its own reason keeps that failure, with the proxy's
    error noted on it."""

    async def scenario(proxy, received):
        await trip(proxy)
        raise RuntimeError("the test's own failure")

    with pytest.raises(RuntimeError, match="the test's own failure") as raised:
        run(scenario)
    assert any("proxy failed" in note for note in raised.value.__notes__)


def test_drops_the_connection_once_the_node_answered_a_send():
    async def scenario(proxy, received):
        proxy.drop_after_send()
        async with connect(proxy.local_url) as ws:
            got = await answer(ws, send("aa", 1))
            assert got["result"]["data"] == "node:sendRawTransaction"
            with pytest.raises(ConnectionClosed):
                await answer(ws, call("getBlockNumber", {}, 2))
        assert received == ["sendRawTransaction"]
        assert (proxy.sent, proxy.dropped) == (["aa"], 1)

        proxy.heal()
        async with connect(proxy.local_url) as ws:
            got = await answer(ws, call("getBlockNumber", {}, 3))
            assert got["result"]["data"] == "node:getBlockNumber"

    run(scenario)
