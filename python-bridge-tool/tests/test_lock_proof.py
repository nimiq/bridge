"""Local mint-proof checks against the core-rs golden vectors the EVM bridge tests use."""

import struct

import pytest

from bridge_tool.lock_proof import (
    ZERO_HASH,
    HeaderFormat,
    HistoryProof,
    LockProofError,
    SlotWrite,
    check_lock_proof,
    header_version,
    leaf_hash,
    mmr_root,
    parse_lock,
    parse_macro_header,
    ring_fold,
    ring_indices,
    ring_segment,
)
from bridge_tool.nimiq_transaction import blake2b_hash

from .evm_vectors import b, header_format, historic_transaction, history_proofs, rpc_history_proof

V = history_proofs()
BRIDGE = b(V["nimiqBridge"])
FORMAT = header_format()

# The contract's revert reason for each non-lock vector.
REJECTIONS = {
    "bridge_creation": "recipient data is not 56 bytes",
    "reward_inherent": "not a transaction",
    "basic_format": "not the Extended format",
    "failed_lock": "transaction failed",
    "lock_28_byte_data": "recipient data is not 56 bytes",
    "lock_recipient_type_basic": "recipient is not a bridge",
    "transfer_elsewhere": "not the Extended format",
}


def all_proofs():
    for tree in V["trees"]:
        for p in tree["proofs"]:
            yield tree["numLeaves"], p["leafIndex"], p["proof"], b(tree["root"])
    for p in V["checkpointProofs"]:
        yield p["verifierState"], p["leafIndex"], p["proof"], b(p["root"])


def root_of(leaf_index: int, proof: dict) -> bytes:
    leaf = b(V["leaves"][leaf_index]["leafHash"])
    return mmr_root(leaf, proof["mmrSize"], leaf_index, [b(n) for n in proof["nodes"]])


class TestMmr:
    def test_leaf_hashes(self):
        for leaf in V["leaves"]:
            assert leaf_hash(b(leaf["serialized"])) == b(leaf["leafHash"])

    @pytest.mark.parametrize("size,leaf_index,proof,root", list(all_proofs()))
    def test_core_rs_proofs_reach_their_root(self, size, leaf_index, proof, root):
        assert root_of(leaf_index, proof) == root

    def test_rpc_proofs_reach_their_root(self):
        for p in rpc_history_proof()["proofs"]:
            proof = HistoryProof.from_rpc(p["response"], p["macroBlockNumber"])
            assert proof.root() == b(p["historyRoot"])

    def test_a_tampered_node_changes_the_root(self):
        _, leaf_index, proof, root = next(p for p in all_proofs() if p[2]["nodes"])
        nodes = [b(n) for n in proof["nodes"]]
        nodes[0] = bytes(32)
        leaf = b(V["leaves"][leaf_index]["leafHash"])
        assert mmr_root(leaf, proof["mmrSize"], leaf_index, nodes) != root

    @pytest.mark.parametrize(
        "size,leaf_index,proof,root", [p for p in all_proofs() if p[2]["mmrSize"] > 1]
    )
    def test_a_missing_or_extra_node_never_reaches_the_root(self, size, leaf_index, proof, root):
        # Either the proof is malformed, or the nodes read as another bagging of the peaks.
        leaf = b(V["leaves"][leaf_index]["leafHash"])
        nodes = [b(n) for n in proof["nodes"]]
        for altered in (nodes[:-1], nodes + [bytes(32)]):
            try:
                assert mmr_root(leaf, proof["mmrSize"], leaf_index, altered) != root
            except LockProofError:
                pass

    def test_rejects_a_climb_short_of_its_peak(self):
        with pytest.raises(LockProofError, match="invalid history proof"):
            mmr_root(bytes(32), 3, 0, [])

    def test_rejects_a_node_left_over(self):
        # Three leaves: the leaf's peak and one more take two nodes; a third is unused.
        with pytest.raises(LockProofError, match="invalid history proof"):
            mmr_root(bytes(32), 4, 0, [bytes(32)] * 3)

    def test_a_tree_of_one_leaf_is_its_leaf_and_takes_no_nodes(self):
        # core-rs ignores nodes here; the contract rejects them.
        assert mmr_root(b"\x01" * 32, 1, 0, []) == b"\x01" * 32
        with pytest.raises(LockProofError, match="invalid history proof"):
            mmr_root(b"\x01" * 32, 1, 0, [bytes(32)])

    def test_rejects_a_leaf_outside_the_tree(self):
        with pytest.raises(LockProofError, match="invalid leaf"):
            mmr_root(bytes(32), 4, 4, [])
        with pytest.raises(LockProofError, match="invalid leaf"):
            mmr_root(bytes(32), 3, 2, [])  # leaf 2 sits at position 3


