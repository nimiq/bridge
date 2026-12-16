"""Recompute the burn direction's commitments from primary chain data.

The relayer commits every `DataForwarded` log of the EVM oracle, from any source, and
rebuilds the record tree over all of them, so every root it attests is the root of a
*prefix* of the records the EVM chain shows. The Nimiq oracle's slots are Merkle nodes
over the values written to them, so the written values are replayed from the oracle's
`Update` transactions and checked against the slots it holds. Mapping each written
value back to its prefix lets a single-writer scenario assert strict exactly-once (Y-07,
Y-11, Y-16, Y-17), and a value no prefix produces is a fabricated root (Y-14).

Proofs built here are the ones a client could build from public data alone: the tree
levels of a prefix, then the slot's value before the write, then every value written to
the slot since (§ 4.1).
"""

from dataclasses import dataclass

from bridge_tool.burn_tree import (
    ForwardedRecord,
    OracleRing,
    PathNode,
    RecordTree,
    fold,
    record_leaf,
)

from . import waits


@dataclass(frozen=True)
class ChainProof:
    """A record and its path to the current value of the slot of `oracle_index`."""

    record: bytes
    path: tuple[PathNode, ...]
    oracle_index: int
    tree_size: int

    @property
    def leaf(self) -> bytes:
        return record_leaf(self.record)


def forwarded_records(evm, addresses) -> list[ForwardedRecord]:
    """Every record the EVM oracle forwarded, read from its logs."""
    return evm.forwarded_records(addresses.evm_oracle, addresses.evm_start_block)


def record_tree(evm, addresses) -> RecordTree:
    return RecordTree(forwarded_records(evm, addresses))


def oracle_ring(nimiq, addresses) -> OracleRing:
    """The Nimiq oracle replayed from its history; fails unless it matches the slots."""
    oracle = addresses.nimiq_oracle
    ring = OracleRing(nimiq.oracle_hash_count(oracle), nimiq.oracle_writes(oracle))
    slots = nimiq.oracle_hashes(oracle)
    if ring.written:
        assert ring.slots == slots, "the oracle's updates do not replay to its slots"
        assert ring.latest_index == nimiq.oracle_latest_index(oracle)
    return ring


def oracle_prefix_sizes(nimiq, evm, addresses) -> tuple[list[int], int]:
    """The record-tree prefix size behind each value written to the oracle, oldest
    first, plus the current record count. Fails on a value that is the root of no prefix
    of whole blocks, the only roots a relayer writes."""
    tree = record_tree(evm, addresses)
    roots = {tree.root(k): k for k in tree.block_prefixes()}
    sizes = []
    for index, value in enumerate(oracle_ring(nimiq, addresses).written):
        assert (
            value in roots
        ), f"oracle index {index} holds {value.hex()}, the root of no prefix of whole blocks"
        sizes.append(roots[value])
    return sizes, len(tree)


def assert_each_record_relayed_exactly_once(nimiq, evm, addresses) -> None:
    """I3 from chain state alone, for a single-writer oracle: prefix sizes must
    strictly increase. A crash-induced re-relay would repeat a size; a dropped record
    would leave the newest root short of the record count."""
    sizes, record_count = oracle_prefix_sizes(nimiq, evm, addresses)
    assert sizes == sorted(set(sizes)), f"a root written twice or out of order: {sizes}"
    newest = sizes[-1] if sizes else 0
    assert newest == record_count, f"the newest root covers {newest} of {record_count}"


def index_of_root(nimiq, addresses, root: bytes) -> int | None:
    """The newest oracle index that `root` was written at, or None."""
    written = oracle_ring(nimiq, addresses).written
    matches = [index for index, value in enumerate(written) if value == root]
    return matches[-1] if matches else None


def proof_for(
    nimiq, evm, addresses, tx_hash: str, index: int | None = None
) -> ChainProof:
    """The proof of `tx_hash`'s record through the root written at `index`, the newest
    root covering it by default. The record is the transaction's first one."""
    tree = record_tree(evm, addresses)
    positions = tree.positions_of(tx_hash)
    assert positions, f"no DataForwarded record from {tx_hash}"
    position = positions[0]
    ring = oracle_ring(nimiq, addresses)
    if index is None:
        found = tree.newest_covering(ring.written, position)
        assert found is not None, f"no oracle root covers {tx_hash} yet"
        index, size = found
    else:
        roots = {tree.root(k): k for k in tree.block_prefixes() if k > position}
        size = roots.get(ring.written[index])
        assert size is not None, f"oracle index {index} does not cover {tx_hash}"
    proof = ChainProof(
        record=tree.records[position].record,
        path=tuple(tree.path(position, size) + ring.segment(index)),
        oracle_index=index,
        tree_size=size,
    )
    assert fold(proof.leaf, list(proof.path)) == ring.slot_value(index)
    return proof


def wait_for_covering_root(nimiq, evm, addresses, tx_hash: str, timeout=180) -> int:
    """Wait until the oracle holds a root covering `tx_hash`'s record; its index."""
    found = {}

    def _covered() -> bool:
        tree = record_tree(evm, addresses)
        positions = tree.positions_of(tx_hash)
        if not positions:
            return False
        ring = oracle_ring(nimiq, addresses)
        hit = tree.newest_covering(ring.written, positions[0])
        if hit is not None:
            found["index"] = hit[0]
        return hit is not None

    waits.poll_until(_covered, timeout, desc=f"an oracle root covering {tx_hash}")
    return found["index"]


def release_state(nimiq, bridge: str, target: str) -> tuple[int, int, int]:
    """All a release moves: the bridge's custody, the target's balance and nonce."""
    return (
        nimiq.balance(bridge),
        nimiq.balance(target),
        nimiq.bridge_nonce(bridge, target),
    )
