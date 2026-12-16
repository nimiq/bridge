// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

import "@nimiq/blake2b/contracts/Blake2b.sol";

/// @title Verifier for Nimiq history-tree (MMR) inclusion proofs
/// @notice Recomputes the root of Nimiq's history tree from one historic transaction and a core-rs
///         `HistoryTreeProof`, so the bridge can check it against a macro header's `history_root`.
/// @dev Follows core-rs `nimiq-mmr` (`mmr/proof.rs` `calculate_root`, `mmr/position.rs`,
///      `mmr/peaks.rs`, `mmr/utils.rs` `bagging`), restricted to proofs of a single leaf. Hashing
///      rules:
///        leaf = blake2b256(u64be(1) ++ serialized historic transaction)
///        node = blake2b256(u64be(leaves under the node) ++ left ++ right)
///      and peaks are bagged right to left, each merge prefixed with the leaves it covers. The
///      prefixes separate leaves (1) from nodes (>= 2). Anything core-rs rejects as an invalid
///      proof reverts here, and so does a proof of a one-node tree that carries nodes.
library MmrVerifier {
    /// @notice A core-rs `Proof` for one leaf, as served by `getTransactionHistoryProof`.
    /// @param mmrSize   Number of MMR nodes in the tree the proof is against (core-rs
    ///                  `Proof::mmr_size`), not the number of leaves.
    /// @param leafIndex The leaf's number, counting leaves from 0 (core-rs `positions[0]`).
    /// @param nodes     The proof nodes, in core-rs order.
    struct MmrProof {
        uint64 mmrSize;
        uint64 leafIndex;
        bytes32[] nodes;
    }

    /// @dev core-rs `MAX_MMR_SIZE` on a 64-bit platform: `usize::MAX / 2`.
    uint256 internal constant MAX_MMR_SIZE = type(uint64).max / 2;

    /// @notice blake2b256(u64be(1) ++ historicTx): the history-tree leaf of a historic transaction.
    function leafHash(bytes memory historicTx) internal view returns (bytes32) {
        return Blake2b.hash(abi.encodePacked(uint64(1), historicTx));
    }

    /// @notice The root of the history tree `proof` describes, with `historicTx` as its leaf.
    /// @dev Reverts if the proof is malformed. The caller compares the result with a trusted root.
    function rootFromLeaf(bytes memory historicTx, MmrProof memory proof) internal view returns (bytes32) {
        return rootFromLeafHash(leafHash(historicTx), proof);
    }

    /// @notice As {rootFromLeaf}, for an already hashed leaf.
    function rootFromLeafHash(bytes32 leaf, MmrProof memory proof) internal view returns (bytes32) {
        uint256 size = proof.mmrSize;
        require(size <= MAX_MMR_SIZE, "MmrVerifier: invalid proof");
        require(proof.leafIndex < size, "MmrVerifier: invalid leaf");
        require(leafNumberToIndex(proof.leafIndex) < size, "MmrVerifier: invalid leaf");

        // core-rs shortcut for a tree of size 1: the leaf is the root. core-rs does not look at the
        // nodes here, but a proof of a lone leaf has none, so any node is rejected.
        if (size == 1) {
            require(proof.nodes.length == 0, "MmrVerifier: invalid proof");
            return leaf;
        }

        // Peaks left to right: (hash, leaves under it). Heights strictly decrease from the first
        // peak's, so there are at most height + 1 peaks; peaks bagged into one node share an entry.
        (uint256 peak, uint256 height) = firstPeak(size);
        bytes32[] memory peakHashes = new bytes32[](height + 1);
        uint256[] memory peakLeaves = new uint256[](height + 1);
        uint256 numPeaks = 0;
        uint256 nextNode = 0;
        // Leaves under the peaks left of the current one. Peaks cover consecutive leaves: the
        // current one covers [leavesBefore, leavesBefore + 2^height).
        uint256 leavesBefore = 0;

        while (peak < size) {
            if (proof.leafIndex >= leavesBefore && proof.leafIndex < leavesBefore + (1 << height)) {
                // The leaf lies under this peak: climb to it, taking proof nodes on the way.
                bytes32 peakHash;
                (peakHash, nextNode) =
                    rootForPeak(height, proof.leafIndex - leavesBefore, leaf, proof.nodes, nextNode);
                peakHashes[numPeaks] = peakHash;
                peakLeaves[numPeaks] = 1 << height;
                numPeaks++;
            } else if (nextNode < proof.nodes.length) {
                // A peak without the leaf takes one proof node.
                peakHashes[numPeaks] = proof.nodes[nextNode++];
                peakLeaves[numPeaks] = 1 << height;
                numPeaks++;
            } else if (numPeaks > 0) {
                // No node left: this peak was bagged into the previous proof node by the prover.
                peakLeaves[numPeaks - 1] += 1 << height;
            } else {
                break;
            }
            leavesBefore += 1 << height;
            (peak, height) = nextPeak(peak, height, size);
        }

        // Every leaf must be used (the peaks walked cover it), and no proof node may be left over.
        require(proof.leafIndex < leavesBefore && nextNode == proof.nodes.length, "MmrVerifier: invalid proof");

        // Bagging, right to left.
        bytes32 root = peakHashes[numPeaks - 1];
        uint256 rootLeaves = peakLeaves[numPeaks - 1];
        for (uint256 i = numPeaks - 1; i > 0; i--) {
            rootLeaves += peakLeaves[i - 1];
            root = merge(peakHashes[i - 1], root, rootLeaves);
        }
        return root;
    }

    // ------------------------------------------------------------------------
    // core-rs mmr/proof.rs: calculate_root_for_peak, for one leaf
    // ------------------------------------------------------------------------

    /// @dev Climbs from the leaf to its peak, `height` levels up. `offset` is the leaf's number
    ///      among the leaves under the peak, so at level h the node is a right child exactly when
    ///      bit h of `offset` is set, and its parent has 2^(h+1) leaves under it.
    function rootForPeak(
        uint256 height,
        uint256 offset,
        bytes32 leaf,
        bytes32[] memory nodes,
        uint256 nextNode
    ) private view returns (bytes32, uint256) {
        bytes32 hash = leaf;
        for (uint256 h = 0; h < height; h++) {
            // With one leaf the sibling is never computable from the data, so take a proof node.
            require(nextNode < nodes.length, "MmrVerifier: invalid proof");
            bytes32 siblingHash = nodes[nextNode++];
            hash = (offset >> h) & 1 == 1
                ? merge(siblingHash, hash, 2 << h)
                : merge(hash, siblingHash, 2 << h);
        }
        return (hash, nextNode);
    }

    /// @dev core-rs `Merge for Blake2bHash`: blake2b256(u64be(prefix) ++ left ++ right).
    function merge(bytes32 left, bytes32 right, uint256 prefix) private view returns (bytes32) {
        return Blake2b.hash(abi.encodePacked(uint64(prefix), left, right));
    }

    // ------------------------------------------------------------------------
    // core-rs mmr/peaks.rs: PeakIterator. A peak is its index and height.
    // ------------------------------------------------------------------------

    /// @dev The first peak is the highest perfect tree that fits in `size` (at least 1) nodes: of
    ///      height h, with 2^(h+1) - 1 nodes, at index 2^(h+1) - 2.
    function firstPeak(uint256 size) private pure returns (uint256 index, uint256 height) {
        height = bitLength(size + 1) - 2;
        index = (2 << height) - 2;
    }

    /// @dev Returns `size` as the index when there is no next peak.
    function nextPeak(uint256 index, uint256 height, uint256 size) private pure returns (uint256, uint256) {
        if (index == size - 1) {
            return (size, 0);
        }
        // The right sibling of the current peak is never in the MMR. Move to its left child until
        // the position is inside the MMR.
        index += (2 << height) - 1;
        while (height > 0) {
            index -= 1 << height;
            height--;
            if (index < size) {
                return (index, height);
            }
        }
        return (size, 0);
    }

    // ------------------------------------------------------------------------
    // core-rs mmr/position.rs
    // ------------------------------------------------------------------------

    function leafNumberToIndex(uint256 leafNumber) private pure returns (uint256) {
        return 2 * leafNumber - popcount(leafNumber);
    }

    /// @dev Binary search, for values below 2^64.
    function bitLength(uint256 v) private pure returns (uint256 n) {
        for (uint256 shift = 32; shift > 0; shift >>= 1) {
            if (v >> shift != 0) {
                v >>= shift;
                n += shift;
            }
        }
        if (v != 0) {
            n++;
        }
    }

    function popcount(uint256 v) private pure returns (uint256 c) {
        while (v != 0) {
            v &= v - 1;
            c++;
        }
    }
}
