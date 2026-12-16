//! What retrying cannot fix: the relayer's checks before the workers start, or a relay worker
//! once started, stop on it, and the process with them.

use std::{future::Future, time::Duration};

use tokio::time::sleep;
use tracing::warn;

/// Something retrying cannot fix. The relayer stops on it, and the process with it.
#[derive(Debug, thiserror::Error)]
pub(crate) enum Halt {
    /// A configured EVM address holds no contract.
    #[error("No contract code at the configured address: {0}")]
    NoContract(String),
    /// The configured `evm_bridge_address` holds no `EvmBridge`.
    #[error("The configured evm_bridge_address holds no EvmBridge: {0}")]
    NotABridge(String),
    /// The configured contracts and network are not one bridge's, so `GET /info` would send users
    /// to contracts that do not belong together.
    #[error("The configured contracts do not belong to one bridge: {0}")]
    Miswired(String),
    /// The EVM oracle stores headers of another chain than the Nimiq node's: another network,
    /// another epoch length, a header interval that is no whole number of batches dividing the
    /// epoch, an anchor that is not one of the node's election blocks, a latest height that is not
    /// one of the heights it stores, or another election block than the node's, for which it
    /// refuses the node's next header.
    #[error("The EVM oracle and the Nimiq node are not on the same chain: {0}")]
    ChainMismatch(String),
    /// The EVM oracle holds the node's last election block, yet refuses the node's next header for
    /// its parent election hash, because the format of its latest version, which the owner can no
    /// longer correct, reads that hash at the wrong offset.
    #[error("The EVM oracle reads the node's headers through a wrong format: {0}")]
    WrongFormat(String),
    /// The configured EVM oracle address holds no `EvmOracle`.
    #[error("The configured EVM oracle address holds no EvmOracle: {0}")]
    NotAnOracle(String),
    /// The configured key does not own the EVM oracle, so the oracle refuses its headers.
    #[error("The configured nimiq_to_evm.evm_private_key does not own the EVM oracle: {0}")]
    NotOwner(String),
    /// The configured Nimiq oracle address holds no oracle.
    #[error("The configured nimiq_oracle_address holds no oracle: {0}")]
    NotANimiqOracle(String),
    /// The configured key does not own the Nimiq oracle, so every update it signs fails.
    #[error("The configured nimiq_oracle_private_key does not own the Nimiq oracle: {0}")]
    NotNimiqOracleOwner(String),
    /// The database holds the progress or the records of another chain or oracle.
    #[error(
        "The database was written for another chain or oracle: {0}. Use a new database for this \
         one."
    )]
    ForeignDatabase(String),
    /// The Nimiq node has pruned the next header the EVM oracle takes, so the header relay cannot
    /// advance past it.
    #[error(
        "The Nimiq node no longer has macro block {0}, the next header the EVM oracle accepts. \
         Nodes keep only the election blocks of epochs older than their max_epochs_stored; \
         connect the worker to a node that still has this block."
    )]
    Pruned(u32),
    /// The EVM node is on a chain the bridge does not run on, so the relayer knows nothing of its
    /// finality.
    #[error(
        "The EVM node is on chain {0}, which the bridge does not run on. It runs on {chains}.",
        chains = crate::evm_rpc::known_chains()
    )]
    UnknownEvmChain(u64),
}

impl Halt {
    /// Whether `error`, or anything it was caused by, is a `Halt`.
    pub(crate) fn caused(error: &anyhow::Error) -> bool {
        error.chain().any(|cause| cause.is::<Halt>())
    }
}

/// Runs `attempt` until it succeeds or halts. After any other failure it logs `failed` and the
/// error, and tries again `interval` later.
pub(crate) async fn retry_until_halt<T, F>(
    failed: &str,
    interval: Duration,
    mut attempt: impl FnMut() -> F,
) -> anyhow::Result<T>
where
    F: Future<Output = anyhow::Result<T>>,
{
    loop {
        match attempt().await {
            Ok(value) => return Ok(value),
            Err(error) if Halt::caused(&error) => return Err(error),
            Err(error) => {
                warn!(error = format!("{error:#}"), "{failed}; retrying");
                sleep(interval).await;
            }
        }
    }
}
