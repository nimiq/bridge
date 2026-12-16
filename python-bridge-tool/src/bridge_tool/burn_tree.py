"""The record tree and the Nimiq oracle's ring buffer, rebuilt from public chain data (§ 4.1, § 4.2).

The relayer commits every `DataForwarded` log of the EVM oracle, from any source, as the record
`source ++ data`, in block-then-log order. A leaf is `blake2b(blake2b(record))`, so no record can
pose as an inner node. The tree is core-rs `nimiq_utils::merkle` over Blake2b: each level splits at
`len.div_ceil(2)`, and a lone hash is its own root.

Each oracle write turns slot `i mod n` into `blake2b(old ++ value)`. A proof therefore runs from the
leaf through the tree levels, then the slot's value before the write (left), then every value
written to the slot since (right), and ends in the slot's current value.

A release with the relayer's proof only folds it (`fold`). `RecordTree` and `OracleRing` are built
per call, and only for `--self-relay`; nothing is kept.
"""

from dataclasses import dataclass
from functools import lru_cache

from .nimiq_transaction import blake2b_hash

RECORD_SIZE = 156
U64_MAX = 2**64 - 1


def record_leaf(record: bytes) -> bytes:
    return blake2b_hash(blake2b_hash(record))


@dataclass(frozen=True)
class PathNode:
    """A sibling hash, and whether it is the left operand."""

    hash: bytes
    left: bool