class TestParseLock:
    @pytest.mark.parametrize(
        "vector",
        [t for t in V["historicTransactions"] if t["accept"]] + V["walletLocks"]["locks"],
        ids=lambda t: t["name"],
    )
    def test_reads_every_field_of_the_vector_locks(self, vector):
        lock = parse_lock(b(vector["serialized"]), BRIDGE)
        e = vector["expected"]
        assert lock.sender == b(e["sender"])
        assert lock.recipient == b(e["recipient"])
        assert (lock.value, lock.fee) == (e["value"], e["fee"])
        assert lock.validity_start_height == e["validityStartHeight"]
        assert lock.network_id == lock.historic_network_id == e["networkId"]
        assert lock.nonce == e["nonce"]
        assert lock.destination == b(e["destination"])
        assert lock.evm_chain_id == e["evmChainId"]
        assert lock.evm_bridge == b(e["evmBridge"])

    @pytest.mark.parametrize("name,reason", REJECTIONS.items())
    def test_rejects_every_non_lock_vector(self, name, reason):
        with pytest.raises(LockProofError, match=reason):
            parse_lock(b(historic_transaction(name)["serialized"]), BRIDGE)

    def test_rejects_a_lock_from_the_bridge_itself(self):
        raw = b(historic_transaction("lock")["serialized"])
        lock = parse_lock(raw, BRIDGE)
        # The sender comes first, so this replaces it and leaves the recipient.
        from_bridge = raw.replace(lock.sender, BRIDGE, 1)
        with pytest.raises(LockProofError, match="sender is the bridge"):
            parse_lock(from_bridge, BRIDGE)

    def test_rejects_a_lock_to_another_bridge(self):
        with pytest.raises(LockProofError, match="lock is to another bridge"):
            parse_lock(b(historic_transaction("lock")["serialized"]), b"\x33" * 20)

    def test_rejects_trailing_and_missing_bytes(self):
        raw = b(historic_transaction("lock")["serialized"])
        with pytest.raises(LockProofError, match="trailing bytes"):
            parse_lock(raw + b"\x00", BRIDGE)
        for cut in (1, 30, len(raw) - 1):
            with pytest.raises(LockProofError):
                parse_lock(raw[:cut], BRIDGE)

    def test_rejects_non_canonical_leb128(self):
        raw = b(historic_transaction("lock")["serialized"])
        # The block number follows the network byte; re-encode its last byte with a spare 0x00.
        end = 1
        while raw[end] & 0x80:
            end += 1
        padded = raw[:end] + bytes([raw[end] | 0x80, 0x00]) + raw[end + 1 :]
        with pytest.raises(LockProofError, match="non-canonical LEB128"):
            parse_lock(padded, BRIDGE)


class TestHeader:
    @pytest.mark.parametrize("tree", V["trees"], ids=lambda t: str(t["numLeaves"]))
    def test_reads_the_vector_headers(self, tree):
        h = tree["header"]
        header = parse_macro_header(b(h["content"]), FORMAT)
        assert header.block_hash == b(h["blockHash"])
        assert header.history_root == b(h["historyRoot"]) == b(tree["root"])
        assert (header.block_number, header.version) == (h["height"], h["version"])
        assert header.timestamp == h["timestamp"]
        assert header.parent_election_hash == b(h["parentElectionHash"])
        assert header.network_id == V["networkId"]

    def test_requires_the_length_of_its_format(self):
        content = b(V["trees"][0]["header"]["content"])
        for raw in (content[:-1], content + b"\x00"):
            with pytest.raises(LockProofError, match="header length"):
                parse_macro_header(raw, FORMAT)

    def test_reads_each_field_at_its_formats_offset(self):
        content = b(V["trees"][0]["header"]["content"])
        moved = HeaderFormat(**{**FORMAT.__dict__, "history_root": FORMAT.state_root})
        root = content[FORMAT.state_root : FORMAT.state_root + 32]
        assert parse_macro_header(content, moved).history_root == root

    def test_reads_the_version_before_the_format(self):
        content = b(V["trees"][0]["header"]["content"])
        assert header_version(content) == V["trees"][0]["header"]["version"]
        with pytest.raises(LockProofError, match="too short"):
            header_version(content[:2])


