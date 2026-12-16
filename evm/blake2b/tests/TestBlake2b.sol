// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

import "../contracts/Blake2b.sol";

/// @dev Test harness exposing the Blake2b library.
contract TestBlake2b {
    function hash(bytes memory data) external view returns (bytes32) {
        return Blake2b.hash(data);
    }

    function hash64(bytes32 a, bytes32 b) external view returns (bytes32) {
        return Blake2b.hash64(a, b);
    }

    function hashPair(bytes32 a, bytes32 b) external view returns (bytes32) {
        return Blake2b.hashPair(a, b);
    }

    function selfTest() external view returns (bool) {
        return Blake2b.selfTest();
    }

    function hashAt(address precompile, bytes memory data) external view returns (bytes32) {
        return Blake2b.hashAt(precompile, data);
    }

    function hash64At(address precompile, bytes32 a, bytes32 b) external view returns (bytes32) {
        return Blake2b.hash64At(precompile, a, b);
    }
}

/// @dev Mirrors the bridge's and oracle's constructor check against an injectable precompile
///      address, so a test can show deployment fails where the precompile is missing. Hardhat
///      cannot remove the real precompile at 0x09.
contract Blake2bConstructorCheck {
    constructor(address precompile) {
        require(Blake2b.hashAt(precompile, "abc") == Blake2b.ABC_DIGEST, "Blake2b: blake2f precompile unavailable");
    }
}
