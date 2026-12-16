"""Local checks of a lock's mint proof, mirroring what `EvmBridge.mint` verifies.

A mint proves a lock in three segments: a history-tree (MMR) proof from the lock's leaf to a
macro header's `history_root`, the header bytes whose Blake2b-256 hash is the block hash, and a
ring segment from the block hash to the oracle slot's current value. The functions here follow
`evm/bridge/contracts/4_MmrVerifier.sol` and `2_NimiqUtils.sol` step for step, so the tool can
refuse a proof the contract would reject before spending gas on it.
"""

from __future__ import annotations

import struct
from dataclasses import dataclass

from .nimiq_transaction import blake2b_hash

ACCOUNT_TYPE_BRIDGE = 5
LOCK_DATA_LENGTH = 56
ZERO_HASH = bytes(32)

# Every header version starts with the network id (1 byte) and the version (2 bytes).
_OFF_NETWORK = 0
_OFF_VERSION = 1

# Encoding tags (core-rs serde/postcard).
_HISTORIC_DATA_BASIC = 0
_EXECUTED_OK = 0
_FORMAT_EXTENDED = 1

# core-rs `MAX_MMR_SIZE` on a 64-bit platform: `usize::MAX / 2`.
_MAX_MMR_SIZE = (2**64 - 1) // 2


class LockProofError(ValueError):
    """A lock, header or proof the bridge contract would reject."""


def leaf_hash(historic_tx: bytes) -> bytes:
    """Blake2b-256 of u64be(1) ++ historic transaction: the history-tree leaf."""
    return blake2b_hash(struct.pack(">Q", 1) + historic_tx)


# ---- History proof ------------------------------------------------------------------------------


@dataclass(frozen=True)
class HistoryProof:
    """A `getTransactionHistoryProof` result: one historic transaction and its MMR proof against
    the `history_root` of macro block `block_number`, the block the proof was requested for."""

    block_number: int
    mmr_size: int
    leaf_index: int
    nodes: tuple[bytes, ...]
    historic_transaction: bytes

    @classmethod
    def from_rpc(cls, data: dict, block_number: int) -> HistoryProof:
        """A proof the node served for macro block `block_number`."""
        return cls(
            block_number=int(block_number),
            mmr_size=int(data["mmrSize"]),
            leaf_index=int(data["leafIndex"]),
            nodes=tuple(_hash_from_hex(n) for n in data["nodes"]),
            historic_transaction=bytes.fromhex(_strip0x(data["historicTransaction"])),
        )

    def to_rpc(self) -> dict:
        """The RPC's JSON shape, for storing a proof next to its lock and macro block number."""
        return {
            "mmrSize": self.mmr_size,
            "leafIndex": self.leaf_index,
            "nodes": [n.hex() for n in self.nodes],
            "historicTransaction": self.historic_transaction.hex(),
        }

    @property
    def leaf(self) -> bytes:
        return leaf_hash(self.historic_transaction)

    def root(self) -> bytes:
        return mmr_root(self.leaf, self.mmr_size, self.leaf_index, list(self.nodes))


def _strip0x(value: str) -> str:
    return value[2:] if value.startswith(("0x", "0X")) else value


def _hash_from_hex(value: str) -> bytes:
    raw = bytes.fromhex(_strip0x(value))
    if len(raw) != 32:
        raise LockProofError(f"expected a 32-byte hash, got {len(raw)} bytes")
    return raw


# ---- MMR verification (core-rs nimiq-mmr, one leaf) --------------------------------------------


@dataclass(frozen=True)
class _Position:
    index: int
    height: int
    right: bool


def _popcount(v: int) -> int:
    return bin(v).count("1")


def _all_ones(n: int) -> bool:
    return n != 0 and ((n + 1) & n) == 0


def _index_to_height(index: int) -> int:
    index += 1  # 1-based indexing
    while not _all_ones(index):
        index -= (1 << (index.bit_length() - 1)) - 1
    return _popcount(index) - 1


def _from_index(index: int) -> _Position:
    height = _index_to_height(index)
    return _Position(index, height, _index_to_height(index + 1) > height)


