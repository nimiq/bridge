// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import "./Vectors.sol";
import "../contracts/2_NimiqUtils.sol";

/// @notice The lock parser on random bytes and on random mutants of core-rs's historic
///         transactions, the locks from every kind of wallet included. Whatever it is given, it
///         returns a lock to the bridge from another sender, or refuses with a reason of its own;
///         it never panics, as an index past the input or an overflow would. What it reads is
///         checked against core-rs in tests/NimiqHistory.corpus.test.js.
contract ParseLockFuzz is Vectors {
    bytes20 internal nimiqBridge;
    /// @dev The historic transactions, then the wallet locks.
    bytes[] internal seeds;
    string[] internal names;
    uint256 internal transactions;

    function setUp() public {
        _loadVectors();
        nimiqBridge = bytes20(_bytes(".nimiqBridge"));
        transactions = _count(".historicTransactions");
        for (uint256 i = 0; i < transactions; i++) {
            _seed(_at(".historicTransactions", i));
        }
        for (uint256 i = 0; i < _count(".walletLocks.locks"); i++) {
            _seed(_at(".walletLocks.locks", i));
        }
    }

    function _seed(string memory at) internal {
        seeds.push(_bytes(string.concat(at, ".serialized")));
        names.push(_string(string.concat(at, ".name")));
    }

    function parse(bytes calldata raw) external view returns (NimiqUtils.Lock memory) {
        return NimiqUtils.parseLock(raw, nimiqBridge);
    }

    /// @notice Each historic transaction parses exactly when the vectors mark it a lock (`accept`),
    ///         as every wallet lock does, and is otherwise refused with a reason of the parser's.
    function test_parsesExactlyTheVectorsLocks() public view {
        for (uint256 i = 0; i < seeds.length; i++) {
            bool lock = i >= transactions || _bool(string.concat(_at(".historicTransactions", i), ".accept"));
            assertEq(_check(seeds[i]), lock, names[i]);
        }
    }

    function testFuzz_randomBytes(bytes calldata raw) public view {
        _check(raw);
    }

    function testFuzz_mutantsOfCoreRsTransactions(uint256 which, uint256 seed) public view {
        bytes memory raw = seeds[which % seeds.length];
        uint256 edits = 1 + seed % 3;
        for (uint256 k = 0; k < edits && raw.length > 0; k++) {
            raw = _edit(raw, uint256(keccak256(abi.encode(seed, k))));
        }
        _check(raw);
    }

    /// @dev One random edit of `raw`, which is not empty: a byte set to a random or an edge value,
    ///      bytes inserted, deleted or appended, the input cut short, or a varint made overlong.
    function _edit(bytes memory raw, uint256 r) internal pure returns (bytes memory out) {
        uint256 at = (r >> 8) % raw.length;
        uint8 value = uint8(r >> 128);
        uint8[6] memory edges = [0x00, 0x01, 0x05, 0x7f, 0x80, 0xff];
        uint256 kind = r % 7;
        if (kind == 0) {
            raw[at] = bytes1(value);
            return raw;
        }
        if (kind == 1) {
            // The head: the network ID, the block number and time, and the three tags.
            raw[at % (raw.length < 16 ? raw.length : 16)] = bytes1(edges[value % 6]);
            return raw;
        }
        if (kind == 2) {
            raw[at] = bytes1(edges[value % 6]);
            return raw;
        }
        if (kind == 3) {
            // A byte set as an overlong varint's first byte, followed by a zero byte.
            out = new bytes(raw.length + 1);
            for (uint256 i = 0; i < at; i++) out[i] = raw[i];
            out[at] = raw[at] | 0x80;
            out[at + 1] = 0x00;
            for (uint256 i = at + 1; i < raw.length; i++) out[i + 1] = raw[i];
            return out;
        }
        if (kind == 4) {
            uint256 n = 1 + (r >> 200) % 3;
            if (n > raw.length - at) n = raw.length - at;
            out = new bytes(raw.length - n);
            for (uint256 i = 0; i < at; i++) out[i] = raw[i];
            for (uint256 i = at + n; i < raw.length; i++) out[i - n] = raw[i];
            return out;
        }
        if (kind == 5) {
            out = new bytes(at);
            for (uint256 i = 0; i < at; i++) out[i] = raw[i];
            return out;
        }
        // Bytes inserted at `at`, or appended when it is past the end.
        uint256 inserted = 1 + (r >> 200) % 3;
        uint256 pos = (r >> 64) % (raw.length + 1);
        out = new bytes(raw.length + inserted);
        for (uint256 i = 0; i < pos; i++) out[i] = raw[i];
        for (uint256 i = 0; i < inserted; i++) out[pos + i] = bytes1(uint8(r >> (8 * i + 16)));
        for (uint256 i = pos; i < raw.length; i++) out[i + inserted] = raw[i];
    }

    /// @dev `raw` parses as a lock to the bridge from another sender, or is refused with one of the
    ///      parser's own reasons; returns whether it parsed.
    function _check(bytes memory raw) internal view returns (bool parsed) {
        try this.parse(raw) returns (NimiqUtils.Lock memory lock) {
            assertEq(lock.recipient, nimiqBridge, "a lock to another bridge parsed");
            assertTrue(lock.sender != nimiqBridge, "a lock from the bridge parsed");
            parsed = true;
        } catch Error(string memory reason) {
            assertTrue(_startsWith(reason, "NimiqUtils: "), reason);
        } catch (bytes memory error) {
            assertTrue(false, string.concat("not a refusal: ", vm.toString(error)));
        }
    }
}
