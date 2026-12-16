"""The record tree and the oracle ring against the A-6 vectors (§ 4.1, § 4.2)."""

import pytest

from bridge_tool.burn_tree import (
    Burn,
    ForwardedRecord,
    OracleRing,
    PathNode,
    RecordTree,
    compute_root,
    fold,
    record_leaf,
    tree_path,
)
from bridge_tool.nimiq_transaction import blake2b_hash

from .burn_fixtures import forwarded, nodes, records, slots_after, unhex, vectors, written


class TestRecords:
    def test_leaves_hash_the_record_twice(self):
        for entry in vectors()["records"]:
            assert record_leaf(unhex(entry["record"])) == unhex(entry["leaf"])

    def test_burns_parse_by_the_amoy_layout(self):
        for entry in vectors()["records"]:
            parsed = entry["parsed"]
            if parsed is None:
                with pytest.raises(ValueError):
                    Burn.parse(unhex(entry["record"]))
                continue
            burn = Burn.parse(unhex(entry["record"]))
            assert burn.source == unhex(parsed["sourceContract"])
            assert burn.target == unhex(parsed["target"])
            assert burn.nonce == parsed["nonce"]
            assert burn.amount_luna == parsed["amount"]
            assert burn.chain_id == parsed["chainId"]
            assert burn.nimiq_bridge == unhex(parsed["bridgeAddress"])


class TestRecordTree:
    def test_roots_and_paths_match_core_rs(self):
        tree = RecordTree(forwarded())
        for vector in vectors()["trees"]:
            size, root = vector["size"], unhex(vector["root"])
            leaves = [record_leaf(record) for record in records()[:size]]
            assert tree.root(size) == compute_root(leaves) == root
            for k, path in enumerate(vector["paths"]):
                assert tree.path(k, size) == tree_path(leaves, k) == nodes(path)
                assert fold(leaves[k], nodes(path)) == root

    def test_a_single_record_is_its_own_root(self):
        tree = RecordTree(forwarded(1))
        assert tree.root() == record_leaf(records()[0])
        assert tree.path(0) == []

    def test_records_are_ordered_by_block_then_log_and_deduplicated(self):
        a, b, c = (bytes([k]) * 156 for k in range(3))
        logs = [
            ForwardedRecord(c, "0xcc", 9, 0),
            ForwardedRecord(b, "0xbb", 7, 3),
            ForwardedRecord(a, "0xaa", 7, 1),
            ForwardedRecord(b, "0xBB", 7, 3),
        ]
        tree = RecordTree(logs)
        assert [r.record for r in tree.records] == [a, b, c]
        assert tree.positions_of("bb") == [1]

    def test_block_prefixes_end_a_block(self):
        logs = [
            ForwardedRecord(bytes([k]) * 156, f"0x{k:02x}", block, k)
            for k, block in enumerate([4, 5, 5, 5, 6, 7, 7])
        ]
        assert RecordTree(logs).block_prefixes() == [1, 4, 5, 7]
        assert RecordTree([]).block_prefixes() == []

    def test_an_empty_tree_has_no_root(self):
        with pytest.raises(ValueError):
            RecordTree([]).root()


class TestOracleRing:
    def test_the_replay_reproduces_every_update(self):
        hash_count = vectors()["oracle"]["hashCount"]
        for k, update in enumerate(vectors()["oracle"]["updates"]):
            ring = OracleRing(hash_count, written(k))
            assert ring.slots == slots_after(k)
            assert ring.latest_index == update["latestIndex"]

    def test_segments_run_from_the_old_value_through_later_writes(self):
        hash_count = vectors()["oracle"]["hashCount"]
        for k, update in enumerate(vectors()["oracle"]["updates"]):
            ring = OracleRing(hash_count, written(k))
            for segment in update["segments"]:
                index = segment["index"]
                assert ring.segment(index) == nodes(segment["levels"])
                assert fold(ring.written[index], ring.segment(index)) == ring.slot_value(index)

    def test_every_vector_proof_is_tree_levels_then_buffer_levels(self):
        tree = RecordTree(forwarded())
        hash_count = vectors()["oracle"]["hashCount"]
        for proof in vectors()["proofs"] + [vectors()["release"]]:
            ring = OracleRing(hash_count, written(proof["afterUpdate"]))
            path = tree.path(proof["record"], proof["treeSize"]) + ring.segment(
                proof["oracleIndex"]
            )
            assert path == nodes(proof["path"]), proof["description"]
            assert fold(record_leaf(records()[proof["record"]]), path) == ring.slot_value(
                proof["oracleIndex"]
            )

    def test_rejected_proofs_miss_the_slot(self):
        hash_count = vectors()["oracle"]["hashCount"]
        for proof in vectors()["rejectedProofs"]:
            ring = OracleRing(hash_count, written(proof["afterUpdate"]))
            leaf = record_leaf(unhex(proof["record"]))
            assert fold(leaf, nodes(proof["path"])) != ring.slot_value(proof["oracleIndex"])

    def test_a_single_hash_k1_record_would_pose_as_an_inner_node(self):
        k1 = next(unhex(e["record"]) for e in vectors()["records"] if "(K1)" in e["note"])
        forged = next(p for p in vectors()["rejectedProofs"] if p["description"].startswith("K1"))
        assert blake2b_hash(k1[:32] + blake2b_hash(unhex(forged["record"]))) == blake2b_hash(k1)
        assert record_leaf(k1) != blake2b_hash(k1)


class TestNewestCovering:
    def test_the_release_proves_against_the_newest_root(self):
        release = vectors()["release"]
        tree = RecordTree(forwarded())
        assert tree.newest_covering(written(5), release["record"]) == (
            release["oracleIndex"],
            release["treeSize"],
        )

    def test_a_record_no_root_covers_yet(self):
        # After update 0 only the first record is committed.
        assert RecordTree(forwarded()).newest_covering(written(0), 1) is None

    def test_an_older_root_when_newer_ones_do_not_cover_the_tree_we_see(self):
        # Records seen beyond the newest root do not hide it.
        tree = RecordTree(forwarded(16))
        assert tree.newest_covering(written(4), 10) == (7, 11)

    def test_values_that_are_no_prefix_root_are_skipped(self):
        tree = RecordTree(forwarded(3))
        values = written(2) + [bytes(32)]
        assert tree.newest_covering(values, 0) == (2, 3)


def test_fold_takes_the_sibling_side():
    a, b = bytes([1]) * 32, bytes([2]) * 32
    assert fold(a, [PathNode(b, True)]) == blake2b_hash(b + a)
    assert fold(a, [PathNode(b, False)]) == blake2b_hash(a + b)
