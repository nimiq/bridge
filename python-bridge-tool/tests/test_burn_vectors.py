"""The burn-direction golden vectors, checked with the standard library alone.

`tests/vectors/burn-vectors.json` is generated from core-rs by
`evm-relayer/vectors-gen`, and the relayer tests the same file. It pins
what the tool must reproduce byte for byte: double-hashed record leaves, the record
tree's shape, the Nimiq oracle's ring rule, the serialized `Blake2bPath`, and a
release signed by its target.
"""

import hashlib
import json
from pathlib import Path

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

VECTORS = Path(__file__).parent / "vectors" / "burn-vectors.json"
RELAYER_VECTORS = (
    Path(__file__).parents[2] / "evm-relayer" / "tests" / "vectors" / "burn-vectors.json"
)
AMOY_CHAIN_ID = 80002

MerklePath = list[tuple[bytes, bool]]


def blake2b(data: bytes) -> bytes:
    return hashlib.blake2b(data, digest_size=32).digest()


def unhex(value: str) -> bytes:
    return bytes.fromhex(value.removeprefix("0x"))


def varint(value: int) -> bytes:
    out = bytearray()
    while value >= 0x80:
        out.append(value & 0x7F | 0x80)
        value >>= 7
    return bytes(out + bytes([value]))


def leaf(record: bytes) -> bytes:
    return blake2b(blake2b(record))


