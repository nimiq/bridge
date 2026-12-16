"""Nimiq lock transaction builder.

A lock is an ordinary Extended transfer from a Basic account to the Nimiq bridge (recipient type
Bridge) whose 56-byte `recipient_data` names who may mint it and where:

    nonce (u64, big-endian)      the destination's next mint nonce on the EVM bridge
    destination (20 bytes)       the EVM account that may mint
    evm_chain_id (u64, big-endian)
    evm_bridge (20 bytes)        the EVM bridge contract that may mint it

Nimiq does not interpret any of it; `EvmBridge.mint` parses it from the lock's historic
transaction (`NimiqUtils.parseLock`).
"""

from __future__ import annotations

import struct

from .bridge_tx_builder import signature_proof, varint
from .nimiq_transaction import (
    blake2b_hash,
    private_key_to_public_key,
    public_key_to_address,
    sign_transaction,
)

_ACCOUNT_BASIC = 0
_ACCOUNT_BRIDGE = 5

_TX_FORMAT_EXTENDED = 1
_TX_FLAGS_NONE = 0


def build_lock_recipient_data(
    nonce: int, destination: bytes, evm_chain_id: int, evm_bridge: bytes
) -> bytes:
    """The 56-byte `recipient_data` of a lock."""
    if not 0 < nonce < 2**64:
        raise ValueError(f"nonce must be a positive u64, got {nonce}")
    if not 0 <= evm_chain_id < 2**64:
        raise ValueError(f"evm_chain_id must fit in u64, got {evm_chain_id}")
    if len(destination) != 20 or len(evm_bridge) != 20:
        raise ValueError("destination and evm_bridge must be 20 bytes")
    return struct.pack(">Q", nonce) + destination + struct.pack(">Q", evm_chain_id) + evm_bridge


def serialize_lock_tx_content(
    sender_address: bytes,
    recipient_address: bytes,
    recipient_data: bytes,
    value_luna: int,
    fee_luna: int,
    validity_start_height: int,
    network_id: int,
) -> bytes:
    """core-rs `Transaction::serialize_content()` of a lock: what the sender signs, and whose
    Blake2b-256 hash is the transaction hash."""
    if len(sender_address) != 20 or len(recipient_address) != 20:
        raise ValueError("Addresses must be 20 bytes")
    return (
        struct.pack(">H", len(recipient_data))
        + recipient_data
        + sender_address
        + bytes([_ACCOUNT_BASIC])
        + recipient_address
        + bytes([_ACCOUNT_BRIDGE])
        + struct.pack(">QQI", value_luna, fee_luna, validity_start_height)
        + bytes([network_id & 0xFF, _TX_FLAGS_NONE])
        + varint(0)  # sender_data: empty
    )


def build_signed_lock_transaction(
    sender_private_key_hex: str,
    recipient_address: bytes,
    recipient_data: bytes,
    value_luna: int,
    fee_luna: int,
    validity_start_height: int,
    network_id: int,
) -> tuple[bytes, bytes, bytes]:
    """Build and sign a lock in the Extended format.

    Returns:
        (tx_bytes, tx_hash, sender_address): the wire format for `sendRawTransaction`, the
        transaction hash the network will report for it, and the sender's address.
    """
    if not 0 < value_luna < 2**64:
        raise ValueError(f"value must be a positive u64, got {value_luna}")
    if not 0 <= fee_luna < 2**64:
        raise ValueError(f"fee must fit in u64, got {fee_luna}")
    if not 0 <= validity_start_height < 2**32:
        raise ValueError("validity_start_height must fit in u32")
    if len(recipient_address) != 20:
        raise ValueError(f"recipient_address must be 20 bytes, got {len(recipient_address)}")

    sender_address = public_key_to_address(private_key_to_public_key(sender_private_key_hex))

    content = serialize_lock_tx_content(
        sender_address=sender_address,
        recipient_address=recipient_address,
        recipient_data=recipient_data,
        value_luna=value_luna,
        fee_luna=fee_luna,
        validity_start_height=validity_start_height,
        network_id=network_id,
    )
    public_key, signature = sign_transaction(content, sender_private_key_hex)
    proof = signature_proof(public_key, signature)

    tx = (
        bytes([_TX_FORMAT_EXTENDED])
        + sender_address
        + bytes([_ACCOUNT_BASIC])
        + varint(0)  # sender_data: empty
        + recipient_address
        + bytes([_ACCOUNT_BRIDGE])
        + varint(len(recipient_data))
        + recipient_data
        + struct.pack(">QQI", value_luna, fee_luna, validity_start_height)
        + bytes([network_id & 0xFF, _TX_FLAGS_NONE])
        + varint(len(proof))
        + proof
    )
    return tx, blake2b_hash(content), sender_address
