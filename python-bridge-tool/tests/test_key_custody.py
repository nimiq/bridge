"""The tool signs every Nimiq transaction itself, `init`'s creations included: its key never reaches
the node, whose wallet would keep it (§ 6.4). The fake node relays a creation only after the checks
consensus makes, and records every request."""

import hashlib
import struct
from pathlib import Path
from unittest.mock import AsyncMock

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

import bridge_tool
from bridge_tool.address import bytes_to_nimiq_address, nimiq_address_to_bytes
from bridge_tool.config import BridgeConfig
from bridge_tool.errors import NimiqClientError
from bridge_tool.nimiq_client import NimiqClient
from bridge_tool.nimiq_release import ORACLE_MAX_HASH_COUNT, ORACLE_SLOT_DEPOSIT

from .test_init import (
    ANCHOR,
    CONTRACTS_CREATION_COST,
    EVM_BRIDGE,
    OPERATOR,
    OPERATOR_KEY,
    init_flow,
)

ACCOUNT_TYPES = {4: "oracle", 5: "bridge"}
BLAKE2B = 1  # HashType::Blake2b


def blake2b(data: bytes) -> bytes:
    return hashlib.blake2b(data, digest_size=32).digest()


def read_varint(data: bytes, at: int) -> tuple[int, int]:
    value = shift = 0
    while True:
        byte = data[at]
        value |= (byte & 0x7F) << shift
        at += 1
        if byte < 0x80:
            return value, at
        shift += 7


class FakeNode:
    """A Nimiq node's JSON-RPC as `init` uses it. A creation is relayed only if its recipient is
    the address the transaction derives and the sender's signature verifies; then, unless
    `creates` is off, the node holds the new account."""

    def __init__(self, head: int = ANCHOR):
        self.head = head
        self.requests: list[tuple[str, list]] = []
        operator = {"type": "basic", "balance": CONTRACTS_CREATION_COST}
        self.accounts: dict[bytes, dict] = {nimiq_address_to_bytes(OPERATOR): operator}
        self.created: dict[bytes, tuple[int, bytes, bytes, int]] = {}  # type, data, sender, value
        self.creates = True
        self.names: str | None = None  # the hash it reports, if not the transaction's

    async def call(self, method: str, params: list):
        self.requests.append((method, params))
        if method == "getBlockNumber":
            return self.head
        if method == "sendRawTransaction":
            return self._relay(bytes.fromhex(params[0]))
        if method == "getAccountByAddress":
            return self.accounts.get(nimiq_address_to_bytes(params[0]), {"type": "basic"})
        raise AssertionError(f"init made an RPC call this node does not serve: {method}")

    def _relay(self, tx: bytes) -> str:
        assert tx[0] == 1, "a creation is an Extended transaction"
        sender, sender_type = tx[1:21], tx[21]
        length, at = read_varint(tx, 22)
        sender_data, at = tx[at : at + length], at + length
        recipient, recipient_type = tx[at : at + 20], tx[at + 20]
        length, at = read_varint(tx, at + 21)
        data, at = tx[at : at + length], at + length
        value_fee_height, network_id, flags = tx[at : at + 20], tx[at + 20], tx[at + 21]
        length, at = read_varint(tx, at + 22)
        proof = tx[at : at + length]
        assert at + length == len(tx), "trailing bytes"

        def content(to: bytes) -> bytes:
            return (
                struct.pack(">H", len(data))
                + data
                + sender
                + bytes([sender_type])
                + to
                + bytes([recipient_type])
                + value_fee_height
                + bytes([network_id, flags])
                + bytes([len(sender_data)])
                + sender_data
            )

        assert flags & 1, "not a contract creation"
        assert recipient == blake2b(content(bytes(20)))[:20], "recipient is not the new account"
        assert proof[0] == 0 and proof[33] == 0 and len(proof) == 98, "not a plain Ed25519 proof"
        public_key, signature = proof[1:33], proof[34:98]
        assert blake2b(public_key)[:20] == sender, "the proof's key is not the sender's"
        Ed25519PublicKey.from_public_bytes(public_key).verify(signature, content(recipient))
        value = struct.unpack(">Q", value_fee_height[:8])[0]
        self.created[recipient] = (recipient_type, data, sender, value)
        if self.creates:
            account = {"type": ACCOUNT_TYPES[recipient_type]}
            if recipient_type == 5:
                account["oracleAddress"] = bytes_to_nimiq_address(data[20:40])
                account["sourceChainId"] = read_varint(data, 40)[0]
            self.accounts[recipient] = account
        return self.names or blake2b(content(recipient)).hex()


