// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

import "../contracts/1_EvmBridge.sol";

/// @dev Test helper: exposes the internal ERC-20 mint so burn tests can fund accounts without
///      going through the lock-and-mint path, which they do not exercise.
contract TestEvmBridge is EvmBridge {
    function testMint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}
