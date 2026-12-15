"""Locks and releases go through `pushTransaction`, whose refusals mean the transaction was not
sent. The errors are the ones a core-rs node answers with."""

import json
from unittest.mock import Mock

import pytest

from bridge_tool.config import BridgeConfig
from bridge_tool.errors import NimiqClientError, TransactionRefusedError
from bridge_tool.nimiq_client import NimiqClient

TX = bytes.fromhex("01ab")
HASH = "cd" * 32

POOR = {
    "code": -32603,
    "message": "Internal error",
    "data": "Mempool rejected transaction: Transaction cannot be applied to sender account: "
    "Insufficient funds: needed 1, but has balance 0",
}
UNSERVED = {
    "code": -32601,
    "message": "Method not found",
    "data": "Method does not exist: pushTransaction",
}
# After the mempool took it, so it may still be included.
UNPUBLISHED = {"code": -32603, "message": "Internal error", "data": "No peers subscribed to topic"}


class Socket:
    """A node's websocket that gives every request the same answer."""

    def __init__(self, **answer):
        self.answer = answer
        self.requests: list[dict] = []

    async def send(self, text):
        self.requests.append(json.loads(text))

    async def recv(self):
        return json.dumps({"jsonrpc": "2.0", "id": 1, **self.answer})

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        return False


@pytest.fixture(params=["send_raw_lock", "send_release"])
def push(request, monkeypatch):
    """Sends `TX` as a lock or as a release to a node with the given answer."""

    async def _push(**answer):
        config = Mock(spec=BridgeConfig)
        config.nimiq_rpc_url = "ws://unused"
        config.nimiq_private_key = "0x" + "11" * 32
        config.nimiq_oracle_address = config.nimiq_bridge_address = None
        config.network_id = "testnet"
        client = NimiqClient(config)
        client.ws = socket = Socket(**answer)
        monkeypatch.setattr(
            "bridge_tool.nimiq_rpc_wallet_ws.websockets.connect", lambda _, **options: socket
        )
        return await getattr(client, request.param)(TX), socket.requests

    return _push


async def test_it_is_pushed_into_the_nodes_mempool(push):
    sent, requests = await push(result={"data": HASH, "metadata": None})
    assert sent == HASH
    assert [(r["method"], r["params"]) for r in requests] == [("pushTransaction", [TX.hex()])]


async def test_a_refusal_gives_the_mempools_reason(push):
    with pytest.raises(TransactionRefusedError) as e:
        await push(error=POOR)
    assert str(e.value) == (
        "Transaction cannot be applied to sender account: Insufficient funds: needed 1, but has "
        "balance 0"
    )


async def test_a_node_without_the_method_sent_nothing_and_the_error_names_it(push):
    with pytest.raises(TransactionRefusedError, match="full or history node.*allowed_methods"):
        await push(error=UNSERVED)


async def test_any_other_error_is_no_refusal(push):
    with pytest.raises(NimiqClientError, match="No peers subscribed") as e:
        await push(error=UNPUBLISHED)
    assert not isinstance(e.value, TransactionRefusedError)
