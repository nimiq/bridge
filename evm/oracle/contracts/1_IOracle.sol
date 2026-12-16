// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

/// @title Minimal Oracle interface
/// @notice A store of Nimiq macro-header hashes in a ring buffer of Merkle nodes, and a generic
///         forwarder.
interface IOracle {
    /// @notice Where a header version puts the fields the oracle and its consumers read: byte
    ///         offsets into the header's content serialization, which is exactly `headerLength`
    ///         bytes long. `blockNumber` is 4 bytes and `timestamp` 8, both big-endian; the others
    ///         are 32-byte hashes. Every version starts with the network id (1 byte) and the
    ///         version (2 bytes, big-endian), so a header's version can be read before its format
    ///         is known.
    struct HeaderFormat {
        uint16 headerLength;
        uint16 blockNumber;
        uint16 timestamp;
        uint16 parentElectionHash;
        uint16 stateRoot;
        uint16 historyRoot;
    }

    /// @notice Global index the next header is written at, which is also the number of headers
    ///         written so far.
    function nextIndex() external view returns (uint256);

    /// @notice Earliest index still retained in the ring buffer. The retained window is
    ///         [earliestIndex, nextIndex).
    /// @dev Reverts before the first header is written.
    function earliestIndex() external view returns (uint256);

    /// @notice Size of the sliding window (ring buffer capacity).
    function windowSize() external view returns (uint256);

    /// @notice The value of the slot written last.
    /// @dev Reverts before the first header is written.
    function latestData() external view returns (bytes32);

    /// @notice Height of the last header written.
    function latestHeight() external view returns (uint32);

    /// @notice Get the (height, data) pair for a given index.
    /// @dev Reverts before the first header is written, and if index is outside the currently
    ///      retained window.
    function getEntry(uint256 index) external view returns (uint32 height, bytes32 data);

    /// @notice The current value of the ring-buffer slot that global index `index` was written to.
    ///         A proof for the value written at `index` ends here: it passes through the slot's
    ///         value before `index`, then every value written to the slot since.
    /// @dev Reverts for an index that has not been written yet.
    function entryAt(uint256 index) external view returns (bytes32);

    /// @notice The format of header version `version`. A consumer checks a header's length against
    ///         it before reading any field, and reads it when it uses it: the owner can still
    ///         correct `stateRoot` and `historyRoot`, which the oracle itself never reads.
    /// @dev Reverts for a version without a format.
    function headerFormat(uint16 version) external view returns (HeaderFormat memory);

    /// @notice Height of the election block that activated `version`, its first header. Zero when
    ///         no stored header did: for the anchor's version, which started at or before the
    ///         anchor, and for a version not reached yet.
    /// @dev A version is always the previous one plus one, and starts only on an election block.
    ///      That block closes an epoch that ran under `version - 1`, so the history its header
    ///      commits was written under `version - 1`.
    function versionStart(uint16 version) external view returns (uint32);

    /// @notice Emitted by {forward}. `source` is the caller; the oracle never inspects `data`.
    event DataForwarded(address indexed source, bytes data);

    /// @notice Generic forwarder: emits `data` tagged with the caller as its source.
    /// @dev Permissionless and stateless. The relayer commits every event to the Nimiq side as
    ///      the record `source ++ data`; consumers must check the source. Reverts if `data` exceeds the
    ///      length cap.
    function forward(bytes calldata data) external;
}
