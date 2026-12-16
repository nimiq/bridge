// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import "./Vectors.sol";
import "../contracts/4_MmrVerifier.sol";

/// @notice The history-tree verifier on random mutants of core-rs's proofs: whatever the proof,
///         only the tree's own transaction at the proof's leaf index verifies against its root. A
///         changed transaction, node, leaf index or tree size never makes anything else verify,
///         and a malformed proof is refused with a reason of the verifier's own, never a panic.
///         Which mutants verify is checked against core-rs in tests/NimiqHistory.corpus.test.js.
contract MmrVerifierFuzz is Vectors {
    /// @dev A proof core-rs made, of a tree whose leaf i is `txs[list][i % txs[list].length]` for
    ///      i below `leaves`.
    struct Proof {
        uint256 list;
        uint256 leaves;
        uint64 leafIndex;
        uint64 mmrSize;
        bytes32[] nodes;
        bytes32 root;
    }

    bytes[][2] internal txs;
    Proof[] internal proofs;

    function setUp() public {
        _loadVectors();
        // The trees hold the vectors' leaves, the large one over and over; the wallet tree holds
        // the wallet locks.
        for (uint256 i = 0; i < _count(".leaves"); i++) {
            txs[0].push(_bytes(string.concat(_at(".leaves", i), ".serialized")));
        }
        for (uint256 i = 0; i < _count(".walletLocks.locks"); i++) {
            txs[1].push(_bytes(string.concat(_at(".walletLocks.locks", i), ".serialized")));
        }
        for (uint256 t = 0; t < _count(".trees"); t++) {
            string memory tree = _at(".trees", t);
            _addAll(string.concat(tree, ".proofs"), 0, _uint(string.concat(tree, ".numLeaves")), _hash(string.concat(tree, ".root")));
        }
        _addAll(".largeTree.proofs", 0, _uint(".largeTree.numLeaves"), _hash(".largeTree.root"));
        _addAll(".walletLocks.tree.proofs", 1, _uint(".walletLocks.tree.numLeaves"), _hash(".walletLocks.tree.root"));
        // The 16-leaf tree's proofs against its state at 11 leaves.
        for (uint256 i = 0; i < _count(".checkpointProofs"); i++) {
            string memory p = _at(".checkpointProofs", i);
            _add(p, 0, 11, _hash(string.concat(p, ".root")));
        }
    }

    function _addAll(string memory path, uint256 list, uint256 leaves, bytes32 treeRoot) internal {
        for (uint256 i = 0; i < _count(path); i++) {
            _add(_at(path, i), list, leaves, treeRoot);
        }
    }

    function _add(string memory p, uint256 list, uint256 leaves, bytes32 treeRoot) internal {
        proofs.push(
            Proof({
                list: list,
                leaves: leaves,
                leafIndex: uint64(_uint(string.concat(p, ".leafIndex"))),
                mmrSize: uint64(_uint(string.concat(p, ".proof.mmrSize"))),
                nodes: _hashes(string.concat(p, ".proof.nodes")),
                root: treeRoot
            })
        );
    }

    function root(bytes calldata historicTx, MmrVerifier.MmrProof calldata proof) external view returns (bytes32) {
        return MmrVerifier.rootFromLeaf(historicTx, proof);
    }

    /// @dev The transaction `p`'s tree holds at leaf `i`, if it has one.
    function _leaf(Proof storage p, uint256 i) internal view returns (bool, bytes memory) {
        if (i >= p.leaves) return (false, "");
        bytes[] storage list = txs[p.list];
        return (true, list[i % list.length]);
    }

    function test_everyCoreRsProofVerifies() public view {
        assertEq(proofs.length, 67);
        for (uint256 i = 0; i < proofs.length; i++) {
            Proof storage p = proofs[i];
            (, bytes memory leaf) = _leaf(p, p.leafIndex);
            assertEq(this.root(leaf, MmrVerifier.MmrProof(p.mmrSize, p.leafIndex, p.nodes)), p.root);
        }
    }

    function testFuzz_onlyTheTreesLeafVerifies(uint256 which, uint256 seed) public view {
        Proof storage base = proofs[which % proofs.length];
        (, bytes memory historicTx) = _leaf(base, base.leafIndex);
        MmrVerifier.MmrProof memory proof = MmrVerifier.MmrProof(base.mmrSize, base.leafIndex, base.nodes);
        uint256 edits = 1 + seed % 3;
        for (uint256 k = 0; k < edits; k++) {
            historicTx = _edit(proof, historicTx, base.leaves, uint256(keccak256(abi.encode(seed, k))));
        }

        try this.root(historicTx, proof) returns (bytes32 r) {
            if (r == base.root) {
                (bool exists, bytes memory leaf) = _leaf(base, proof.leafIndex);
                assertTrue(exists, "a proof verifies a leaf index past the tree");
                assertEq(historicTx, leaf, "a transaction verifies that the tree does not hold there");
            }
        } catch Error(string memory reason) {
            assertTrue(_startsWith(reason, "MmrVerifier: "), reason);
        } catch (bytes memory error) {
            assertTrue(false, string.concat("not a refusal: ", vm.toString(error)));
        }
    }

    /// @dev One random edit of `proof` or of `historicTx`, which it returns: a node replaced,
    ///      added, dropped, swapped or copied, the size or the leaf index changed, or a byte of the
    ///      transaction changed.
    function _edit(MmrVerifier.MmrProof memory proof, bytes memory historicTx, uint256 leaves, uint256 r)
        internal
        pure
        returns (bytes memory)
    {
        uint256 n = proof.nodes.length;
        uint256 a = r >> 8;
        uint256 b = r >> 72;
        bytes32 hash = keccak256(abi.encode(r));
        uint256 kind = r % 8;
        if (kind == 0 && n > 0) {
            proof.nodes[a % n] = hash;
        } else if (kind == 1) {
            proof.nodes = _inserted(proof.nodes, a % (n + 1), hash);
        } else if (kind == 2 && n > 0) {
            proof.nodes = _removed(proof.nodes, a % n);
        } else if (kind == 3 && n > 1) {
            (proof.nodes[a % n], proof.nodes[b % n]) = (proof.nodes[b % n], proof.nodes[a % n]);
        } else if (kind == 4 && n > 1) {
            proof.nodes[a % n] = proof.nodes[b % n];
        } else if (kind == 5) {
            // Near the tree's size, or anywhere a u64 reaches.
            proof.mmrSize = b % 2 == 0 ? uint64(a % (4 * uint256(proof.mmrSize) + 4)) : uint64(a);
        } else if (kind == 6) {
            proof.leafIndex = b % 2 == 0 ? uint64(a % (2 * leaves + 2)) : uint64(a);
        } else {
            historicTx = bytes.concat(historicTx);
            historicTx[a % historicTx.length] ^= bytes1(uint8(b) | 1);
        }
        return historicTx;
    }

    function _inserted(bytes32[] memory nodes, uint256 at, bytes32 hash) internal pure returns (bytes32[] memory out) {
        out = new bytes32[](nodes.length + 1);
        for (uint256 i = 0; i < nodes.length + 1; i++) {
            out[i] = i < at ? nodes[i] : i == at ? hash : nodes[i - 1];
        }
    }

    function _removed(bytes32[] memory nodes, uint256 at) internal pure returns (bytes32[] memory out) {
        out = new bytes32[](nodes.length - 1);
        for (uint256 i = 0; i < out.length; i++) {
            out[i] = i < at ? nodes[i] : nodes[i + 1];
        }
    }
}
