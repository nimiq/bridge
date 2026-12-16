// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;
import "./1_ILockParser.sol";
import "./2_NimiqUtils.sol";

/// @title Lock parser for the history-record encoding of protocol version 3
/// @notice {NimiqUtils.parseLock} as a contract. The bridge owner sets it for every protocol
///         version that keeps this encoding.
contract LockParser is ILockParser {
    /// @inheritdoc ILockParser
    function parseLock(bytes calldata historicTx, bytes20 nimiqBridge)
        external
        pure
        override
        returns (NimiqUtils.Lock memory)
    {
        return NimiqUtils.parseLock(historicTx, nimiqBridge);
    }
}