def _sibling(p: _Position) -> _Position:
    offset = (2 << p.height) - 1
    return _Position(p.index - offset if p.right else p.index + offset, p.height, not p.right)


def _parent(p: _Position) -> _Position:
    index = p.index + 1 if p.right else p.index + (2 << p.height)
    return _Position(index, p.height + 1, _index_to_height(index + 1) > p.height + 1)


def _left_child(p: _Position) -> _Position | None:
    if p.height == 0:
        return None
    return _Position(p.index - (1 << p.height), p.height - 1, False)


def _num_leaves(p: _Position) -> int:
    return 1 << p.height


def _first_peak(size: int) -> _Position | None:
    if size == 0:
        return None
    # The first peak is at position 2^n - 2 for the largest n with 2^n - 1 <= size.
    k = 1
    while k - 1 <= size:
        k *= 2
    one_based = (k >> 1) - 1
    return _Position(one_based - 1, _popcount(one_based) - 1, False)


def _next_peak(current: _Position, size: int) -> _Position | None:
    # The right sibling of a peak is never in the MMR: descend left until inside it.
    candidate = _left_child(_sibling(current))
    while candidate is not None and candidate.index > size - 1:
        candidate = _left_child(candidate)
    return candidate


def _merge(left: bytes, right: bytes, prefix: int) -> bytes:
    return blake2b_hash(struct.pack(">Q", prefix) + left + right)


def _root_for_peak(
    peak: _Position, position: _Position, hash_: bytes, nodes: list[bytes], next_node: int
) -> tuple[bytes, int]:
    # A leaf under a peak is at most 63 levels below it.
    for _ in range(64):
        if position.index == peak.index:
            return hash_, next_node
        if next_node >= len(nodes):
            raise LockProofError("invalid history proof")
        sibling = nodes[next_node]
        next_node += 1
        parent = _parent(position)
        if position.right:
            hash_ = _merge(sibling, hash_, _num_leaves(parent))
        else:
            hash_ = _merge(hash_, sibling, _num_leaves(parent))
        position = parent
    raise LockProofError("invalid history proof")


def mmr_root(leaf: bytes, mmr_size: int, leaf_index: int, nodes: list[bytes]) -> bytes:
    """The root of the history tree a core-rs proof of one leaf describes.

    `mmr_size` counts MMR nodes, not leaves; `leaf_index` counts leaves from 0. Raises
    `LockProofError` for any proof core-rs (and the contract) rejects.
    """
    if mmr_size > _MAX_MMR_SIZE:
        raise LockProofError("invalid history proof")
    if leaf_index >= mmr_size:
        raise LockProofError("invalid leaf")
    leaf_pos = _from_index(2 * leaf_index - _popcount(leaf_index))
    if leaf_pos.index >= mmr_size:
        raise LockProofError("invalid leaf")

    # core-rs shortcut for a tree of size 1: the leaf is the root. core-rs does not look at the
    # nodes here, but a proof of a lone leaf has none, so the contract rejects any.
    if mmr_size == 1 and leaf_pos.index == 0:
        if nodes:
            raise LockProofError("invalid history proof")
        return leaf

    peaks: list[list] = []  # [hash, leaves under it], left to right
    next_node = 0
    leaf_used = False
    peak = _first_peak(mmr_size)
    while peak is not None:
        if not leaf_used and leaf_pos.index <= peak.index:
            peak_hash, next_node = _root_for_peak(peak, leaf_pos, leaf, nodes, next_node)
            peaks.append([peak_hash, _num_leaves(peak)])
            leaf_used = True
        elif next_node < len(nodes):
            # A peak without the leaf takes one proof node.
            peaks.append([nodes[next_node], _num_leaves(peak)])
            next_node += 1
        elif peaks:
            # No node left: the prover bagged this peak into the previous proof node.
            peaks[-1][1] += _num_leaves(peak)
        else:
            break
        peak = _next_peak(peak, mmr_size)

    if not leaf_used or next_node != len(nodes):
        raise LockProofError("invalid history proof")

    # Bagging, right to left.
    root, root_leaves = peaks[-1]
    for peak_hash, leaves in reversed(peaks[:-1]):
        root_leaves += leaves
        root = _merge(peak_hash, root, root_leaves)
    return root


