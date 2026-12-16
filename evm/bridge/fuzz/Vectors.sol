// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import "forge-std/Test.sol";

/// @dev Reads the core-rs vectors in tests/vectors/history-proofs.json, which the fuzz tests seed
///      from.
abstract contract Vectors is Test {
    string internal vectors;

    function _loadVectors() internal {
        vectors = vm.readFile("tests/vectors/history-proofs.json");
    }

    /// @dev `path[i]`.
    function _at(string memory path, uint256 i) internal pure returns (string memory) {
        return string.concat(path, "[", vm.toString(i), "]");
    }

    /// @dev The length of the array at `path`.
    function _count(string memory path) internal view returns (uint256 n) {
        while (vm.keyExistsJson(vectors, _at(path, n))) n++;
    }

    function _bytes(string memory path) internal view returns (bytes memory) {
        return vm.parseJsonBytes(vectors, path);
    }

    function _uint(string memory path) internal view returns (uint256) {
        return vm.parseJsonUint(vectors, path);
    }

    function _bool(string memory path) internal view returns (bool) {
        return vm.parseJsonBool(vectors, path);
    }

    function _string(string memory path) internal view returns (string memory) {
        return vm.parseJsonString(vectors, path);
    }

    function _hash(string memory path) internal view returns (bytes32) {
        return vm.parseJsonBytes32(vectors, path);
    }

    /// @dev The array of hashes at `path`, which may be empty.
    function _hashes(string memory path) internal view returns (bytes32[] memory hashes) {
        hashes = new bytes32[](_count(path));
        for (uint256 i = 0; i < hashes.length; i++) {
            hashes[i] = _hash(_at(path, i));
        }
    }

    /// @dev Whether `s` starts with `prefix`.
    function _startsWith(string memory s, string memory prefix) internal pure returns (bool) {
        bytes memory a = bytes(s);
        bytes memory b = bytes(prefix);
        if (a.length < b.length) return false;
        for (uint256 i = 0; i < b.length; i++) {
            if (a[i] != b[i]) return false;
        }
        return true;
    }
}