def root(hashes: list[bytes]) -> bytes:
    """`compute_root_from_hashes`: split at the rounded-up half; one hash is its own root."""
    if len(hashes) == 1:
        return hashes[0]
    mid = -(-len(hashes) // 2)
    return blake2b(root(hashes[:mid]) + root(hashes[mid:]))


def tree_path(hashes: list[bytes], index: int) -> MerklePath:
    """`MerklePath::new`: siblings bottom-up, each with whether it is the left operand."""
    if len(hashes) == 1:
        return []
    mid = -(-len(hashes) // 2)
    if index < mid:
        return tree_path(hashes[:mid], index) + [(root(hashes[mid:]), False)]
    return tree_path(hashes[mid:], index - mid) + [(root(hashes[:mid]), True)]


def nodes(path: list[dict]) -> MerklePath:
    return [(unhex(node["hash"]), node["left"]) for node in path]


def fold(value: bytes, path: MerklePath) -> bytes:
    for sibling, left in path:
        value = blake2b(sibling + value) if left else blake2b(value + sibling)
    return value


def serialize_path(path: MerklePath) -> bytes:
    """`AnyMerkleProof::Blake2bPath`: the variant, the node count, then the left bits
    (first node in the high bit) and the siblings, each behind its length."""
    serialized = bytes([3, len(path)])
    if not path:
        return serialized
    bits = bytearray(-(-len(path) // 8))
    for i, (_, left) in enumerate(path):
        if left:
            bits[i // 8] |= 0x80 >> (i % 8)
    siblings = b"".join(sibling for sibling, _ in path)
    return serialized + bytes([len(bits)]) + bits + bytes([len(path)]) + siblings


@pytest.fixture(scope="module")
def vectors() -> dict:
    return json.loads(VECTORS.read_text())


@pytest.fixture(scope="module")
def records(vectors) -> list[bytes]:
    return [unhex(record["record"]) for record in vectors["records"]]


@pytest.fixture(scope="module")
def slots_after(vectors) -> list[list[bytes]]:
    return [[unhex(slot) for slot in update["slots"]] for update in vectors["oracle"]["updates"]]


def slot_value(vectors, slots_after, proof: dict) -> bytes:
    hash_count = vectors["oracle"]["hashCount"]
    return slots_after[proof["afterUpdate"]][proof["oracleIndex"] % hash_count]


def test_the_relayer_has_the_same_vectors():
    assert VECTORS.read_bytes() == RELAYER_VECTORS.read_bytes()


class TestRecords:
    def test_leaves_hash_the_record_twice(self, vectors, records):
        for record, entry in zip(records, vectors["records"], strict=True):
            assert len(record) == entry["length"]
            assert blake2b(record) == unhex(entry["inner"])
            assert leaf(record) == unhex(entry["leaf"])

    def test_burns_follow_the_record_layout(self, vectors, records):
        layout = {name: slice(*bounds) for name, bounds in vectors["recordLayout"].items()}
        assert layout["nimiqBridge"].stop == 156
        for record, entry in zip(records, vectors["records"], strict=True):
            parsed = entry["parsed"]
            if parsed is None:
                continue
            assert record[layout["source"]] == unhex(parsed["sourceContract"])
            assert record[layout["target"]] == unhex(parsed["target"])
            assert int.from_bytes(record[layout["nonce"]], "big") == parsed["nonce"]
            assert int.from_bytes(record[layout["amount"]], "big") == parsed["amount"]
            assert int.from_bytes(record[layout["chainId"]], "big") == parsed["chainId"]
            assert record[layout["nimiqBridge"]] == unhex(parsed["bridgeAddress"])

    def test_only_burns_naming_this_bridge_from_its_source_are_releasable(self, vectors):
        addresses = vectors["addresses"]
        for entry in vectors["records"]:
            parsed = entry["parsed"]
            releasable = parsed is not None and (
                parsed["sourceContract"] == addresses["evmBridge"]
                and parsed["bridgeAddress"] == addresses["nimiqBridge"]
                and parsed["chainId"] == AMOY_CHAIN_ID
            )
            assert entry["releasable"] == releasable, entry["note"]


class TestRecordTree:
    def test_roots_and_paths_match_nimiq_merkle(self, vectors, records):
        leaves = [leaf(record) for record in records]
        for tree in vectors["trees"]:
            size = tree["size"]
            assert root(leaves[:size]) == unhex(tree["root"])
            for k, path in enumerate(tree["paths"]):
                assert tree_path(leaves[:size], k) == nodes(path)
                assert fold(leaves[k], nodes(path)) == unhex(tree["root"])

    def test_a_single_record_is_its_own_root(self, vectors, records):
        tree = vectors["trees"][0]
        assert tree["size"] == 1
        assert unhex(tree["root"]) == leaf(records[0])
        assert tree["paths"] == [[]]


class TestOracleRing:
    def test_each_write_hashes_the_slot_with_the_value(self, vectors, slots_after):
        hash_count = vectors["oracle"]["hashCount"]
        slots = [bytes(32)] * hash_count
        index = 0
        for update, expected in zip(vectors["oracle"]["updates"], slots_after, strict=True):
            for write in update["writes"]:
                assert write["index"] == index
                assert write["slot"] == index % hash_count
                assert unhex(write["before"]) == slots[write["slot"]]
                slots[write["slot"]] = blake2b(slots[write["slot"]] + unhex(write["value"]))
                assert unhex(write["after"]) == slots[write["slot"]]
                index += 1
            assert update["latestIndex"] == index - 1
            assert slots == expected

    def test_segments_end_in_the_slot_value(self, vectors, slots_after):
        """The value written at an index, then the slot's value before it on the left, then
        one value per later write to the slot on the right."""
        hash_count = vectors["oracle"]["hashCount"]
        written = [
            unhex(write["value"])
            for update in vectors["oracle"]["updates"]
            for write in update["writes"]
        ]
        for update, slots in zip(vectors["oracle"]["updates"], slots_after, strict=True):
            for segment in update["segments"]:
                index, levels = segment["index"], nodes(segment["levels"])
                rotations = (update["latestIndex"] - index) // hash_count
                assert [left for _, left in levels] == [True] + [False] * rotations
                assert fold(written[index], levels) == slots[index % hash_count]


class TestProofs:
    def test_proofs_fold_to_the_slot_value(self, vectors, records, slots_after):
        for proof in vectors["proofs"]:
            path = nodes(proof["path"])
            assert unhex(proof["slotValue"]) == slot_value(vectors, slots_after, proof)
            assert fold(leaf(records[proof["record"]]), path) == unhex(proof["slotValue"])
            assert serialize_path(path) == unhex(proof["merkleProof"])

    def test_rejected_proofs_miss_the_slot_value(self, vectors, slots_after):
        for proof in vectors["rejectedProofs"]:
            path = nodes(proof["path"])
            assert fold(leaf(unhex(proof["record"])), path) != slot_value(
                vectors, slots_after, proof
            )

    def test_k1_record_hashes_like_an_inner_node_over_the_forged_burn(self, vectors, records):
        """Why leaves are hashed twice: with one hash, the forged burn would prove."""
        k1 = next(
            r for r, e in zip(records, vectors["records"], strict=True) if "(K1)" in e["note"]
        )
        forged = next(p for p in vectors["rejectedProofs"] if p["description"].startswith("K1"))
        forged = unhex(forged["record"])
        assert len(k1) == 64
        assert blake2b(k1[:32] + blake2b(forged)) == blake2b(k1)


class TestRelease:
    @pytest.fixture(scope="class")
    def release(self, vectors) -> dict:
        return vectors["release"]

    def test_the_target_signs_the_message(self, release):
        public_key = unhex(release["publicKey"])
        assert blake2b(public_key)[:20] == unhex(release["target"])
        Ed25519PublicKey.from_public_bytes(public_key).verify(
            unhex(release["signature"]), unhex(release["signedMessage"])
        )

    def test_value_and_fee_add_up_to_the_burned_amount(self, vectors, release):
        burned = vectors["records"][release["record"]]["parsed"]["amount"]
        assert release["amount"] == burned
        assert release["value"] + release["fee"] == burned
        assert 0 <= release["fee"] < burned

    def test_the_path_runs_through_the_tree_then_the_slot(
        self, vectors, records, slots_after, release
    ):
        tree = next(tree for tree in vectors["trees"] if tree["size"] == release["treeSize"])
        tree_levels = nodes(tree["paths"][release["record"]])
        assert nodes(release["path"])[: len(tree_levels)] == tree_levels
        assert fold(leaf(records[release["record"]]), nodes(release["path"])) == slot_value(
            vectors, slots_after, release
        )

    def test_sender_data_carries_the_record_path_index_and_signature(self, records, release):
        record = records[release["record"]]
        # Ed25519, then the public key, an empty Merkle path and the signature.
        signature_proof = (
            bytes([0]) + unhex(release["publicKey"]) + bytes([0]) + unhex(release["signature"])
        )
        assert unhex(release["senderData"]) == (
            varint(len(record))
            + record
            + serialize_path(nodes(release["path"]))
            + varint(release["oracleIndex"])
            + signature_proof
        )

    def test_the_message_is_the_transaction_with_an_empty_signature(self, release):
        sender_data = unhex(release["senderData"])
        # A default signature proof is 98 zero bytes.
        unsigned = sender_data[:-98] + bytes(98)
        message = unhex(release["signedMessage"])
        assert message.count(unsigned) == 1
        signed_content = message.replace(unsigned, sender_data)
        assert blake2b(signed_content) == unhex(release["hash"])
        assert sender_data in unhex(release["transaction"])
