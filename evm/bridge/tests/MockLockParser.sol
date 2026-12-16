// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;
import "../contracts/1_ILockParser.sol";

/// @dev A parser for an encoding no lock is in: it refuses everything, so tests can tell which
///      parser the bridge called.
contract MockLockParser is ILockParser {
    function parseLock(bytes calldata, bytes20) external pure override returns (NimiqUtils.Lock memory) {
        revert("MockLockParser: not this encoding");
    }
}

/// @dev A faulty parser: it reads the lock as `LockParser` would for the Nimiq bridge `parsedAs`,
///      then reports the recipient and sender it was given, so tests can check that the bridge
///      does not rely on its parser for either.
contract FaultyLockParser is ILockParser {
    bytes20 public parsedAs;
    bytes20 public recipient;
    bytes20 public sender;

    function set(bytes20 parsedAs_, bytes20 recipient_, bytes20 sender_) external {
        parsedAs = parsedAs_;
        recipient = recipient_;
        sender = sender_;
    }

    function parseLock(bytes calldata historicTx, bytes20) external view override returns (NimiqUtils.Lock memory lock) {
        lock = NimiqUtils.parseLock(historicTx, parsedAs);
        lock.recipient = recipient;
        lock.sender = sender;
    }
}
