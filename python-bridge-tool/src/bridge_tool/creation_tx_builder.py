"""Nimiq oracle and bridge creations, built and signed in this process (§ 6.4).

`init` sends them raw, like every other transaction the tool sends, so the Nimiq key never leaves
the process. A creation is an Extended transaction from a Basic account with the contract-creation
flag. Its recipient is the new account's address, the first 20 bytes of the Blake2b-256 hash of its
content with an all-zero recipient (`Transaction::contract_creation_address`). Its
`recipient_data` is the postcard serialization of the account type's `CreationTransactionData`:

    oracle: owner (20 bytes), hash_count (u16, varint), hash_algorithm (one byte)
    bridge: owner (20 bytes), oracle (20 bytes), source_chain_id (u32, varint), ChainConfig
"""

from __future__ import annotations

import struct
from dataclasses import dataclass

from .bridge_tx_builder import signature_proof, varint
from .nimiq_transaction import (
    blake2b_hash,
    private_key_to_public_key,
    public_key_to_address,
    sign_transaction,
)

_ACCOUNT_BASIC = 0
ACCOUNT_ORACLE = 4
ACCOUNT_BRIDGE = 5

_TX_FORMAT_EXTENDED = 1
_TX_FLAG_CONTRACT_CREATION = 0b1

# `HashType` in binary formats: the tag of `AnyHash`'s algorithm.
_HASH_TYPES = {"blake2b": 1, "sha256": 3, "sha512": 4, "keccak256": 5}


@dataclass(frozen=True)
class SignedCreation:
    transaction: bytes  # the wire format for `sendRawTransaction`
    hash: bytes  # the transaction hash the network reports for it
    contract: bytes  # the address of the account it creates


def oracle_creation_data(owner: bytes, hash_count: int, hash_algorithm: str) -> bytes:
    """The oracle's `CreationTransactionData`."""
    if len(owner) != 20:
        raise ValueError(f"owner must be 20 bytes, got {len(owner)}")
    if not 0 < hash_count < 2**16:
        raise ValueError(f"hash_count must be a positive u16, got {hash_count}")
    if hash_algorithm not in _HASH_TYPES:
        raise ValueError(f"unknown hash algorithm {hash_algorithm!r}")
    return owner + varint(hash_count) + bytes([_HASH_TYPES[hash_algorithm]])


def bridge_creation_data(
    owner: bytes, oracle: bytes, source_chain_id: int, chain_config: bytes
) -> bytes:
    """The bridge's `CreationTransactionData`; `chain_config` is a serialized `ChainConfig`."""
    if len(owner) != 20 or len(oracle) != 20:
        raise ValueError("owner and oracle must be 20 bytes")
    if not 0 < source_chain_id < 2**32:
        raise ValueError(f"source_chain_id must be a positive u32, got {source_chain_id}")
    if not chain_config:
        raise ValueError("chain_config is empty")
    return owner + oracle + varint(source_chain_id) + chain_config


def _content(
    sender: bytes,
    recipient: bytes,
    recipient_type: int,
    recipient_data: bytes,
    value_luna: int,
    fee_luna: int,
    validity_start_height: int,
    network_id: int,
) -> bytes:
    """core-rs `Transaction::serialize_content()` of a creation sent from a Basic account."""
    return (
        struct.pack(">H", len(recipient_data))
        + recipient_data
        + sender
        + bytes([_ACCOUNT_BASIC])
        + recipient
        + bytes([recipient_type])
        + struct.pack(">QQI", value_luna, fee_luna, validity_start_height)
        + bytes([network_id, _TX_FLAG_CONTRACT_CREATION])
        + varint(0)  # sender_data: empty
    )


def build_signed_creation(
    sender_private_key_hex: str,
    recipient_type: int,
    recipient_data: bytes,
    value_luna: int,
    fee_luna: int,
    validity_start_height: int,
    network_id: int,
) -> SignedCreation:
    """Build and sign the creation of an oracle or bridge, paid by the key's Basic account."""
    if recipient_type not in (ACCOUNT_ORACLE, ACCOUNT_BRIDGE):
        raise ValueError(f"only oracles and bridges are created here, not type {recipient_type}")
    if not 0 < value_luna < 2**64:
        raise ValueError(f"value must be a positive u64, got {value_luna}")
    if not 0 <= fee_luna < 2**64 - value_luna:
        raise ValueError(f"value {value_luna} and fee {fee_luna} must fit a u64 sum")
    if not 0 <= validity_start_height < 2**32:
        raise ValueError("validity_start_height must fit in u32")
    if not 0 <= network_id < 2**8:
        raise ValueError(f"network_id must fit in u8, got {network_id}")
    if len(recipient_data) >= 2**16:
        raise ValueError("recipient_data must fit a u16 length")

    sender = public_key_to_address(private_key_to_public_key(sender_private_key_hex))

    def content(recipient: bytes) -> bytes:
        return _content(
            sender,
            recipient,
            recipient_type,
            recipient_data,
            value_luna,
            fee_luna,
            validity_start_height,
            network_id,
        )

    contract = blake2b_hash(content(bytes(20)))[:20]
    signed_content = content(contract)
    public_key, signature = sign_transaction(signed_content, sender_private_key_hex)
    proof = signature_proof(public_key, signature)
    transaction = (
        bytes([_TX_FORMAT_EXTENDED])
        + sender
        + bytes([_ACCOUNT_BASIC])
        + varint(0)  # sender_data: empty
        + contract
        + bytes([recipient_type])
        + varint(len(recipient_data))
        + recipient_data
        + struct.pack(">QQI", value_luna, fee_luna, validity_start_height)
        + bytes([network_id, _TX_FLAG_CONTRACT_CREATION])
        + varint(len(proof))
        + proof
    )
    return SignedCreation(transaction, blake2b_hash(signed_content), contract)
