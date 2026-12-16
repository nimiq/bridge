// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

import "@nimiq/evm-oracle/contracts/1_IOracle.sol";

library NimiqUtils {
    // Strict parsing of history-tree leaves and the macro-header fields the bridge reads.

    /// @notice A lock, as read from a successful historic transaction.
    struct Lock {
        uint8 historicNetworkId;    // HistoricTransaction.network_id
        uint32 blockNumber;         // block the lock was included in
        uint64 blockTime;           // its timestamp, in milliseconds
        bytes20 sender;             // Nimiq sender
        bytes20 recipient;          // Nimiq recipient: the bridge
        uint64 value;               // luna
        uint64 fee;                 // luna
        uint32 validityStartHeight;
        uint8 networkId;            // Transaction.network_id
        uint64 nonce;               // the destination's mint nonce
        address destination;        // EVM account that may mint
        uint64 evmChainId;          // EVM chain the lock is bound to
        address evmBridge;          // EVM bridge contract the lock is bound to
    }

    /// @dev Encoding tags and values (core-rs serde/postcard).
    uint256 private constant HISTORIC_DATA_BASIC = 0;   // HistoricTransactionData::Basic
    uint256 private constant EXECUTED_OK = 0;           // ExecutedTransaction::Ok
    uint256 private constant FORMAT_EXTENDED = 1;       // Transaction serde variant Extended
    uint8 private constant ACCOUNT_TYPE_BRIDGE = 5;     // AccountType::Bridge
    uint256 private constant LOCK_DATA_LENGTH = 56;     // nonce 8 ++ dest 20 ++ chain id 8 ++ bridge 20

    /// @notice Parse the serialization of a history-tree leaf and require it to be a lock:
    ///         `HistoricTransactionData::Basic(ExecutedTransaction::Ok(tx))` with `tx` in the
    ///         Extended format, sent to `nimiqBridge` with recipient type Bridge, `flags == 0`, a
    ///         sender other than `nimiqBridge`, and exactly 56 bytes of recipient data.
    /// @dev Everything else reverts: inherents, failed transactions, the Basic format, contract
    ///      creation (which is addressed to the bridge and succeeds), non-canonical LEB128,
    ///      truncated input and trailing bytes. `sender_data` and `proof` are skipped by length and
    ///      never interpreted.
    function parseLock(bytes memory raw, bytes20 nimiqBridge) internal pure returns (Lock memory lock) {
        uint256 at = 0;
        uint256 v;

        lock.historicNetworkId = uint8(_byteAt(raw, at++));
        (v, at) = _leb128(raw, at, 32);
        lock.blockNumber = uint32(v);
        (v, at) = _leb128(raw, at, 64);
        lock.blockTime = uint64(v);

        (v, at) = _leb128(raw, at, 32);
        require(v == HISTORIC_DATA_BASIC, "NimiqUtils: not a transaction");
        (v, at) = _leb128(raw, at, 32);
        require(v == EXECUTED_OK, "NimiqUtils: transaction failed");
        (v, at) = _leb128(raw, at, 32);
        require(v == FORMAT_EXTENDED, "NimiqUtils: not the Extended format");

        lock.sender = _bytes20At(raw, at);
        at += 20;
        at += 1; // sender_type: any
        (v, at) = _leb128(raw, at, 64); // sender_data: skipped by length
        at = _skip(raw, at, v);

        lock.recipient = _bytes20At(raw, at);
        at += 20;
        require(uint8(_byteAt(raw, at++)) == ACCOUNT_TYPE_BRIDGE, "NimiqUtils: recipient is not a bridge");

        (v, at) = _leb128(raw, at, 64);
        require(v == LOCK_DATA_LENGTH, "NimiqUtils: recipient data is not 56 bytes");
        require(at + LOCK_DATA_LENGTH <= raw.length, "NimiqUtils: truncated");
        lock.nonce = uint64(_uintAt(raw, at, 8));
        lock.destination = address(_bytes20At(raw, at + 8));
        lock.evmChainId = uint64(_uintAt(raw, at + 28, 8));
        lock.evmBridge = address(_bytes20At(raw, at + 36));
        at += LOCK_DATA_LENGTH;

        require(at + 22 <= raw.length, "NimiqUtils: truncated");
        lock.value = uint64(_uintAt(raw, at, 8));
        lock.fee = uint64(_uintAt(raw, at + 8, 8));
        lock.validityStartHeight = uint32(_uintAt(raw, at + 16, 4));
        lock.networkId = uint8(_byteAt(raw, at + 20));
        require(uint8(_byteAt(raw, at + 21)) == 0, "NimiqUtils: flags are not zero");
        at += 22;

        (v, at) = _leb128(raw, at, 64); // proof: skipped by length
        at = _skip(raw, at, v);
        require(at == raw.length, "NimiqUtils: trailing bytes");

        require(lock.recipient == nimiqBridge, "NimiqUtils: lock is to another bridge");
        require(lock.sender != nimiqBridge, "NimiqUtils: sender is the bridge");
    }

    /// @notice The version of a macro header: every version starts with the network id (1 byte)
    ///         and the version (2 bytes, big-endian).
    function headerVersion(bytes memory header) internal pure returns (uint16) {
        return uint16(_uintAt(header, 1, 2));
    }

    /// @notice Fields the bridge reads from a macro header, with the format of its version.
    function headerFields(bytes memory header, IOracle.HeaderFormat memory format)
        internal
        pure
        returns (uint8 networkId, uint32 blockNumber, bytes32 historyRoot)
    {
        require(header.length == format.headerLength, "NimiqUtils: wrong header length");
        networkId = uint8(header[0]);
        blockNumber = uint32(_uintAt(header, format.blockNumber, 4));
        historyRoot = bytes32(_uintAt(header, format.historyRoot, 32));
    }

    // ---- byte helpers -------------------------------------------------------------------------

    function _byteAt(bytes memory raw, uint256 at) private pure returns (bytes1) {
        require(at < raw.length, "NimiqUtils: truncated");
        return raw[at];
    }

    function _skip(bytes memory raw, uint256 at, uint256 len) private pure returns (uint256) {
        require(len <= raw.length && at <= raw.length - len, "NimiqUtils: truncated");
        return at + len;
    }

    /// @dev Big-endian unsigned integer of `len` (<= 32) bytes at `at`.
    function _uintAt(bytes memory raw, uint256 at, uint256 len) private pure returns (uint256 v) {
        require(len <= 32 && at + len <= raw.length, "NimiqUtils: truncated");
        assembly ("memory-safe") {
            v := shr(mul(8, sub(32, len)), mload(add(add(raw, 0x20), at)))
        }
    }

    function _bytes20At(bytes memory raw, uint256 at) private pure returns (bytes20) {
        return bytes20(uint160(_uintAt(raw, at, 20)));
    }

    /// @dev Canonical unsigned LEB128 of at most `bits` bits, as postcard writes it: 7 bits per
    ///      byte, least significant first, high bit set on all but the last byte. Rejects
    ///      non-minimal encodings (a final 0x00 after other bytes) and values wider than `bits`.
    function _leb128(bytes memory raw, uint256 at, uint256 bits) private pure returns (uint256 v, uint256) {
        uint256 maxBytes = (bits + 6) / 7;
        for (uint256 i = 0; i < maxBytes; i++) {
            uint8 b = uint8(_byteAt(raw, at + i));
            v |= uint256(b & 0x7f) << (7 * i);
            if (b & 0x80 == 0) {
                require(i == 0 || b != 0, "NimiqUtils: non-canonical LEB128");
                require(v >> bits == 0, "NimiqUtils: LEB128 overflow");
                return (v, at + i + 1);
            }
        }
        revert("NimiqUtils: LEB128 overflow");
    }
}