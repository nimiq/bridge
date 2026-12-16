// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;
import "./2_NimiqUtils.sol";

/// @title Parser of the locks in Nimiq history records
/// @notice The bridge reads a lock with the parser its owner set for the protocol version the
///         lock's record was written under, so a Nimiq upgrade that changes the history-record or
///         transaction encoding needs a new parser, not a new bridge.
interface ILockParser {
    /// @notice Parse the serialization of a history-tree leaf and require it to be a lock to
    ///         `nimiqBridge`, with the rules of {NimiqUtils.parseLock}.
    /// @dev Reverts for anything else.
    function parseLock(bytes calldata historicTx, bytes20 nimiqBridge)
        external
        view
        returns (NimiqUtils.Lock memory);
}