class TestCheckLockProof:
    R = rpc_history_proof()

    def test_accepts_every_proof_the_node_served(self):
        e = self.R["lock"]["expected"]
        for p in self.R["proofs"]:
            proof = HistoryProof.from_rpc(p["response"], p["macroBlockNumber"])
            lock, header = check_lock_proof(
                proof,
                b(p["rawMacroHeader"]),
                FORMAT,
                b(self.R["nimiqBridge"]),
                self.R["networkId"],
            )
            assert header.block_hash == b(p["blockHash"])
            assert (lock.nonce, lock.value, lock.destination) == (
                e["nonce"],
                e["value"],
                b(e["destination"]),
            )

    def test_round_trips_the_rpc_shape(self):
        p = self.R["proofs"][0]
        proof = HistoryProof.from_rpc(p["response"], p["macroBlockNumber"])
        assert proof.to_rpc() == p["response"]
        assert HistoryProof.from_rpc(proof.to_rpc(), proof.block_number) == proof

    def _first(self):
        p = self.R["proofs"][0]
        return HistoryProof.from_rpc(p["response"], p["macroBlockNumber"]), b(p["rawMacroHeader"])

    def test_rejects_the_header_of_another_block(self):
        proof, _ = self._first()
        other = b(self.R["proofs"][1]["rawMacroHeader"])
        with pytest.raises(LockProofError, match="the proof is against"):
            check_lock_proof(proof, other, FORMAT, b(self.R["nimiqBridge"]), self.R["networkId"])

    def test_rejects_a_proof_that_misses_the_header_root(self):
        proof, header = self._first()
        at = FORMAT.history_root
        tampered = header[:at] + bytes(32) + header[at + 32 :]
        with pytest.raises(LockProofError, match="does not match the header"):
            check_lock_proof(proof, tampered, FORMAT, b(self.R["nimiqBridge"]), self.R["networkId"])

    def test_rejects_another_network_or_bridge(self):
        proof, header = self._first()
        with pytest.raises(LockProofError, match="wrong Nimiq network"):
            check_lock_proof(
                proof, header, FORMAT, b(self.R["nimiqBridge"]), self.R["networkId"] + 1
            )
        with pytest.raises(LockProofError, match="lock is to another bridge"):
            check_lock_proof(proof, header, FORMAT, b"\x01" * 20, self.R["networkId"])


class Oracle:
    """The EVM oracle's ring rule: buffer[i mod n] = Blake2b-256(buffer[i mod n] ++ blockHash)."""

    def __init__(self, window: int):
        self.window = window
        self.buffer = [ZERO_HASH] * window
        self.writes: dict[int, SlotWrite] = {}

    def submit(self, block_hash: bytes) -> int:
        index = len(self.writes)
        slot = index % self.window
        self.buffer[slot] = blake2b_hash(self.buffer[slot] + block_hash)
        self.writes[index] = SlotWrite(index, 60 * (index + 1), block_hash, self.buffer[slot])
        return index

    def entry_at(self, index: int) -> bytes:
        return self.buffer[index % self.window]


class TestRing:
    def test_segments_reach_the_slot_value_across_rotations(self):
        oracle = Oracle(window=4)
        hashes = [blake2b_hash(struct.pack(">Q", i)) for i in range(15)]
        for h in hashes:
            oracle.submit(h)
        latest = len(oracle.writes)
        for index, block_hash in enumerate(hashes):
            needed = ring_indices(index, oracle.window, latest)
            writes = {i: oracle.writes[i] for i in needed}
            ring = ring_segment(index, oracle.window, latest, writes)
            assert len(ring) == 1 + (latest - 1 - index) // oracle.window
            assert ring_fold(block_hash, ring) == oracle.entry_at(index)

    def test_the_first_write_to_a_slot_starts_from_zero(self):
        oracle = Oracle(window=4)
        index = oracle.submit(b"\x07" * 32)
        assert ring_indices(index, 4, 1) == [0]
        assert ring_segment(index, 4, 1, oracle.writes) == [ZERO_HASH]

    def test_needs_the_previous_write_and_every_later_one(self):
        assert ring_indices(5, 4, 14) == [1, 5, 9, 13]
        assert ring_indices(2, 4, 3) == [2]

    def test_rejects_an_empty_segment(self):
        with pytest.raises(LockProofError, match="empty ring"):
            ring_fold(bytes(32), [])
