// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/utils/cryptography/Hashes.sol";
import "@nimiq/blake2b/contracts/Blake2b.sol";

// Gas micro-benchmarks for the hash functions the bridge uses. Each call returns the gas spent
// on the hash alone, measured inside the call so calldata cost is excluded.
contract HashBench {
    function keccakBytes(bytes memory data) external view returns (uint256 gasUsed, bytes32 h) {
        uint256 g = gasleft();
        h = keccak256(data);
        gasUsed = g - gasleft();
    }

    function keccakPair(bytes32 a, bytes32 b) external view returns (uint256 gasUsed, bytes32 h) {
        uint256 g = gasleft();
        h = Hashes.commutativeKeccak256(a, b);
        gasUsed = g - gasleft();
    }

    function keccakHash64(bytes32 a, bytes32 b) external view returns (uint256 gasUsed, bytes32 h) {
        uint256 g = gasleft();
        h = keccak256(abi.encodePacked(a, b));
        gasUsed = g - gasleft();
    }

    function blake2bBytes(bytes memory data) external view returns (uint256 gasUsed, bytes32 h) {
        uint256 g = gasleft();
        h = Blake2b.hash(data);
        gasUsed = g - gasleft();
    }

    function blake2bPair(bytes32 a, bytes32 b) external view returns (uint256 gasUsed, bytes32 h) {
        uint256 g = gasleft();
        h = Blake2b.hashPair(a, b);
        gasUsed = g - gasleft();
    }

    function blake2bHash64(bytes32 a, bytes32 b) external view returns (uint256 gasUsed, bytes32 h) {
        uint256 g = gasleft();
        h = Blake2b.hash64(a, b);
        gasUsed = g - gasleft();
    }
}
