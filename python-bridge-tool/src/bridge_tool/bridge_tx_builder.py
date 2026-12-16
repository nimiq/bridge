"""Byte-exact Nimiq burn releases (§ 3.2, § 6.4).

A release is an Extended transaction from the bridge account (type 5) to the target. Its
`sender_data` is core-rs `OutgoingBridgeTransactionData`: the record, an
`AnyMerkleProof::Blake2bPath` through the tree and buffer levels, the oracle index, and the
target's `SignatureProof`. The target signs the transaction's content with that proof zeroed.
"""

import struct
from dataclasses import dataclass

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from .burn_tree import U64_MAX, PathNode
from .nimiq_transaction import blake2b_hash

BLAKE2B_PATH = 3  # AnyMerkleProof::Blake2bPath
BASIC = 0  # AccountType::Basic
BRIDGE = 5  # AccountType::Bridge
EXTENDED = 1  # Extended wire format
# Ed25519 tag, public key, empty Merkle path, signature: all zero.
EMPTY_SIGNATURE_PROOF = bytes(98)


def varint(value: int) -> bytes:
    """LEB128, as postcard writes lengths and integers."""
    out = bytearray()
    while value >= 0x80:
        out.append(value & 0x7F | 0x80)
        value >>= 7
    return bytes(out + bytes([value]))


def serialize_path(path: list[PathNode]) -> bytes:
    """The variant, the node count (u8), the left bits (first node in the high bit) and the
    siblings, each behind its length. An empty path is the count alone."""
    if len(path) > 0xFF:
        raise ValueError(f"a Merkle path holds at most 255 nodes, got {len(path)}")
    out = bytes([BLAKE2B_PATH, len(path)])
    if not path:
        return out
    bits = bytearray(-(-len(path) // 8))
    for i, node in enumerate(path):
        if len(node.hash) != 32:
            raise ValueError(f"path node {i} is {len(node.hash)} bytes, expected 32")
        if node.left:
            bits[i // 8] |= 0x80 >> (i % 8)
    siblings = b"".join(node.hash for node in path)
    return out + varint(len(bits)) + bits + varint(len(path)) + siblings


def signature_proof(public_key: bytes, signature: bytes) -> bytes:
    """An Ed25519 `SignatureProof` with no Merkle path and no WebAuthn fields."""
    if len(public_key) != 32 or len(signature) != 64:
        raise ValueError("an Ed25519 proof takes a 32-byte key and a 64-byte signature")
    return bytes([0]) + public_key + varint(0) + signature


def sender_data(record: bytes, path: list[PathNode], oracle_index: int, proof: bytes) -> bytes:
    return varint(len(record)) + record + serialize_path(path) + varint(oracle_index) + proof


def release_value(amount: int, fee: int) -> int:
    """`value = amount − fee`. Nimiq rejects a zero-value release, so the fee must stay below."""
    if isinstance(fee, bool) or not isinstance(fee, int):
        raise ValueError(f"fee must be a whole number of luna, got {fee!r}")
    if fee < 0:
        raise ValueError(f"fee must not be negative, got {fee}")
    if fee >= amount:
        raise ValueError(f"fee {fee} must be strictly below the released amount {amount} luna")
    return amount - fee


def public_key_of(private_key: bytes) -> bytes:
    return (
        Ed25519PrivateKey.from_private_bytes(private_key)
        .public_key()
        .public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
    )


def address_of(public_key: bytes) -> bytes:
    return blake2b_hash(public_key)[:20]


@dataclass(frozen=True)
class SignedRelease:
    transaction: bytes
    hash: bytes  # blake2b of the signed content, the Nimiq transaction hash


@dataclass(frozen=True)
class Release:
    bridge: bytes
    target: bytes
    record: bytes
    path: tuple[PathNode, ...]
    oracle_index: int
    value: int
    fee: int
    validity_start_height: int
    network_id: int

    def __post_init__(self):
        if len(self.bridge) != 20 or len(self.target) != 20:
            raise ValueError("bridge and target must be 20-byte addresses")
        if not 0 < self.value <= U64_MAX or not 0 <= self.fee <= U64_MAX - self.value:
            raise ValueError(f"value {self.value} and fee {self.fee} must fit a u64 sum")

    def sender_data(self, proof: bytes = EMPTY_SIGNATURE_PROOF) -> bytes:
        return sender_data(self.record, list(self.path), self.oracle_index, proof)

    def content(self, proof: bytes = EMPTY_SIGNATURE_PROOF) -> bytes:
        """`Transaction::serialize_content`, the message the target signs."""
        data = self.sender_data(proof)
        return (
            struct.pack(">H", 0)  # recipient_data length
            + self.bridge
            + bytes([BRIDGE])
            + self.target
            + bytes([BASIC])
            + struct.pack(
                ">QQIBB", self.value, self.fee, self.validity_start_height, self.network_id, 0
            )
            + varint(len(data))
            + data
        )

    def sign(self, private_key: bytes) -> SignedRelease:
        """Sign as the target; consensus requires the release's signer to be the target."""
        public_key = public_key_of(private_key)
        if address_of(public_key) != self.target:
            raise ValueError(
                f"the key signs for {address_of(public_key).hex()}, but the release pays "
                f"{self.target.hex()}: only the target can sign its release"
            )
        signature = Ed25519PrivateKey.from_private_bytes(private_key).sign(self.content())
        proof = signature_proof(public_key, signature)
        data = self.sender_data(proof)
        transaction = (
            bytes([EXTENDED])
            + self.bridge
            + bytes([BRIDGE])
            + varint(len(data))
            + data
            + self.target
            + bytes([BASIC])
            + varint(0)  # recipient_data
            + struct.pack(
                ">QQIBB", self.value, self.fee, self.validity_start_height, self.network_id, 0
            )
            + varint(0)  # proof: the signature is in sender_data
        )
        return SignedRelease(transaction=transaction, hash=blake2b_hash(self.content(proof)))