# ---- Lock parsing -------------------------------------------------------------------------------


@dataclass(frozen=True)
class Lock:
    """A lock, as read from a successful historic transaction."""

    historic_network_id: int
    block_number: int
    block_time: int
    sender: bytes
    recipient: bytes
    value: int
    fee: int
    validity_start_height: int
    network_id: int
    nonce: int
    destination: bytes
    evm_chain_id: int
    evm_bridge: bytes


class _Reader:
    def __init__(self, raw: bytes):
        self.raw = raw
        self.at = 0

    def byte(self) -> int:
        if self.at >= len(self.raw):
            raise LockProofError("truncated")
        b = self.raw[self.at]
        self.at += 1
        return b

    def take(self, n: int) -> bytes:
        if self.at + n > len(self.raw):
            raise LockProofError("truncated")
        out = self.raw[self.at : self.at + n]
        self.at += n
        return out

    def leb128(self, bits: int) -> int:
        """Canonical unsigned LEB128 of at most `bits` bits, as postcard writes it."""
        v = 0
        for i in range((bits + 6) // 7):
            b = self.byte()
            v |= (b & 0x7F) << (7 * i)
            if b & 0x80 == 0:
                if i != 0 and b == 0:
                    raise LockProofError("non-canonical LEB128")
                if v >> bits:
                    raise LockProofError("LEB128 overflow")
                return v
        raise LockProofError("LEB128 overflow")


def parse_lock(raw: bytes, nimiq_bridge: bytes) -> Lock:
    """Parse a serialized historic transaction and require it to be a lock.

    Accepts only `HistoricTransactionData::Basic(ExecutedTransaction::Ok(tx))` with `tx` in the
    Extended format, sent to `nimiq_bridge` with recipient type Bridge, `flags == 0`, a sender
    other than `nimiq_bridge` and exactly 56 bytes of recipient data. Everything else raises `LockProofError`, as it reverts in
    the contract. `sender_data` and `proof` are skipped by length.
    """
    r = _Reader(raw)
    historic_network_id = r.byte()
    block_number = r.leb128(32)
    block_time = r.leb128(64)
    if r.leb128(32) != _HISTORIC_DATA_BASIC:
        raise LockProofError("not a transaction")
    if r.leb128(32) != _EXECUTED_OK:
        raise LockProofError("transaction failed")
    if r.leb128(32) != _FORMAT_EXTENDED:
        raise LockProofError("not the Extended format")

    sender = r.take(20)
    r.take(1)  # sender_type: any
    r.take(r.leb128(64))  # sender_data
    recipient = r.take(20)
    if r.byte() != ACCOUNT_TYPE_BRIDGE:
        raise LockProofError("recipient is not a bridge")
    if r.leb128(64) != LOCK_DATA_LENGTH:
        raise LockProofError("recipient data is not 56 bytes")
    data = r.take(LOCK_DATA_LENGTH)

    value, fee, validity_start_height = struct.unpack(">QQI", r.take(20))
    network_id = r.byte()
    if r.byte() != 0:
        raise LockProofError("flags are not zero")
    r.take(r.leb128(64))  # proof
    if r.at != len(raw):
        raise LockProofError("trailing bytes")
    if recipient != nimiq_bridge:
        raise LockProofError("lock is to another bridge")
    if sender == nimiq_bridge:
        raise LockProofError("sender is the bridge")

    return Lock(
        historic_network_id=historic_network_id,
        block_number=block_number,
        block_time=block_time,
        sender=sender,
        recipient=recipient,
        value=value,
        fee=fee,
        validity_start_height=validity_start_height,
        network_id=network_id,
        nonce=int.from_bytes(data[0:8], "big"),
        destination=data[8:28],
        evm_chain_id=int.from_bytes(data[28:36], "big"),
        evm_bridge=data[36:56],
    )


# ---- Macro headers ------------------------------------------------------------------------------


@dataclass(frozen=True)
class HeaderFormat:
    """Where a header version puts its fields: the EVM oracle's `headerFormat(version)`, byte
    offsets into a header of exactly `header_length` bytes."""

    header_length: int
    block_number: int
    timestamp: int
    parent_election_hash: int
    state_root: int
    history_root: int


@dataclass(frozen=True)
class MacroHeader:
    """The fields of a macro header the tool reads."""

    raw: bytes
    network_id: int
    version: int
    block_number: int
    timestamp: int
    parent_election_hash: bytes
    history_root: bytes

    @property
    def block_hash(self) -> bytes:
        return blake2b_hash(self.raw)


def header_version(raw: bytes) -> int:
    """The version of a macro header, which selects the format to read the rest with."""
    if len(raw) < _OFF_VERSION + 2:
        raise LockProofError("header too short for a version")
    return int.from_bytes(raw[_OFF_VERSION : _OFF_VERSION + 2], "big")


def parse_macro_header(raw: bytes, fmt: HeaderFormat) -> MacroHeader:
    """Read `raw` with the format of its version, as the bridge contract does."""
    if len(raw) != fmt.header_length:
        raise LockProofError(f"header length is not {fmt.header_length}")
    return MacroHeader(
        raw=raw,
        network_id=raw[_OFF_NETWORK],
        version=header_version(raw),
        block_number=int.from_bytes(raw[fmt.block_number : fmt.block_number + 4], "big"),
        timestamp=int.from_bytes(raw[fmt.timestamp : fmt.timestamp + 8], "big"),
        parent_election_hash=raw[fmt.parent_election_hash : fmt.parent_election_hash + 32],
        history_root=raw[fmt.history_root : fmt.history_root + 32],
    )


def check_lock_proof(
    proof: HistoryProof,
    header: bytes,
    fmt: HeaderFormat,
    nimiq_bridge: bytes,
    nimiq_network_id: int,
) -> tuple[Lock, MacroHeader]:
    """Check the first two proof segments and the lock itself, as the contract does.

    The header is read with `fmt`, the format of its version. The MMR proof must lead to the
    header's `history_root`, and the header must be the macro block the proof was requested for.
    The record must parse as a lock to `nimiq_bridge`, and the transaction, record and header must
    all carry `nimiq_network_id`.
    """
    parsed = parse_macro_header(header, fmt)
    if parsed.block_number != proof.block_number:
        raise LockProofError(
            f"header is block {parsed.block_number}, the proof is against {proof.block_number}"
        )
    if proof.root() != parsed.history_root:
        raise LockProofError("history proof does not match the header")
    lock = parse_lock(proof.historic_transaction, nimiq_bridge)
    networks = {lock.network_id, lock.historic_network_id, parsed.network_id}
    if networks != {nimiq_network_id}:
        raise LockProofError(f"wrong Nimiq network: expected {nimiq_network_id}, got {networks}")
    return lock, parsed


# ---- Oracle ring --------------------------------------------------------------------------------


@dataclass(frozen=True)
class SlotWrite:
    """One `Submitted` event of the EVM oracle."""

    index: int
    height: int
    block_hash: bytes
    new_entry: bytes


def ring_indices(index: int, window: int, next_index: int) -> list[int]:
    """The oracle writes a ring segment for `index` is built from: the slot's previous write (if
    any), `index` itself, and every later write to the slot below `next_index`."""
    previous = [index - window] if index >= window else []
    return previous + list(range(index, next_index, window))


def ring_segment(index: int, window: int, next_index: int, writes: dict[int, SlotWrite]) -> list:
    """[slot value before `index`, every block hash written to the slot since]."""
    before = writes[index - window].new_entry if index >= window else ZERO_HASH
    later = [writes[j].block_hash for j in range(index + window, next_index, window)]
    return [before, *later]


def ring_fold(block_hash: bytes, ring: list[bytes]) -> bytes:
    """The slot value a ring segment leads to from `block_hash`, as the contract folds it."""
    if not ring:
        raise LockProofError("empty ring proof")
    acc = blake2b_hash(ring[0] + block_hash)
    for node in ring[1:]:
        acc = blake2b_hash(acc + node)
    return acc