def compute_root(hashes: list[bytes]) -> bytes:
    """`compute_root_from_hashes`: a lone hash is its own root."""
    if not hashes:
        raise ValueError("an empty tree has no root")
    if len(hashes) == 1:
        return hashes[0]
    mid = -(-len(hashes) // 2)
    return blake2b_hash(compute_root(hashes[:mid]) + compute_root(hashes[mid:]))


def tree_path(hashes: list[bytes], index: int) -> list[PathNode]:
    """`MerklePath::new`: the siblings of `hashes[index]`, leaf level first."""
    if not 0 <= index < len(hashes):
        raise IndexError(f"leaf {index} out of range for {len(hashes)} leaves")
    if len(hashes) == 1:
        return []
    mid = -(-len(hashes) // 2)
    if index < mid:
        return tree_path(hashes[:mid], index) + [PathNode(compute_root(hashes[mid:]), False)]
    return tree_path(hashes[mid:], index - mid) + [PathNode(compute_root(hashes[:mid]), True)]


def fold(value: bytes, path: list[PathNode]) -> bytes:
    """`MerklePath::compute_root`, which consensus compares with the oracle slot."""
    for node in path:
        value = blake2b_hash(node.hash + value) if node.left else blake2b_hash(value + node.hash)
    return value


@dataclass(frozen=True)
class Burn:
    """A record in the EvmBridge's burn layout (§ 6.2)."""

    source: bytes
    target: bytes
    nonce: int
    amount_luna: int
    chain_id: int
    nimiq_bridge: bytes

    @classmethod
    def parse(cls, record: bytes) -> "Burn":
        if len(record) != RECORD_SIZE:
            raise ValueError(f"a burn record is {RECORD_SIZE} bytes, got {len(record)}")
        return cls(
            source=record[0:20],
            target=record[20:40],
            nonce=int.from_bytes(record[40:72], "big"),
            amount_luna=int.from_bytes(record[72:104], "big"),
            chain_id=int.from_bytes(record[104:136], "big"),
            nimiq_bridge=record[136:156],
        )


@dataclass(frozen=True)
class ForwardedRecord:
    """One `DataForwarded` log, as the record `source ++ data`."""

    record: bytes
    tx_hash: str
    block_number: int
    log_index: int

    @property
    def leaf(self) -> bytes:
        return record_leaf(self.record)


def _same_tx(a: str, b: str) -> bool:
    return a.lower().removeprefix("0x") == b.lower().removeprefix("0x")


class RecordTree:
    """Every forwarded record in block-then-log order, with roots and paths for any prefix.

    The relayer's roots are roots of prefixes of whole blocks: it stores a block range's records at
    once and rebuilds the tree over every record it has stored.
    """

    def __init__(self, records: list[ForwardedRecord]):
        unique = {(r.tx_hash.lower().removeprefix("0x"), r.log_index): r for r in records}
        self.records = sorted(unique.values(), key=lambda r: (r.block_number, r.log_index))
        self._leaves = [r.leaf for r in self.records]
        self._range_root = lru_cache(maxsize=None)(self._compute_range_root)

    def __len__(self) -> int:
        return len(self.records)

    def block_prefixes(self) -> list[int]:
        """The sizes of the prefixes that end a block, ascending: those a relayer writes roots of."""
        return [
            k + 1
            for k, record in enumerate(self.records)
            if k + 1 == len(self.records) or self.records[k + 1].block_number != record.block_number
        ]

    def _compute_range_root(self, start: int, end: int) -> bytes:
        if end - start == 1:
            return self._leaves[start]
        mid = start - (-(end - start) // 2)
        return blake2b_hash(self._range_root(start, mid) + self._range_root(mid, end))

    def root(self, size: int | None = None) -> bytes:
        size = len(self) if size is None else size
        if not 0 < size <= len(self):
            raise ValueError(f"no prefix of {size} records in a tree of {len(self)}")
        return self._range_root(0, size)

    def path(self, position: int, size: int | None = None) -> list[PathNode]:
        """`tree_path` over the first `size` records, from the cached subtree roots."""
        size = len(self) if size is None else size
        if not 0 <= position < size <= len(self):
            raise IndexError(f"record {position} is not in a prefix of {size}")
        nodes = []
        start, end = 0, size
        while end - start > 1:
            mid = start - (-(end - start) // 2)
            if position < mid:
                nodes.append(PathNode(self._range_root(mid, end), False))
                end = mid
            else:
                nodes.append(PathNode(self._range_root(start, mid), True))
                start = mid
        return nodes[::-1]

    def positions_of(self, tx_hash: str) -> list[int]:
        return [k for k, r in enumerate(self.records) if _same_tx(r.tx_hash, tx_hash)]

    def newest_covering(self, written: list[bytes], position: int) -> tuple[int, int] | None:
        """The newest oracle index whose value is the root of a prefix containing `position`.

        Returns `(index, prefix size)`. Roots are published with growing prefixes, so prefix roots
        are computed from the longest down, only until the newest value is found.
        """
        roots: dict[bytes, int] = {}
        size = len(self)
        for index in range(len(written) - 1, -1, -1):
            while written[index] not in roots and size > position:
                roots[self.root(size)] = size
                size -= 1
            if written[index] in roots:
                return index, roots[written[index]]
        return None


def ring_write(slot: bytes, value: bytes) -> bytes:
    return blake2b_hash(slot + value)


class OracleRing:
    """The Nimiq oracle's ring buffer, replayed from every value written to it, oldest first."""

    def __init__(self, hash_count: int, written: list[bytes]):
        if hash_count < 1:
            raise ValueError("an oracle holds at least one slot")
        self.hash_count = hash_count
        self.written = list(written)
        self.slots = [bytes(32)] * hash_count
        self._before: list[bytes] = []
        for index, value in enumerate(self.written):
            slot = index % hash_count
            self._before.append(self.slots[slot])
            self.slots[slot] = ring_write(self.slots[slot], value)

    @property
    def latest_index(self) -> int | None:
        return len(self.written) - 1 if self.written else None

    def segment(self, index: int) -> list[PathNode]:
        """Buffer levels from the value written at `index` to its slot's current value."""
        if not 0 <= index < len(self.written):
            raise IndexError(f"index {index} has not been written")
        later = self.written[index + self.hash_count :: self.hash_count]
        return [PathNode(self._before[index], True)] + [PathNode(v, False) for v in later]

    def slot_value(self, index: int) -> bytes:
        return self.slots[index % self.hash_count]
