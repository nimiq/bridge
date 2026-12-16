// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

/// @title Blake2b-256 on the EIP-152 `blake2f` precompile
/// @notice Unkeyed, 32-byte digest, no salt or personalization: the parameters core-rs uses for
///         `Blake2bHash`. The bridge hashes Nimiq history-tree leaves and nodes, macro headers and
///         oracle buffer nodes with it.
/// @dev The precompile is only the compression function. Each call takes 213 bytes:
///      rounds (4, big-endian) || h (64, 8 little-endian words) || m (128) || t (16, 2 little-endian
///      words) || f (1). Message bytes go in verbatim because the precompile reads `m` as
///      little-endian words, and the digest is the first 32 bytes of the returned state, also
///      verbatim. Only the byte counter `t` needs encoding. Every call checks that 64 bytes came
///      back, so a chain without the precompile reverts instead of hashing to the IV.
library Blake2b {
    /// @dev The EIP-152 precompile. Production code always uses this address; the `*At`
    ///      variants exist so tests can show what happens on a chain without it.
    address internal constant BLAKE2F = address(0x09);

    // h0..h7: IV with the parameter block applied (digest length 32, fanout 1, depth 1),
    // serialized little-endian. Differs from the plain IV only in the first word.
    bytes32 private constant IV_LO = 0x28c9bdf267e6096a3ba7ca8485ae67bb2bf894fe72f36e3cf1361d5f3af54fa5;
    bytes32 private constant IV_HI = 0xd182e6ad7f520e511f6c3e2b8c68059b6bbd41fbabd9831f79217e1319cde05b;

    // Blake2b-256("abc"), used by `selfTest`.
    bytes32 internal constant ABC_DIGEST = 0xbddd813c634239723171ef3fee98579b94964e3bb1cb3e427262c8c068d52319;

    /// @dev Blake2b-256 of `data`.
    function hash(bytes memory data) internal view returns (bytes32) {
        return hashAt(BLAKE2F, data);
    }

    /// @dev Blake2b-256 of `a || b` in that order: an ordered 64-byte node, as the oracle ring
    ///      buffer uses. One block, no padding logic.
    function hash64(bytes32 a, bytes32 b) internal view returns (bytes32) {
        return hash64At(BLAKE2F, a, b);
    }

    /// @dev Sorted-pair Merkle node hash, the Blake2b counterpart of OpenZeppelin's
    ///      `Hashes.commutativeKeccak256`. Used only by the pre-redesign `mint` and its gas bench.
    function hashPair(bytes32 a, bytes32 b) internal view returns (bytes32) {
        return a < b ? hash64(a, b) : hash64(b, a);
    }

    /// @dev True iff the precompile is present and produces the RFC 7693 answer for "abc".
    ///      Contracts call it from their constructor so deployment fails on a chain without it.
    function selfTest() internal view returns (bool) {
        return hash("abc") == ABC_DIGEST;
    }

    /// @dev `hash` against an explicit compression-function address.
    function hashAt(address precompile, bytes memory data) internal view returns (bytes32 digest) {
        assembly ("memory-safe") {
            // Temporary buffer past the free memory pointer: 213 input bytes, written up to +228.
            let buf := mload(0x40)
            mstore(buf, shl(224, 12)) // rounds; the 28 bytes after are overwritten by h
            mstore(add(buf, 4), IV_LO)
            mstore(add(buf, 36), IV_HI)
            let m := add(buf, 68)
            let src := add(data, 0x20)
            let end := add(src, mload(data))

            for { let off := src } 1 {} {
                let remaining := sub(end, off)
                let final := lt(remaining, 129)
                let take := remaining
                if iszero(final) { take := 128 }

                // Copy `take` bytes into m, zero-padded. Only a final block can be short.
                if lt(take, 128) {
                    mstore(m, 0)
                    mstore(add(m, 32), 0)
                    mstore(add(m, 64), 0)
                    mstore(add(m, 96), 0)
                }
                let i := 0
                for {} lt(add(i, 32), add(take, 1)) { i := add(i, 32) } {
                    mstore(add(m, i), mload(add(off, i)))
                }
                let rem := sub(take, i)
                if rem {
                    mstore(add(m, i), and(mload(add(off, i)), shl(mul(8, sub(32, rem)), not(0))))
                }

                // t = bytes hashed so far including this block, as a little-endian u64. The
                // mstore also zeroes t's high word and f; f is set right after.
                let t := add(sub(off, src), take)
                t := or(shr(8, and(t, 0xFF00FF00FF00FF00)), shl(8, and(t, 0x00FF00FF00FF00FF)))
                t := or(shr(16, and(t, 0xFFFF0000FFFF0000)), shl(16, and(t, 0x0000FFFF0000FFFF)))
                t := or(shr(32, t), shl(32, and(t, 0xFFFFFFFF)))
                mstore(add(buf, 196), shl(192, t))
                mstore8(add(buf, 212), final)

                let ok := staticcall(gas(), precompile, buf, 213, add(buf, 4), 64)
                if iszero(and(ok, eq(returndatasize(), 64))) { revert(0, 0) }

                if final { break }
                off := add(off, 128)
            }
            digest := mload(add(buf, 4))
        }
    }

    /// @dev `hash64` against an explicit compression-function address.
    function hash64At(address precompile, bytes32 a, bytes32 b) internal view returns (bytes32 digest) {
        assembly ("memory-safe") {
            let buf := mload(0x40)
            mstore(buf, shl(224, 12))
            mstore(add(buf, 4), IV_LO)
            mstore(add(buf, 36), IV_HI)
            mstore(add(buf, 68), a)
            mstore(add(buf, 100), b)
            mstore(add(buf, 132), 0)
            mstore(add(buf, 164), 0)
            mstore(add(buf, 196), shl(248, 0x40)) // t = 64 little-endian, zeroes the rest and f
            mstore8(add(buf, 212), 1)
            let ok := staticcall(gas(), precompile, buf, 213, add(buf, 4), 64)
            if iszero(and(ok, eq(returndatasize(), 64))) { revert(0, 0) }
            digest := mload(add(buf, 4))
        }
    }
}
