"""The lock builder against the core-rs vectors: same bytes, same transaction hash."""

import struct

import pytest

from bridge_tool.mint_tx_builder import (
    build_lock_recipient_data,
    build_signed_lock_transaction,
    serialize_lock_tx_content,
)
from bridge_tool.nimiq_transaction import blake2b_hash

from .evm_vectors import b, historic_transaction, rpc_history_proof

# The key core-rs's vector generator signs its locks with.
VECTOR_SENDER_KEY = "11" * 32


def recipient_data(e: dict) -> bytes:
    return build_lock_recipient_data(
        e["nonce"], b(e["destination"]), e["evmChainId"], b(e["evmBridge"])
    )


@pytest.mark.parametrize("name", ["lock", "lock_2"])
def test_signs_the_vector_locks_byte_for_byte(name):
    vector = historic_transaction(name)
    e = vector["expected"]
    tx, _, sender = build_signed_lock_transaction(
        sender_private_key_hex=VECTOR_SENDER_KEY,
        recipient_address=b(e["recipient"]),
        recipient_data=recipient_data(e),
        value_luna=e["value"],
        fee_luna=e["fee"],
        validity_start_height=e["validityStartHeight"],
        network_id=e["networkId"],
    )
    assert sender == b(e["sender"])
    # The historic transaction is the network id, block number and time, two enum tags, then
    # the transaction exactly as it was sent.
    historic = b(vector["serialized"])
    assert historic.endswith(tx)
    assert len(historic) - len(tx) == 13


def test_transaction_hash_is_the_one_the_node_reports():
    r = rpc_history_proof()
    e = r["lock"]["expected"]
    content = serialize_lock_tx_content(
        sender_address=b(e["sender"]),
        recipient_address=b(e["recipient"]),
        recipient_data=recipient_data(e),
        value_luna=e["value"],
        fee_luna=e["fee"],
        validity_start_height=e["validityStartHeight"],
        network_id=e["networkId"],
    )
    assert blake2b_hash(content) == b(r["lock"]["transactionHash"])


def test_recipient_data_layout():
    data = build_lock_recipient_data(7, b"\xaa" * 20, 80002, b"\xbb" * 20)
    assert data == struct.pack(">Q", 7) + b"\xaa" * 20 + struct.pack(">Q", 80002) + b"\xbb" * 20
    assert len(data) == 56


@pytest.mark.parametrize(
    "nonce,chain_id,destination,bridge",
    [
        (0, 1, b"\x00" * 20, b"\x00" * 20),
        (2**64, 1, b"\x00" * 20, b"\x00" * 20),
        (1, 2**64, b"\x00" * 20, b"\x00" * 20),
        (1, 1, b"\x00" * 19, b"\x00" * 20),
        (1, 1, b"\x00" * 20, b"\x00" * 21),
    ],
)
def test_recipient_data_rejects_out_of_range_fields(nonce, chain_id, destination, bridge):
    with pytest.raises(ValueError):
        build_lock_recipient_data(nonce, destination, chain_id, bridge)


def test_refuses_a_zero_value_lock():
    with pytest.raises(ValueError, match="value"):
        build_signed_lock_transaction(VECTOR_SENDER_KEY, b"\x01" * 20, b"", 0, 0, 1, 5)
