"""The Nimiq RPC client against a node that answers with a lot, or not at all."""

import json

import pytest
import websockets

from bridge_tool import nimiq_rpc_wallet_ws as rpc


async def serve(answer):
    server = await websockets.serve(answer, "127.0.0.1", 0)
    port = next(iter(server.sockets)).getsockname()[1]
    return server, rpc.NimiqWalletRPC(f"ws://127.0.0.1:{port}")


async def test_takes_a_page_larger_than_the_librarys_default():
    async def answer(ws, *_):
        await ws.recv()
        await ws.send(json.dumps({"result": "x" * 3_000_000}))

    server, client = await serve(answer)
    async with server:
        assert len(await client._call("getTransactionsByAddress", [])) == 3_000_000


async def test_gives_up_on_a_node_that_never_answers(monkeypatch):
    monkeypatch.setattr(rpc, "ANSWER_TIMEOUT_SECONDS", 0.05)

    async def silence(ws, *_):
        await ws.wait_closed()

    server, client = await serve(silence)
    async with server:
        with pytest.raises(rpc.NimiqWalletRPCError, match="no answer"):
            await client._call("getBlockNumber", [])
