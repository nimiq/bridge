// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

import "../contracts/2_NimiqUtils.sol";
import "../contracts/4_MmrVerifier.sol";

/// @dev Test harness for the history-tree verifier and the strict lock parser.
contract TestNimiqHistory {
    function leafHash(bytes memory historicTx) external view returns (bytes32) {
        return MmrVerifier.leafHash(historicTx);
    }

    function rootFromLeaf(bytes memory historicTx, uint64 mmrSize, uint64 leafIndex, bytes32[] memory nodes)
        external
        view
        returns (bytes32)
    {
        return MmrVerifier.rootFromLeaf(historicTx, MmrVerifier.MmrProof(mmrSize, leafIndex, nodes));
    }

    function parseLock(bytes memory raw, bytes20 nimiqBridge) external pure returns (NimiqUtils.Lock memory) {
        return NimiqUtils.parseLock(raw, nimiqBridge);
    }

    function headerVersion(bytes memory header) external pure returns (uint16) {
        return NimiqUtils.headerVersion(header);
    }

    function headerFields(bytes memory header, IOracle.HeaderFormat memory format)
        external
        pure
        returns (uint8, uint32, bytes32)
    {
        return NimiqUtils.headerFields(header, format);
    }

    function rootGas(bytes memory historicTx, uint64 mmrSize, uint64 leafIndex, bytes32[] memory nodes)
        external
        view
        returns (uint256 gasUsed)
    {
        uint256 start = gasleft();
        MmrVerifier.rootFromLeaf(historicTx, MmrVerifier.MmrProof(mmrSize, leafIndex, nodes));
        gasUsed = start - gasleft();
    }
}