def client(node: FakeNode) -> tuple[NimiqClient, list[str]]:
    """A NimiqClient talking to `node`, and the events of its creations: each hash `on_sent` gets,
    and "waited" for each wait for a macro block."""
    config = BridgeConfig(
        nimiq_rpc_url="ws://localhost:8648",
        evm_rpc_url="http://localhost:8545",
        bridge_monitor_url="http://localhost:3000",
        network_id="testnet",
        nimiq_private_key="0x" + OPERATOR_KEY,
        evm_private_key="0x" + "42" * 32,
    )
    nimiq = NimiqClient(config)
    nimiq.rpc_wallet._call = node.call
    events: list[str] = []
    # Confirmation polls blocks; here a creation is final once relayed.
    nimiq.rpc_wallet.wait_for_transaction_confirmation = AsyncMock(
        side_effect=lambda tx_hash: events.append("waited") or {"number": node.head}
    )
    return nimiq, events


def assert_key_stayed(node: FakeNode) -> None:
    leaked = [method for method, params in node.requests if OPERATOR_KEY in repr(params).lower()]
    assert not leaked, f"the Nimiq private key went to the node in {leaked}"
    wallet = {method for method, _ in node.requests} & {"importRawKey", "unlockAccount"}
    assert not wallet, f"the node's wallet was used: {wallet}"


async def test_init_creates_both_contracts_owned_by_the_key_without_sending_it():
    node = FakeNode()
    flow = init_flow(ANCHOR)
    flow.nimiq_client, events = client(node)
    try:
        result = await flow.initialize_bridge()
    finally:
        # The harm first: whatever init did next, the key must not have reached the node.
        assert_key_stayed(node)

    oracle = nimiq_address_to_bytes(result["oracle_address"])
    bridge = nimiq_address_to_bytes(result["bridge_address"])
    assert set(node.created) == {oracle, bridge}
    operator = nimiq_address_to_bytes(OPERATOR)
    # The default oracle: core's most slots, 500 as a varint, and their deposit as its value.
    assert ORACLE_MAX_HASH_COUNT == 500
    deposit = 500 * ORACLE_SLOT_DEPOSIT
    assert node.created[oracle] == (4, operator + bytes([0xF4, 0x03, BLAKE2B]), operator, deposit)
    bridge_type, bridge_data, sender, _ = node.created[bridge]
    assert (bridge_type, sender) == (5, operator)
    assert bridge_data[:40] == operator + oracle, "owned by the key, proving against its oracle"
    assert bridge_data[-20:] == bytes.fromhex(EVM_BRIDGE[2:]), "the EvmBridge is its source"
    assert events == ["waited", "waited"], "each creation is final before init goes on"


async def test_the_hash_is_reported_before_the_wait():
    node = FakeNode()
    nimiq, events = client(node)
    await nimiq.deploy_oracle_contract(on_sent=events.append)
    # Errors redact every 64-hex string, so the hash reaches the operator through `on_sent`.
    assert len(events[0]) == 64 and events[1:] == ["waited"]


async def test_a_creation_that_creates_nothing_fails():
    node = FakeNode()
    node.creates = False
    nimiq, events = client(node)
    with pytest.raises(NimiqClientError, match="holds no oracle"):
        await nimiq.deploy_oracle_contract(on_sent=events.append)
    assert len(events[0]) == 64, "the creation is reported even so"


async def test_a_node_that_names_the_creation_otherwise_is_not_waited_for():
    node = FakeNode()
    node.names = "ab" * 32
    nimiq, events = client(node)
    with pytest.raises(NimiqClientError, match="The node names the bridge creation"):
        await nimiq.deploy_bridge_contract(OPERATOR, "00", 80002, on_sent=events.append)
    assert "waited" not in events
    assert_key_stayed(node)


def test_no_module_of_the_tool_can_hand_a_key_to_a_node():
    package = Path(bridge_tool.__file__).parent
    calls = {"importRawKey", "unlockAccount"}
    found = {
        f"{path.name}: {call}"
        for path in package.rglob("*.py")
        for call in calls
        if call in path.read_text()
    }
    assert not found, f"the tool names the node's wallet calls: {sorted(found)}"
