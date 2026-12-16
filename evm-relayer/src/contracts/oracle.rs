//! Bindings for the `EvmOracle`: the macro-header store the relayer submits to and the verifier
//! reads.

use ethers::{abi::Detokenize, prelude::*};

use super::{configured_view, unanswered};
use crate::halt::Halt;

abigen!(
    EvmOracleContract,
    r#"[
        struct HeaderFormat { uint16 headerLength; uint16 blockNumber; uint16 timestamp; uint16 parentElectionHash; uint16 stateRoot; uint16 historyRoot; }
        function submit(bytes header) external
        function submitMany(bytes[] headers) external
        function anchorHeight() external view returns (uint32)
        function latestHeight() external view returns (uint32)
        function latestVersion() external view returns (uint16)
        function latestElectionHash() external view returns (bytes32)
        function blocksPerEpoch() external view returns (uint32)
        function headerInterval() external view returns (uint32)
        function networkId() external view returns (uint8)
        function owner() external view returns (address)
        function nextIndex() external view returns (uint256)
        function windowSize() external pure returns (uint256)
        function getEntry(uint256 index) external view returns (uint32 height, bytes32 data)
        function headerFormat(uint16 version) external view returns (HeaderFormat)
        event Submitted(uint256 indexed index, uint32 indexed height, bytes32 blockHash, bytes32 newEntry)
        event OwnerChanged(address indexed oldOwner, address indexed newOwner)
        event HeaderFormatSet(uint16 indexed version, HeaderFormat format)
    ]"#,
);

/// A format as the oracle's view and its `HeaderFormatSet` log return it: its fields in ABI order.
impl From<(u16, u16, u16, u16, u16, u16)> for HeaderFormat {
    fn from(
        (header_length, block_number, timestamp, parent_election_hash, state_root, history_root): (
            u16,
            u16,
            u16,
            u16,
            u16,
            u16,
        ),
    ) -> Self {
        Self {
            header_length,
            block_number,
            timestamp,
            parent_election_hash,
            state_root,
            history_root,
        }
    }
}

/// Reads one of the oracle's views. An address that reverts it or answers something undecodable
/// holds no `EvmOracle`, which retrying cannot fix.
pub(crate) async fn oracle_view<M: Middleware + 'static, T: Detokenize>(
    call: ContractCall<M, T>,
    what: &str,
) -> anyhow::Result<T> {
    configured_view(call, &format!("the EVM oracle's {what}"), Halt::NotAnOracle).await
}

/// Reads a view that older oracles lack: `None` from one that does not answer it.
pub(crate) async fn optional_view<M: Middleware + 'static, T: Detokenize>(
    call: ContractCall<M, T>,
    what: &str,
) -> anyhow::Result<Option<T>> {
    match call.call().await {
        Ok(value) => Ok(Some(value)),
        Err(error) if unanswered(&error) => Ok(None),
        Err(error) => {
            Err(anyhow::Error::new(error)
                .context(format!("Failed to read the EVM oracle's {what}")))
        }
    }
}
