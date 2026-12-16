// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/interfaces/IERC1271.sol";
import "@openzeppelin/contracts/utils/Address.sol";

/// @dev A contract destination for mint tests that calls the bridge back with `reentry`, a mint of
///      its own lock: from `fallback` and `receive` on any callback a mint could make that can
///      write, and from `isValidSignature`, which `mintWithSignature` calls. It accepts every
///      signature.
contract ReentrantWallet {
    /// @dev Gas for the re-entry from `isValidSignature`, more than a mint takes. The bridge calls
    ///      `isValidSignature` with STATICCALL, so the re-entry halts at its first write and spends
    ///      all it was given; the cap leaves the bridge the gas to finish its own mint.
    uint256 public constant REENTRY_GAS = 500_000;

    bytes public reentry;

    /// @dev The calls to `fallback` or `receive` that could write, as a re-entered mint must. One
    ///      made by STATICCALL or with a 2,300-gas stipend halts at this count and is not seen.
    uint256 public callbacks;

    function arm(bytes calldata data) external {
        reentry = data;
    }

    function execute(address target, bytes calldata data) external returns (bytes memory) {
        return Address.functionCall(target, data);
    }

    function isValidSignature(bytes32, bytes calldata) external returns (bytes4) {
        _reenter(REENTRY_GAS);
        return IERC1271.isValidSignature.selector;
    }

    fallback() external payable {
        callbacks += 1;
        _reenter(gasleft());
    }

    receive() external payable {
        callbacks += 1;
        _reenter(gasleft());
    }

    /// @dev Calls the caller with `reentry` and ignores the result: whether it minted shows in the
    ///      bridge's balances.
    function _reenter(uint256 gas) private {
        (bool ok, ) = msg.sender.call{gas: gas}(reentry);
        ok;
    }
}
