// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

import "../contracts/1_IOracle.sol";

/// @dev Test helper: calls the oracle's forward from a contract, so tests can check that the
///      event's source is the calling contract, not the transaction's origin.
contract ForwardCaller {
    function callForward(IOracle oracle, bytes calldata data) external {
        oracle.forward(data);
    }
}
