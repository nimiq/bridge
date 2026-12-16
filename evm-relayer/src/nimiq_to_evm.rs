//! The lock direction: stores Nimiq macro headers in the EVM oracle, in order.
//!
//! An oracle stores the macro blocks a whole number of batches apart, as it was deployed, every
//! election block included. It accepts only the next of those after the last one it holds, so the
//! worker keeps no heights of its own. Each round reads the oracle's latest height and the Nimiq
//! head and submits every header the oracle stores between them: a single one with `submit`, a
//! backlog after an outage in batches with `submitMany`. A rejected submission stores nothing, so
//! the next round starts again from the same height and no header is skipped.
//!
//! Before it submits anything, the worker checks that the address holds an `EvmOracle` the
//! configured key owns, that it stores headers of the node's network at the node's macro heights,
//! including every election block, from one of the node's election blocks, that the database was
//! written for that chain, and that the oracle holds the node's election block. It retries every
//! failure but those, a node that has pruned the next header, and an oracle that refuses the node's
//! next header for its parent election hash because it holds another election block than the
//! node's, or reads that hash at the wrong offset through a format the owner can no longer correct:
//! they need a human.

use std::{
    convert::Infallible,
    sync::{Arc, Mutex},
};

use anyhow::{anyhow, bail, Context, Result as AnyResult};
use ethers::{
    abi::{Detokenize, RawLog},
    prelude::*,
    providers::RpcError,
    types::{transaction::eip2718::TypedTransaction, Address as EthAddress, Bytes, TxHash},
    utils::keccak256,
};
use futures::future::join_all;
use nimiq_database::{
    mdbx::MdbxDatabase,
    traits::{Database, ReadTransaction, WriteTransaction},
};
use nimiq_hash::{Blake2bHash, Blake2bHasher, Hasher};
use nimiq_keys::Address;
use nimiq_rpc_client::{BlockchainInterface, Client};
use nimiq_utils::Sensitive;
use serde::{de::IgnoredAny, Deserialize as SerdeDeserialize, Serialize as SerdeSerialize};
use tokio::time::{sleep, Duration, Instant};
use tracing::{debug, error, info, warn};
use url::Url;

use crate::{
    contracts::{oracle_view, EvmOracleContract, HeaderFormat, SubmittedFilter},
    deserialize_nimiq_address_optional, deserialize_sensitive_string, evm_rpc,
    halt::{retry_until_halt, Halt},
    nimiq_rpc::{self, within_rpc_timeout, ChainGeometry, NodeError, StoredHeaders},
    Config, NimiqHeaderSubmissionTable, NimiqRelayProgress, NimiqRelayProgressTable,
    PendingSubmission, PendingSubmissions,
};

/// Headers per `submitMany` by default: about 1.3M gas and 12 KB of calldata.
const DEFAULT_MAX_HEADERS_PER_SUBMIT: u32 = 32;
/// Most headers one `submitMany` may carry: about 5.3M gas and 48 KB of calldata, well within
/// Polygon's block gas limit and its 128 KB limit on a transaction's size.
const MAX_HEADERS_PER_SUBMIT: u32 = 128;
/// How long a submission may stay unmined before it is outbid, and how often its receipt is
/// looked up meanwhile.
const RECEIPT_WAIT: ReceiptWait = ReceiptWait {
    timeout: Duration::from_secs(120),
    poll_interval: Duration::from_secs(3),
};
/// How many times one round outbids a submission that is not mined before it gives up on it.
const FEE_BUMPS: u32 = 4;
/// The oracle's reason for a header whose parent election hash, read through the format of its
/// version, is not the hash of the last election block it holds.
const WRONG_PARENT_ELECTION: &str = "EvmOracle: wrong parent election hash";

/// The protocol version of a macro header: every version starts with the network ID and then the
/// version, big-endian.
fn header_version(header: &[u8]) -> Option<u16> {
    header.get(1..3).map(|v| u16::from_be_bytes([v[0], v[1]]))
}

#[derive(Debug, Clone, SerdeSerialize, SerdeDeserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct NimiqToEvmSettings {
    /// Enable the Nimiq->EVM worker, which submits Nimiq macro headers to the EVM oracle
    /// (default: false)
    pub enabled: Option<bool>,
    /// The Nimiq bridge account. The worker does not read it; `GET /info` serves it and the oracle
    /// verifier falls back to it.
    #[serde(deserialize_with = "deserialize_nimiq_address_optional", default)]
    pub nimiq_bridge_address: Option<Address>,
    /// EVM oracle contract address
    pub evm_oracle_address: Option<String>,
    /// The EVM oracle owner's private key, which signs the header submissions and pays their gas
    #[serde(deserialize_with = "deserialize_sensitive_string", default)]
    pub evm_private_key: Option<Sensitive<String>>,
    /// Seconds between checks for new macro blocks (default: 5)
    pub polling_interval: Option<u64>,
    /// Most headers one `submitMany` carries while catching up (default: 32, at most 128)
    pub max_headers_per_submit: Option<u32>,
    /// Ignored, with a warning, so that a configuration that sets it still loads.
    #[serde(default, skip_serializing)]
    pub start_block: Option<IgnoredAny>,
    /// Ignored, with a warning, so that a configuration that sets it still loads.
    #[serde(default, skip_serializing)]
    pub oracle_retry_count: Option<IgnoredAny>,
    /// Ignored, with a warning, so that a configuration that sets it still loads.
    #[serde(default, skip_serializing)]
    pub oracle_retry_delay_secs: Option<IgnoredAny>,
}

/// The Nimiq->EVM worker's settings, validated.
#[derive(Debug, Clone)]
pub struct NimiqToEvmConfig {
    /// The Nimiq node the headers are read from.
    pub(crate) nimiq_rpc_url: Url,
    /// The EVM node the submissions are sent through.
    pub(crate) evm_rpc_url: String,
    /// The oracle that stores the headers.
    pub(crate) evm_oracle_address: EthAddress,
    /// The oracle's owner, who signs the submissions and pays their gas.
    pub(crate) evm_wallet: LocalWallet,
    /// Time between rounds.
    pub(crate) polling_interval: Duration,
    /// Most headers one transaction carries.
    pub(crate) max_headers_per_submit: u32,
}

impl NimiqToEvmConfig {
    /// Parse and validate the Nimiq->EVM worker's settings from the shared configuration.
    pub(crate) fn from_config(config: &Config) -> AnyResult<Self> {
        let cfg = &config.nimiq_to_evm;
        let nimiq_rpc_url = config
            .nimiq_rpc_url
            .clone()
            .ok_or_else(|| {
                anyhow::anyhow!("nimiq_rpc_url is required when nimiq_to_evm is enabled")
            })?
            .parse::<Url>()
            .context("Invalid nimiq_rpc_url format")?;

        let evm_rpc_url = config.evm_rpc_url.clone().ok_or_else(|| {
            anyhow::anyhow!("evm_rpc_url is required when nimiq_to_evm is enabled")
        })?;
        let evm_oracle_address = cfg
            .evm_oracle_address
            .clone()
            .ok_or_else(|| {
                anyhow::anyhow!("evm_oracle_address is required when nimiq_to_evm is enabled")
            })?
            .parse::<EthAddress>()
            .context("Invalid evm_oracle_address")?;
        let evm_wallet = cfg
            .evm_private_key
            .as_ref()
            .ok_or_else(|| {
                anyhow::anyhow!(
                    "nimiq_to_evm.evm_private_key is required when nimiq_to_evm is enabled"
                )
            })?
            .0
            .parse::<LocalWallet>()
            .context("Invalid nimiq_to_evm.evm_private_key format")?;
        let max_headers_per_submit = cfg
            .max_headers_per_submit
            .unwrap_or(DEFAULT_MAX_HEADERS_PER_SUBMIT);
        if max_headers_per_submit == 0 || max_headers_per_submit > MAX_HEADERS_PER_SUBMIT {
            bail!("nimiq_to_evm.max_headers_per_submit must be from 1 to {MAX_HEADERS_PER_SUBMIT}");
        }
        for (key, set) in [
            ("start_block", cfg.start_block.is_some()),
            ("oracle_retry_count", cfg.oracle_retry_count.is_some()),
            (
                "oracle_retry_delay_secs",
                cfg.oracle_retry_delay_secs.is_some(),
            ),
        ] {
            if set {
                warn!("nimiq_to_evm.{key} is ignored; remove it from the configuration");
            }
        }

        Ok(NimiqToEvmConfig {
            nimiq_rpc_url,
            evm_rpc_url,
            evm_oracle_address,
            evm_wallet,
            polling_interval: Duration::from_secs(cfg.polling_interval.unwrap_or(5)),
            max_headers_per_submit,
        })
    }
}

/// Signs and sends the oracle owner's submissions.
pub(crate) type EvmSigner = SignerMiddleware<Provider<Http>, LocalWallet>;

/// Runs the Nimiq->EVM worker. It returns only on a `Halt`, or when the EVM provider cannot be
/// built from the configuration: it retries everything else.
pub(crate) async fn run_nimiq_to_evm_worker(
    db: MdbxDatabase,
    config: NimiqToEvmConfig,
) -> AnyResult<()> {
    let provider = evm_rpc::provider(&config.evm_rpc_url)?;
    let (relay, oracle, mut nimiq) = retry_until_halt(
        "The Nimiq->EVM worker could not start",
        config.polling_interval,
        || start(&db, &config, provider.clone()),
    )
    .await?;
    info!(
        evm_rpc_url = %config.evm_rpc_url,
        evm_oracle_address = %config.evm_oracle_address,
        network_id = relay.target.network_id,
        headers = %relay.headers,
        header_interval = relay.header_interval(),
        max_headers_per_submit = relay.max_headers_per_submit,
        "Nimiq->EVM worker started"
    );

    loop {
        if let Err(error) = relay.catch_up(&nimiq, &oracle, &db).await {
            if Halt::caused(&error) {
                return Err(error);
            }
            // The oracle refuses every submission once ownership has moved to another key.
            if let Ok(false) = oracle.owned().await {
                error!(error = format!("{error:#}"), "The round failed");
                return Err(
                    Halt::NotOwner("ownership moved while the worker ran".to_string()).into(),
                );
            }
            error!(
                error = format!("{error:#}"),
                "Failed to submit Nimiq macro headers to the EVM oracle"
            );
            if NodeError::lost_connection(&error) {
                // The next round needs a new connection.
                match nimiq_rpc::connect(&config.nimiq_rpc_url).await {
                    Ok(client) => nimiq = client,
                    Err(error) => warn!(
                        error = format!("{error:#}"),
                        "Failed to reconnect to the Nimiq RPC"
                    ),
                }
            }
        }
        sleep(config.polling_interval).await;
    }
}

/// Connects to both chains and checks that they, and the database, belong together.
async fn start(
    db: &MdbxDatabase,
    config: &NimiqToEvmConfig,
    provider: Provider<Http>,
) -> AnyResult<(HeaderRelay, OracleWriter, Client)> {
    let chain_id = provider
        .get_chainid()
        .await
        .context("Failed to fetch EVM chain id")?
        .as_u64();
    let wallet = config.evm_wallet.clone().with_chain_id(chain_id);
    let oracle = EvmOracleContract::new(
        config.evm_oracle_address,
        Arc::new(SignerMiddleware::new(provider, wallet)),
    );
    let nimiq = nimiq_rpc::connect(&config.nimiq_rpc_url).await?;

    let target = RelayTarget {
        oracle: config.evm_oracle_address,
        network_id: nimiq_rpc::network_id(&nimiq).await?,
        geometry: nimiq_rpc::chain_geometry(&nimiq).await?,
    };
    let stored = OracleChain {
        network_id: oracle_view(oracle.network_id(), "network ID").await?,
        blocks_per_epoch: layout_view(oracle.blocks_per_epoch(), "epoch length").await?,
        header_interval: layout_view(oracle.header_interval(), "header interval").await?,
        anchor_height: oracle_view(oracle.anchor_height(), "anchor height").await?,
        latest_height: oracle_view(oracle.latest_height(), "latest height").await?,
    };
    let owner = oracle_view(oracle.owner(), "owner").await?;
    if owner != oracle.client().address() {
        return Err(Halt::NotOwner(format!(
            "{owner:?} owns it, the key is {:?}'s",
            oracle.client().address()
        ))
        .into());
    }
    let progress = db.read_transaction().get(&NimiqRelayProgressTable, &());
    let headers = target.check(&stored, progress.as_ref())?;
    if let Some(progress) = progress {
        let recorded = EthAddress::from(progress.oracle);
        if recorded != target.oracle {
            warn!(
                recorded_oracle = ?recorded,
                "The database records the progress of another EVM oracle; this one's replaces it"
            );
        }
    }

    let writer = OracleWriter::new(oracle, db.clone());
    check_latest_election(&writer, &nimiq, &target.geometry).await?;

    let relay = HeaderRelay {
        target,
        headers,
        max_headers_per_submit: config.max_headers_per_submit,
    };
    Ok((relay, writer, nimiq))
}

/// Reads the oracle's epoch length or header interval, which an `EvmOracle` deployed before
/// oracles took a header interval does not answer: that one has to be redeployed.
async fn layout_view<T: Detokenize>(call: ContractCall<EvmSigner, T>, what: &str) -> AnyResult<T> {
    oracle_view(call, what)
        .await
        .map_err(|error| match error.downcast::<Halt>() {
            Ok(Halt::NotAnOracle(reason)) => Halt::NotAnOracle(format!(
                "{reason}. It may be an EvmOracle deployed before oracles took a header interval, \
                 which does not answer it and has to be redeployed"
            ))
            .into(),
            Ok(halt) => halt.into(),
            Err(error) => error,
        })
}

/// The oracle the worker submits to, and the Nimiq chain it reads as the node describes it.
#[derive(Debug, Clone, Copy)]
pub(crate) struct RelayTarget {
    /// The EVM oracle's address.
    pub(crate) oracle: EthAddress,
    /// The node's network ID.
    pub(crate) network_id: u8,
    /// The node's batch and epoch layout.
    pub(crate) geometry: ChainGeometry,
}

/// What the EVM oracle records about the chain whose headers it stores.
#[derive(Debug, Clone, Copy)]
pub(crate) struct OracleChain {
    /// The network ID its headers must carry.
    pub(crate) network_id: u8,
    /// Blocks from one election block to the next.
    pub(crate) blocks_per_epoch: u32,
    /// Blocks from one header it stores to the next.
    pub(crate) header_interval: u32,
    /// Height of the election block it starts from, its anchor.
    pub(crate) anchor_height: u32,
    /// Height of the last header it stores.
    pub(crate) latest_height: u32,
}

impl RelayTarget {
    /// Checks that `oracle` stores headers of this chain, at macro heights that include every
    /// election block, from one of its election blocks, and that `progress`, if the database holds
    /// any, was recorded on this chain. Returns which headers the oracle stores.
    fn check(
        &self,
        oracle: &OracleChain,
        progress: Option<&NimiqRelayProgress>,
    ) -> Result<StoredHeaders, Halt> {
        let geometry = &self.geometry;
        if oracle.network_id != self.network_id {
            return Err(Halt::ChainMismatch(format!(
                "the oracle stores headers of network {}, the node is on network {}",
                oracle.network_id, self.network_id
            )));
        }
        let headers = geometry
            .stored_headers(oracle.blocks_per_epoch, oracle.header_interval)
            .ok_or_else(|| {
                Halt::ChainMismatch(format!(
                    "the oracle counts epochs of {} blocks and stores a header every {}, the \
                     node's epochs are {} blocks long and its batches {}, and an oracle stores a \
                     header every whole number of batches that divides the epoch",
                    oracle.blocks_per_epoch,
                    oracle.header_interval,
                    geometry.blocks_per_epoch,
                    geometry.blocks_per_batch
                ))
            })?;
        // The oracle takes its anchor's hash as the last election hash and counts elections from
        // it, so an anchor that is no election block makes it refuse every header.
        if !geometry.is_election_block(oracle.anchor_height) {
            return Err(Halt::ChainMismatch(format!(
                "the oracle's anchor {} is not an election block of the node's chain",
                oracle.anchor_height
            )));
        }
        check_stored_height(&headers, oracle.latest_height)?;
        if let Some(progress) = progress {
            // A replaced oracle may store other headers of the same chain.
            if progress.network_id != self.network_id
                || geometry
                    .stored_headers(geometry.blocks_per_epoch, progress.header_interval)
                    .is_none()
            {
                return Err(Halt::ForeignDatabase(format!(
                    "it records network {}, with a header every {} blocks",
                    progress.network_id, progress.header_interval
                )));
            }
        }
        Ok(headers)
    }
}

/// Checks that `height`, the oracle's latest height, is one of the heights `headers` names.
fn check_stored_height(headers: &StoredHeaders, height: u32) -> Result<(), Halt> {
    if headers.stores(height) {
        Ok(())
    } else {
        Err(Halt::ChainMismatch(format!(
            "the oracle's latest height {height} is not a block it stores on the node's chain"
        )))
    }
}

/// The Nimiq chain, as far as the relay reads it.
pub(crate) trait MacroHeaderSource {
    /// Height of the head block.
    async fn head_height(&self) -> AnyResult<u32>;
    /// Content serialization of the macro header at `height`.
    async fn macro_header(&self, height: u32) -> AnyResult<Vec<u8>>;
    /// Whether the node still holds the block at `height`.
    async fn has_block(&self, height: u32) -> AnyResult<bool>;
}

/// What the oracle says about a batch of headers before any of them is sent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Estimate {
    /// It accepts them; storing them takes this much gas.
    Gas(U256),
    /// It rejects them, for this reason.
    Rejected(String),
}

/// The EVM oracle, as far as the relay writes it.
pub(crate) trait HeaderStore {
    /// Height of the last macro header stored.
    async fn stored_height(&self) -> AnyResult<u32>;
    /// Whether the oracle accepts `headers`, without sending anything.
    async fn estimate(&self, headers: &[Vec<u8>]) -> AnyResult<Estimate>;
    /// Stores `headers`, consecutive macro headers that follow the last one stored, in one
    /// transaction with `gas`, and waits until it is mined.
    async fn store(&self, headers: Vec<Vec<u8>>, gas: U256) -> AnyResult<Stored>;
    /// Whether the oracle reads `header` through a format it can no longer change: that of its
    /// latest version. The next version's format can be corrected until its first header is
    /// stored.
    async fn reads_with_fixed_format(&self, header: &[u8]) -> AnyResult<bool>;
    /// The oracle's latest height, and the hash of the last election block it holds, its anchor or
    /// the last one stored since, both read at one block.
    async fn latest_election(&self) -> AnyResult<(u32, Blake2bHash)>;
    /// Where the format of `version` reads a header's parent election hash, in bytes from its
    /// start.
    async fn parent_election_offset(&self, version: u16) -> AnyResult<u16>;
}

impl MacroHeaderSource for Client {
    async fn head_height(&self) -> AnyResult<u32> {
        let response = within_rpc_timeout(self.blockchain.get_block_number())
            .await
            .context("Failed to fetch the Nimiq head height")?;
        Ok(response.data)
    }

    async fn macro_header(&self, height: u32) -> AnyResult<Vec<u8>> {
        nimiq_rpc::raw_macro_header(self, height).await
    }

    async fn has_block(&self, height: u32) -> AnyResult<bool> {
        nimiq_rpc::has_block(self, height).await
    }
}

/// The EVM oracle, as its owner writes it, and the owner's submissions not seen mined.
pub(crate) struct OracleWriter {
    /// The oracle, called through the owner's signer.
    oracle: EvmOracleContract<EvmSigner>,
    /// The owner's submissions not seen mined.
    outstanding: OutstandingStore,
}

impl OracleWriter {
    /// Writes to `oracle`, and keeps the owner's outstanding submissions in `db`.
    fn new(oracle: EvmOracleContract<EvmSigner>, db: MdbxDatabase) -> Self {
        let client = oracle.client();
        let owner = SubmissionOwner {
            sender: client.address(),
            chain_id: client.signer().chain_id(),
            oracle: oracle.address(),
        };
        Self {
            outstanding: OutstandingStore::persisted(db, owner),
            oracle,
        }
    }

    /// Whether the configured key still owns the oracle.
    async fn owned(&self) -> AnyResult<bool> {
        let owner = oracle_view(self.oracle.owner(), "owner").await?;
        Ok(owner == self.oracle.client().address())
    }
}

/// A submission the oracle stored: the transaction mined, and the height it left the oracle at.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Stored {
    pub(crate) tx_hash: TxHash,
    pub(crate) height: u32,
}

impl HeaderStore for OracleWriter {
    async fn stored_height(&self) -> AnyResult<u32> {
        self.oracle
            .latest_height()
            .call()
            .await
            .context("Failed to read the EVM oracle's latest height")
    }

    async fn reads_with_fixed_format(&self, header: &[u8]) -> AnyResult<bool> {
        let latest = self
            .oracle
            .latest_version()
            .call()
            .await
            .context("Failed to read the EVM oracle's latest version")?;
        Ok(header_version(header) == Some(latest))
    }

    async fn latest_election(&self) -> AnyResult<(u32, Blake2bHash)> {
        let at = BlockId::from(
            self.oracle
                .client()
                .get_block_number()
                .await
                .context("Failed to fetch the EVM head")?,
        );
        let height = self
            .oracle
            .latest_height()
            .block(at)
            .call()
            .await
            .context("Failed to read the EVM oracle's latest height")?;
        let hash = self
            .oracle
            .latest_election_hash()
            .block(at)
            .call()
            .await
            .context("Failed to read the EVM oracle's latest election hash")?;
        Ok((height, Blake2bHash::from(hash)))
    }

    async fn parent_election_offset(&self, version: u16) -> AnyResult<u16> {
        let format: HeaderFormat = self
            .oracle
            .header_format(version)
            .call()
            .await
            .with_context(|| {
                format!("Failed to read the EVM oracle's format of version {version}")
            })?
            .into();
        Ok(format.parent_election_hash)
    }

    async fn estimate(&self, headers: &[Vec<u8>]) -> AnyResult<Estimate> {
        // The estimate returns the oracle's revert reason, such as a header version whose format
        // is not set yet, before any gas is spent. It runs against the latest block: in the
        // pending one, which some nodes default to, a submission of these headers still waiting in
        // the pool has already stored them.
        match submission(&self.oracle, headers.to_vec())
            .block(BlockNumber::Latest)
            .estimate_gas()
            .await
        {
            Ok(gas) => Ok(Estimate::Gas(gas)),
            Err(error @ ContractError::Revert(_)) => Ok(Estimate::Rejected(
                error
                    .decode_revert::<String>()
                    .unwrap_or_else(|| error.to_string()),
            )),
            Err(error) => {
                Err(anyhow::Error::new(error).context("Failed to estimate the submission's gas"))
            }
        }
    }

    async fn store(&self, headers: Vec<Vec<u8>>, gas: U256) -> AnyResult<Stored> {
        let client = self.oracle.client();
        let TypedTransaction::Eip1559(mut tx) = submission(&self.oracle, headers).tx else {
            bail!("A contract call is expected to be an EIP-1559 transaction");
        };
        tx.from = Some(client.address());
        tx.gas = Some(gas);

        let receipt = send_until_mined(&*client, tx, &self.outstanding, RECEIPT_WAIT).await?;
        stored(&receipt, self.oracle.address())
    }
}

/// What the mined submission `receipt` stored in `oracle`. A reverted one stored nothing, as when
/// another writer's transaction stored the same headers first.
fn stored(receipt: &TransactionReceipt, oracle: EthAddress) -> AnyResult<Stored> {
    if receipt.status != Some(1u64.into()) {
        bail!("The submission {:?} reverted", receipt.transaction_hash);
    }
    // The receipt's own logs say what the mined transaction stored: it may be an earlier one at
    // the same nonce, carrying other headers.
    let height = receipt
        .logs
        .iter()
        .filter(|log| log.address == oracle)
        .filter_map(|log| {
            <SubmittedFilter as EthEvent>::decode_log(&RawLog::from(log.clone())).ok()
        })
        .map(|stored| stored.height)
        .max()
        .ok_or_else(|| {
            anyhow!(
                "The submission {:?} was mined but stored no header",
                receipt.transaction_hash
            )
        })?;
    Ok(Stored {
        tx_hash: receipt.transaction_hash,
        height,
    })
}

/// The call that stores `headers`: `submit` for one, `submitMany` for more.
fn submission(
    oracle: &EvmOracleContract<EvmSigner>,
    headers: Vec<Vec<u8>>,
) -> ContractCall<EvmSigner, ()> {
    let mut headers: Vec<Bytes> = headers.into_iter().map(Bytes::from).collect();
    if headers.len() == 1 {
        oracle.submit(headers.remove(0))
    } else {
        oracle.submit_many(headers)
    }
}

/// An EIP-1559 bid.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct Fees {
    /// The most paid per gas, base fee included.
    max_fee: U256,
    /// The most paid per gas above the base fee.
    max_priority_fee: U256,
}

impl Fees {
    /// A fifth more of each: a replacement must add at least a tenth to both.
    fn bumped(self) -> Self {
        let bump = |fee: U256| fee + (fee + 4) / 5;
        Self {
            max_fee: bump(self.max_fee),
            max_priority_fee: bump(self.max_priority_fee),
        }
    }

    /// The higher of each fee.
    fn max(self, other: Self) -> Self {
        Self {
            max_fee: self.max_fee.max(other.max_fee),
            max_priority_fee: self.max_priority_fee.max(other.max_priority_fee),
        }
    }

    /// Whether either fee is above `other`'s.
    fn exceeds(self, other: Self) -> bool {
        self.max_fee > other.max_fee || self.max_priority_fee > other.max_priority_fee
    }
}

/// The oracle owner's transaction count.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Nonces {
    /// Mined: the next nonce a transaction takes.
    pub(crate) mined: U256,
    /// Mined, and pending ones the node can execute: a transaction behind a gap is not counted.
    pub(crate) pending: U256,
}

/// Why a signed submission may not have reached the node.
#[derive(Debug, thiserror::Error)]
pub(crate) enum SendError {
    /// The node answered and refused it.
    #[error("the node refused it: {0}")]
    Refused(String),
    /// No answer arrived, so the node may have it.
    #[error("no answer arrived: {0}")]
    Unanswered(String),
}

/// The EVM node, as far as sending the oracle owner's transactions takes.
pub(crate) trait TransactionSender {
    /// The owner's transaction count.
    async fn nonces(&self) -> AnyResult<Nonces>;
    /// What a transaction sent now should bid: the node's suggested tip, with room for the base
    /// fee to double before the bid falls short.
    async fn current_fees(&self) -> AnyResult<Fees>;
    /// Signs `tx` on the signer's chain. Returns its hash, known before it is sent, and its raw
    /// bytes.
    async fn sign(&self, tx: &Eip1559TransactionRequest) -> AnyResult<(TxHash, Bytes)>;
    /// Sends a signed transaction.
    async fn send_raw(&self, raw: Bytes) -> Result<(), SendError>;
    /// Whether the node knows the transaction `hash`, pending or mined.
    async fn knows(&self, hash: TxHash) -> AnyResult<bool>;
    /// The receipt of `hash`, once it is mined.
    async fn receipt(&self, hash: TxHash) -> AnyResult<Option<TransactionReceipt>>;
}

impl TransactionSender for EvmSigner {
    async fn nonces(&self) -> AnyResult<Nonces> {
        let count =
            |block: BlockNumber| self.get_transaction_count(self.address(), Some(block.into()));
        Ok(Nonces {
            mined: count(BlockNumber::Latest)
                .await
                .context("Failed to fetch the oracle owner's nonce")?,
            pending: count(BlockNumber::Pending)
                .await
                .context("Failed to fetch the oracle owner's pending nonce")?,
        })
    }

    async fn current_fees(&self) -> AnyResult<Fees> {
        let base_fee = self
            .get_block(BlockNumber::Latest)
            .await
            .context("Failed to fetch the latest EVM block")?
            .and_then(|block| block.base_fee_per_gas)
            .ok_or_else(|| anyhow!("The EVM chain reports no base fee"))?;
        let max_priority_fee: U256 = self
            .provider()
            .request("eth_maxPriorityFeePerGas", ())
            .await
            .context("Failed to fetch the EVM priority fee")?;
        Ok(Fees {
            max_fee: base_fee * 2 + max_priority_fee,
            max_priority_fee,
        })
    }

    async fn sign(&self, tx: &Eip1559TransactionRequest) -> AnyResult<(TxHash, Bytes)> {
        // The encoding carries the chain id the signature commits to.
        let mut tx = tx.clone();
        tx.chain_id = Some(self.signer().chain_id().into());
        let tx = TypedTransaction::Eip1559(tx);
        let signature = self
            .signer()
            .sign_transaction(&tx)
            .await
            .map_err(|error| anyhow!("Failed to sign the submission: {error}"))?;
        let raw = tx.rlp_signed(&signature);
        Ok((TxHash::from(keccak256(&raw)), raw))
    }

    async fn send_raw(&self, raw: Bytes) -> Result<(), SendError> {
        match self.provider().send_raw_transaction(raw).await {
            Ok(_) => Ok(()),
            Err(error) if RpcError::as_error_response(&error).is_some() => {
                Err(SendError::Refused(error.to_string()))
            }
            Err(error) => Err(SendError::Unanswered(error.to_string())),
        }
    }

    async fn knows(&self, hash: TxHash) -> AnyResult<bool> {
        Ok(self
            .get_transaction(hash)
            .await
            .map_err(|error| anyhow!("{error}"))?
            .is_some())
    }

    async fn receipt(&self, hash: TxHash) -> AnyResult<Option<TransactionReceipt>> {
        self.get_transaction_receipt(hash)
            .await
            .map_err(|error| anyhow!("{error}"))
    }
}

/// How long a submission may stay unmined before its next step, and how often its receipt is
/// looked up meanwhile.
#[derive(Debug, Clone, Copy)]
pub(crate) struct ReceiptWait {
    /// How long a submission may stay unmined before its next step.
    pub(crate) timeout: Duration,
    /// How often its receipt is looked up.
    pub(crate) poll_interval: Duration,
}

/// One of the owner's submissions not seen mined.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Outstanding {
    /// The nonce it was sent at.
    nonce: U256,
    /// Its last bid that the node took.
    fees: Fees,
    /// Every transaction signed at that nonce, any of which may be the one mined.
    hashes: Vec<TxHash>,
}

impl From<&Outstanding> for PendingSubmission {
    fn from(outstanding: &Outstanding) -> Self {
        let bytes = |value: U256| {
            let mut bytes = [0; 32];
            value.to_big_endian(&mut bytes);
            bytes
        };
        Self {
            nonce: outstanding.nonce.as_u64(),
            max_fee: bytes(outstanding.fees.max_fee),
            max_priority_fee: bytes(outstanding.fees.max_priority_fee),
            hashes: outstanding.hashes.iter().map(|hash| hash.0).collect(),
        }
    }
}

impl From<PendingSubmission> for Outstanding {
    fn from(stored: PendingSubmission) -> Self {
        Self {
            nonce: stored.nonce.into(),
            fees: Fees {
                max_fee: U256::from_big_endian(&stored.max_fee),
                max_priority_fee: U256::from_big_endian(&stored.max_priority_fee),
            },
            hashes: stored.hashes.into_iter().map(TxHash::from).collect(),
        }
    }
}

/// Whose submissions a store holds: a record of another sender, chain or oracle is not this
/// worker's.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct SubmissionOwner {
    sender: EthAddress,
    chain_id: u64,
    oracle: EthAddress,
}

/// Where the owner's outstanding submissions are kept, one per nonce: in memory, and in the
/// database when there is one, so that a restarted worker still knows its own pending
/// transactions. One left behind at a higher nonce, when the transaction ahead of it vanished, is
/// kept too: it becomes next once the nonce below is mined.
pub(crate) struct OutstandingStore {
    /// The submissions, lowest nonce first.
    memory: Mutex<Vec<Outstanding>>,
    /// Where they are persisted, and whose they are.
    db: Option<(MdbxDatabase, SubmissionOwner)>,
}

impl OutstandingStore {
    /// Kept in memory only.
    #[cfg(test)]
    fn in_memory() -> Self {
        Self {
            memory: Mutex::new(Vec::new()),
            db: None,
        }
    }

    /// Kept in `db` too, and read back from it if it records `owner`'s.
    fn persisted(db: MdbxDatabase, owner: SubmissionOwner) -> Self {
        let stored = db.read_transaction().get(&NimiqHeaderSubmissionTable, &());
        let submissions = match stored {
            Some(stored)
                if (stored.sender, stored.chain_id, stored.oracle)
                    == (owner.sender.0, owner.chain_id, owner.oracle.0) =>
            {
                stored
                    .submissions
                    .into_iter()
                    .map(Outstanding::from)
                    .collect()
            }
            Some(stored) => {
                warn!(
                    sender = ?EthAddress::from(stored.sender),
                    chain_id = stored.chain_id,
                    oracle = ?EthAddress::from(stored.oracle),
                    "The database records the pending submissions of another key, chain or oracle; \
                     they are not this worker's"
                );
                Vec::new()
            }
            None => Vec::new(),
        };
        Self {
            memory: Mutex::new(submissions),
            db: Some((db, owner)),
        }
    }

    /// The lowest submission not below `mined`, after forgetting those below it: a transaction
    /// took their nonces.
    fn next(&self, mined: U256) -> Option<Outstanding> {
        let mut memory = self.memory.lock().unwrap();
        let before = memory.len();
        memory.retain(|outstanding| outstanding.nonce >= mined);
        if memory.len() != before {
            self.persist(&memory);
        }
        memory.first().cloned()
    }

    /// Records `outstanding`, in place of any other at its nonce.
    fn put(&self, outstanding: Outstanding) {
        let mut memory = self.memory.lock().unwrap();
        memory.retain(|other| other.nonce != outstanding.nonce);
        memory.push(outstanding);
        memory.sort_by_key(|outstanding| outstanding.nonce);
        self.persist(&memory);
    }

    /// Forgets the submission at `nonce`.
    fn remove(&self, nonce: U256) {
        let mut memory = self.memory.lock().unwrap();
        memory.retain(|outstanding| outstanding.nonce != nonce);
        self.persist(&memory);
    }

    #[cfg(test)]
    fn all(&self) -> Vec<Outstanding> {
        self.memory.lock().unwrap().clone()
    }

    fn persist(&self, submissions: &[Outstanding]) {
        let Some((db, owner)) = &self.db else {
            return;
        };
        let mut txn = db.write_transaction();
        if submissions.is_empty() {
            txn.remove(&NimiqHeaderSubmissionTable, &());
        } else {
            txn.put(
                &NimiqHeaderSubmissionTable,
                &(),
                &PendingSubmissions {
                    sender: owner.sender.0,
                    chain_id: owner.chain_id,
                    oracle: owner.oracle.0,
                    submissions: submissions.iter().map(PendingSubmission::from).collect(),
                },
            );
        }
        txn.commit();
    }
}

/// What to do with the owner's unmined submission.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Step {
    /// Send it at its nonce, with these fees.
    Send(Fees),
    /// Leave it: it waits behind other pending transactions of the owner's.
    Wait,
    /// The transaction ahead of it is gone: send it afresh at this nonce, which that one left free.
    Move(U256),
    /// Another transaction took its nonce.
    Taken,
}

/// The next step for `submission`, given the owner's `nonces` and the `current` fees.
///
/// Next in line, a submission the pool no longer holds is sent at the current fees. One it holds
/// is outbid, by at least a fifth, when the market has moved past its bid, or when the higher bid
/// stays within a fifth of the market: a node that holds a transaction it never spreads takes and
/// spreads a replacement. Otherwise it is sent again at its bid. Behind other pending
/// transactions, outbidding cannot pass them, so it waits.
fn next_step(submission: &Outstanding, nonces: Nonces, current: Fees) -> Step {
    if nonces.mined > submission.nonce {
        return Step::Taken;
    }
    if submission.hashes.is_empty() {
        return Step::Send(current);
    }
    if nonces.mined < submission.nonce {
        return match nonces.pending.cmp(&submission.nonce) {
            std::cmp::Ordering::Less => Step::Move(nonces.pending),
            // The one ahead is still pending, but this one fell out of the pool.
            std::cmp::Ordering::Equal => Step::Send(submission.fees),
            std::cmp::Ordering::Greater => Step::Wait,
        };
    }
    if nonces.pending <= submission.nonce {
        return Step::Send(current);
    }
    let outbid = current.max(submission.fees.bumped());
    if current.exceeds(submission.fees) || !outbid.exceeds(current.bumped()) {
        Step::Send(outbid)
    } else {
        Step::Send(submission.fees)
    }
}

/// Sends `tx` and waits until it is mined, then returns its receipt.
///
/// The `outstanding` submission an earlier round or process left unmined is carried on, at its
/// nonce. Any other pending transaction of the owner's is never replaced: `tx` queues behind it.
/// Each `wait.timeout` the submission is not mined, it takes its `next_step`, up to `FEE_BUMPS`
/// times a round; the next round carries on from `outstanding`. Every hash signed at the nonce is
/// watched, since any of them may be the one mined.
async fn send_until_mined(
    sender: &impl TransactionSender,
    mut tx: Eip1559TransactionRequest,
    outstanding: &OutstandingStore,
    wait: ReceiptWait,
) -> AnyResult<TransactionReceipt> {
    let mut nonces = sender.nonces().await?;
    let mut submission = match outstanding.next(nonces.mined) {
        Some(earlier) => earlier,
        None => {
            if nonces.pending > nonces.mined {
                warn!(
                    pending = %(nonces.pending - nonces.mined),
                    "Other transactions of the oracle owner are pending; the submission queues \
                     behind them"
                );
            }
            Outstanding {
                nonce: nonces.pending,
                fees: Fees::default(),
                hashes: Vec::new(),
            }
        }
    };

    for attempt in 0..=FEE_BUMPS {
        if attempt > 0 {
            nonces = sender.nonces().await?;
        }
        let current = sender.current_fees().await?;
        match next_step(&submission, nonces, current) {
            Step::Taken => {
                outstanding.remove(submission.nonce);
                let (receipt, lookup) = mined_receipt(sender, &submission.hashes).await;
                if let Some(receipt) = receipt {
                    return Ok(receipt);
                }
                if let Some(error) = lookup {
                    return Err(error.context(format!(
                        "Nonce {} was taken, and the submission's receipts could not be read",
                        submission.nonce
                    )));
                }
                bail!(
                    "Another transaction of the oracle owner took nonce {}",
                    submission.nonce
                );
            }
            Step::Wait => warn!(
                nonce = %submission.nonce,
                "The submission waits behind other pending transactions of the oracle owner"
            ),
            Step::Move(nonce) => {
                // The submission left behind stays recorded: it becomes next once this nonce is
                // mined.
                warn!(
                    from = %submission.nonce,
                    to = %nonce,
                    "The transaction ahead of the submission is gone; sending it at the nonce \
                     that one left free"
                );
                submission = Outstanding {
                    nonce,
                    fees: Fees::default(),
                    hashes: Vec::new(),
                };
                send_submission(sender, &mut tx, &mut submission, current, outstanding).await?;
            }
            Step::Send(fees) => {
                if !submission.hashes.is_empty() && fees.exceeds(submission.fees) {
                    warn!(
                        pending = ?submission.hashes,
                        max_fee = %fees.max_fee,
                        max_priority_fee = %fees.max_priority_fee,
                        "The submission was not mined in time; outbidding it"
                    );
                }
                send_submission(sender, &mut tx, &mut submission, fees, outstanding).await?;
            }
        }
        if let Some(receipt) = first_receipt(sender, &submission.hashes, wait).await {
            outstanding.remove(submission.nonce);
            return Ok(receipt);
        }
    }
    bail!(
        "The submission was not mined in this round: {:?}",
        submission.hashes
    )
}

/// Signs `tx` at the submission's nonce with `fees`, records it as outstanding, then sends it.
///
/// The hash is recorded before the transaction goes out, so a reply lost on the way back cannot
/// hide one the node took. One the node refused, and does not know, is dropped from the record
/// again; if nothing of the submission is left pending, that is the error.
async fn send_submission(
    sender: &impl TransactionSender,
    tx: &mut Eip1559TransactionRequest,
    submission: &mut Outstanding,
    fees: Fees,
    outstanding: &OutstandingStore,
) -> AnyResult<()> {
    tx.nonce = Some(submission.nonce);
    tx.max_fee_per_gas = Some(fees.max_fee);
    tx.max_priority_fee_per_gas = Some(fees.max_priority_fee);
    let (hash, raw) = sender.sign(tx).await?;
    let earlier = submission.clone();
    if !submission.hashes.contains(&hash) {
        submission.hashes.push(hash);
    }
    submission.fees = fees;
    outstanding.put(submission.clone());

    let reason = match sender.send_raw(raw).await {
        Ok(()) => return Ok(()),
        Err(SendError::Unanswered(reason)) => {
            warn!(
                reason,
                ?hash,
                "No answer to the submission; watching it anyway"
            );
            return Ok(());
        }
        Err(SendError::Refused(reason)) => reason,
    };
    // A node that has it took it, now or before, whatever it answered.
    if sender.knows(hash).await.unwrap_or(true) {
        debug!(reason, ?hash, "The node has the submission");
        return Ok(());
    }
    *submission = earlier;
    if submission.hashes.is_empty() {
        outstanding.remove(submission.nonce);
        bail!("Failed to send the headers: the node refused them: {reason}");
    }
    outstanding.put(submission.clone());
    warn!(
        reason,
        "The node refused this signing of the submission; the earlier ones stand"
    );
    Ok(())
}

/// The receipt of whichever of `sent` is mined first, or `None` if none is within `wait.timeout`.
async fn first_receipt(
    sender: &impl TransactionSender,
    sent: &[TxHash],
    wait: ReceiptWait,
) -> Option<TransactionReceipt> {
    let deadline = Instant::now() + wait.timeout;
    loop {
        if let (Some(receipt), _) = mined_receipt(sender, sent).await {
            return Some(receipt);
        }
        if Instant::now() >= deadline {
            return None;
        }
        sleep(wait.poll_interval).await;
    }
}

/// The receipt of whichever of `sent` is mined, if one is, and the last lookup that failed.
async fn mined_receipt(
    sender: &impl TransactionSender,
    sent: &[TxHash],
) -> (Option<TransactionReceipt>, Option<anyhow::Error>) {
    let mut failure = None;
    for hash in sent {
        match sender.receipt(*hash).await {
            Ok(Some(receipt)) => return (Some(receipt), None),
            Ok(None) => {}
            Err(error) => {
                warn!(
                    error = format!("{error:#}"),
                    ?hash,
                    "Failed to look up a submission's receipt"
                );
                failure = Some(error);
            }
        }
    }
    (None, failure)
}

/// Submits the macro headers the EVM oracle does not hold yet.
pub(crate) struct HeaderRelay {
    /// The oracle and the chain, as checked at start.
    pub(crate) target: RelayTarget,
    /// The headers the oracle stores.
    pub(crate) headers: StoredHeaders,
    /// Most headers one transaction carries.
    pub(crate) max_headers_per_submit: u32,
}

impl HeaderRelay {
    /// Blocks from one header the oracle stores to the next.
    pub(crate) fn header_interval(&self) -> u32 {
        self.headers.interval()
    }

    /// One round: submits every header the oracle stores after its latest, up to the newest one
    /// the Nimiq node has, and records the progress after every transaction. Returns how many
    /// headers it submitted.
    pub(crate) async fn catch_up(
        &self,
        nimiq: &impl MacroHeaderSource,
        oracle: &impl HeaderStore,
        db: &MdbxDatabase,
    ) -> AnyResult<u32> {
        let mut submitted = oracle.stored_height().await?;
        check_stored_height(&self.headers, submitted)?;
        let head = nimiq.head_height().await?;
        let newest = self.headers.last_at_or_before(head);
        store_progress(db, self.progress(submitted, newest));
        if newest < submitted {
            warn!(
                head,
                submitted_height = submitted,
                "The Nimiq node is behind the EVM oracle"
            );
            return Ok(0);
        }

        let interval = self.header_interval();
        let mut count = 0;
        while submitted < newest {
            let size = ((newest - submitted) / interval).min(self.max_headers_per_submit);
            let (headers, unavailable) = self.macro_headers(nimiq, submitted, size).await;
            if headers.is_empty() {
                return Err(unavailable.expect("a batch carries at least one header"));
            }
            let fetched = headers.len();
            let first = submitted + interval;
            let geometry = &self.target.geometry;
            let (headers, gas) = accepted_prefix(oracle, nimiq, geometry, submitted, headers)
                .await
                .with_context(|| format!("Cannot submit the macro header at {first}"))?;
            let complete = headers.len() == fetched;
            let last = submitted + headers.len() as u32 * interval;
            let Stored {
                tx_hash,
                height: stored,
            } = oracle.store(headers, gas).await.with_context(|| {
                format!("Failed to submit the macro headers from {first} to {last}")
            })?;
            check_stored_height(&self.headers, stored)?;
            if stored != last {
                warn!(
                    expected = last,
                    stored, "The oracle holds another height than the submission carried"
                );
            }
            let size = stored.saturating_sub(submitted) / interval;
            submitted = stored;
            count += size;
            let progress = self.progress(submitted, newest);
            store_progress(db, progress);
            info!(
                headers = size,
                submitted_height = submitted,
                backlog = progress.backlog(),
                ?tx_hash,
                "Submitted Nimiq macro headers to the EVM oracle"
            );
            if let Some(error) = unavailable.filter(|_| complete && stored == last) {
                return Err(error);
            }
        }
        Ok(count)
    }

    /// The `count` headers the oracle stores after `submitted`, fetched at once, up to the first
    /// one the node does not serve, and the error that one met.
    async fn macro_headers(
        &self,
        nimiq: &impl MacroHeaderSource,
        submitted: u32,
        count: u32,
    ) -> (Vec<Vec<u8>>, Option<anyhow::Error>) {
        let interval = self.header_interval();
        let fetched =
            join_all((1..=count).map(|i| self.macro_header(nimiq, submitted + i * interval))).await;
        let mut headers = Vec::with_capacity(fetched.len());
        for result in fetched {
            match result {
                Ok(header) => headers.push(header),
                Err(error) => return (headers, Some(error)),
            }
        }
        (headers, None)
    }

    /// The macro header at `height`. A node that declines it and holds no block there has pruned
    /// it.
    async fn macro_header(
        &self,
        nimiq: &impl MacroHeaderSource,
        height: u32,
    ) -> AnyResult<Vec<u8>> {
        match nimiq.macro_header(height).await {
            Err(error) if NodeError::declined(&error) && !nimiq.has_block(height).await? => {
                Err(Halt::Pruned(height).into())
            }
            result => result,
        }
    }

    /// The progress record of a round that left the oracle at `submitted` with the newest block
    /// it stores on the node's chain at `newest`.
    fn progress(&self, submitted: u32, newest: u32) -> NimiqRelayProgress {
        NimiqRelayProgress {
            oracle: self.target.oracle.0,
            network_id: self.target.network_id,
            header_interval: self.header_interval(),
            submitted_height: submitted,
            nimiq_macro_height: newest,
        }
    }
}

/// The first of `headers`, which follow the oracle's latest height `submitted`, that the oracle
/// accepts, with the gas storing them takes: all of them, or if it rejects those, the first half,
/// and so on. A rejected first header is the error, and one refused for its parent election hash is
/// diagnosed by [`refused_parent_election`].
async fn accepted_prefix(
    oracle: &impl HeaderStore,
    nimiq: &impl MacroHeaderSource,
    geometry: &ChainGeometry,
    submitted: u32,
    mut headers: Vec<Vec<u8>>,
) -> AnyResult<(Vec<Vec<u8>>, U256)> {
    loop {
        match oracle.estimate(&headers).await? {
            Estimate::Gas(gas) => return Ok((headers, gas)),
            Estimate::Rejected(reason) if headers.len() > 1 => {
                let keep = headers.len() / 2;
                warn!(
                    reason,
                    headers = headers.len(),
                    keep,
                    "The EVM oracle rejects the batch; trying its first headers alone"
                );
                headers.truncate(keep);
            }
            Estimate::Rejected(reason) if reason.contains(WRONG_PARENT_ELECTION) => {
                let error =
                    refused_parent_election(oracle, nimiq, geometry, submitted, &headers[0]).await;
                return Err(error.context(format!("The EVM oracle refuses the header ({reason})")));
            }
            Estimate::Rejected(reason) => bail!("The EVM oracle rejects the header: {reason}"),
        }
    }
}

/// Checks that the oracle holds the node's election block: the last one at or before the oracle's
/// latest height, read with that height at one block. Another one halts, since the oracle then
/// refuses every header that names the node's. Returns the oracle's latest height and the hash of
/// the node's election block.
async fn check_latest_election(
    oracle: &impl HeaderStore,
    nimiq: &impl MacroHeaderSource,
    geometry: &ChainGeometry,
) -> AnyResult<(u32, Blake2bHash)> {
    let (height, held) = oracle.latest_election().await?;
    let election = geometry.election_at_or_before(height);
    let node = Blake2bHasher::default().digest(&nimiq.macro_header(election).await?);
    if held != node {
        return Err(Halt::ChainMismatch(format!(
            "the oracle holds election block {held}, and the node's last election block at or \
             before the oracle's latest height {height}, at {election}, is {node}"
        ))
        .into());
    }
    Ok((height, node))
}

/// Why the oracle refused `header`, the node's next one after `submitted`, for its parent election
/// hash. Another election block than the node's halts. Otherwise the oracle reads that hash at the
/// wrong offset: through the format of its latest version, which the owner can no longer correct,
/// that halts; through a new version's, which the owner can still correct, it is retried, as is a
/// refusal the oracle has moved past since.
async fn refused_parent_election(
    oracle: &impl HeaderStore,
    nimiq: &impl MacroHeaderSource,
    geometry: &ChainGeometry,
    submitted: u32,
    header: &[u8],
) -> anyhow::Error {
    let diagnosis: AnyResult<Infallible> = async {
        let (height, election_hash) = check_latest_election(oracle, nimiq, geometry).await?;
        if height != submitted {
            bail!("The EVM oracle has moved from {submitted} to {height} since");
        }
        let version = header_version(header).context("The header has no version")?;
        let offset = oracle.parent_election_offset(version).await?;
        let held_at = match header.windows(32).position(|w| w == election_hash.0) {
            Some(at) => format!("the header holds it at byte {at}"),
            None => "the header does not hold it".to_string(),
        };
        let misread = format!(
            "the oracle holds the node's last election block, at {}, yet the format of version \
             {version} reads the parent election hash at byte {offset}, and {held_at}",
            geometry.election_at_or_before(height)
        );
        if oracle.reads_with_fixed_format(header).await? {
            return Err(Halt::WrongFormat(format!(
                "{misread}; the owner can no longer correct that format"
            ))
            .into());
        }
        bail!(
            "It is the first header of a new protocol version: {misread}. The owner can still \
             correct that version's header format"
        )
    }
    .await;
    let Err(error) = diagnosis;
    error
}

/// Records `progress`, unless the database already holds it.
fn store_progress(db: &MdbxDatabase, progress: NimiqRelayProgress) {
    if db.read_transaction().get(&NimiqRelayProgressTable, &()) == Some(progress) {
        return;
    }
    let mut txn = db.write_transaction();
    txn.put(&NimiqRelayProgressTable, &(), &progress);
    txn.commit();
}

#[cfg(test)]
mod tests {
    use std::collections::{HashMap, HashSet};

    use anyhow::ensure;
    use tempfile::TempDir;

    use super::*;

    const GENESIS: u32 = 3_032_010;
    const BATCH: u32 = 60;
    const EPOCH: u32 = 720 * BATCH;
    /// An election block, like the oracle's anchor.
    const ANCHOR: u32 = GENESIS + 10 * EPOCH;
    const NETWORK: u8 = 5;
    const ORACLE: [u8; 20] = [7; 20];
    /// Where the fake oracle's formats read the parent election hash.
    const PARENT_ELECTION_OFFSET: u16 = 41;

    /// A Nimiq node whose head the test moves. Each macro header is its height's bytes, so the
    /// oracle can check their order.
    struct FakeChain {
        head: Mutex<u32>,
        pruned: Mutex<HashSet<u32>>,
        unserved: Mutex<HashSet<u32>>,
    }

    impl FakeChain {
        fn at(head: u32) -> Self {
            Self {
                head: Mutex::new(head),
                pruned: Mutex::new(HashSet::new()),
                unserved: Mutex::new(HashSet::new()),
            }
        }

        fn advance_to(&self, head: u32) {
            *self.head.lock().unwrap() = head;
        }

        /// The node no longer holds the block at `height`.
        fn prune(&self, height: u32) {
            self.pruned.lock().unwrap().insert(height);
        }

        /// The node holds the block at `height` but declines to serve its header.
        fn decline(&self, height: u32) {
            self.unserved.lock().unwrap().insert(height);
        }
    }

    impl MacroHeaderSource for FakeChain {
        async fn head_height(&self) -> AnyResult<u32> {
            Ok(*self.head.lock().unwrap())
        }

        async fn macro_header(&self, height: u32) -> AnyResult<Vec<u8>> {
            ensure!(
                height <= *self.head.lock().unwrap(),
                "block {height} not produced yet"
            );
            ensure!(
                (height - ANCHOR).is_multiple_of(BATCH),
                "block {height} is a micro block"
            );
            if self.pruned.lock().unwrap().contains(&height) {
                return Err(NodeError::Declined(format!("Block not found: {height}")).into());
            }
            if self.unserved.lock().unwrap().contains(&height) {
                return Err(NodeError::Declined("Method not found".to_string()).into());
            }
            Ok(height.to_be_bytes().to_vec())
        }

        async fn has_block(&self, height: u32) -> AnyResult<bool> {
            Ok(!self.pruned.lock().unwrap().contains(&height))
        }
    }

    /// Accepts, like `EvmOracle`, only consecutive macro headers after the last one stored, one
    /// `header_interval` apart, and rejects a transaction, storing none of its headers, if it
    /// carries one at or after `rejected_from`.
    struct FakeOracle {
        header_interval: u32,
        height: Mutex<u32>,
        transactions: Mutex<Vec<Vec<u32>>>,
        rejected_from: Mutex<Option<(u32, &'static str)>>,
        /// Headers at or after this height are of the version after the latest one.
        next_version_from: Mutex<Option<u32>>,
        unreachable: Mutex<bool>,
        /// The size of every batch estimated.
        estimates: Mutex<Vec<usize>>,
        /// The next store keeps only this many of its headers, as when an earlier transaction at
        /// the same nonce, carrying fewer, is the one mined.
        store_only: Mutex<Option<usize>>,
        /// It holds another election block than the node's.
        another_election: Mutex<bool>,
        /// Another writer stores up to this height just before the oracle's election is read.
        moves_to: Mutex<Option<u32>>,
    }

    impl FakeOracle {
        fn at(height: u32) -> Self {
            Self::storing(BATCH, height)
        }

        /// An oracle that stores only the election blocks.
        fn of_elections_at(height: u32) -> Self {
            Self::storing(EPOCH, height)
        }

        fn storing(header_interval: u32, height: u32) -> Self {
            Self {
                header_interval,
                height: Mutex::new(height),
                transactions: Mutex::new(Vec::new()),
                rejected_from: Mutex::new(None),
                next_version_from: Mutex::new(None),
                unreachable: Mutex::new(false),
                estimates: Mutex::new(Vec::new()),
                store_only: Mutex::new(None),
                another_election: Mutex::new(false),
                moves_to: Mutex::new(None),
            }
        }

        fn height(&self) -> u32 {
            *self.height.lock().unwrap()
        }

        fn transactions(&self) -> Vec<Vec<u32>> {
            self.transactions.lock().unwrap().clone()
        }

        fn reject_from(&self, rejection: Option<(u32, &'static str)>) {
            *self.rejected_from.lock().unwrap() = rejection;
        }

        fn next_version_from(&self, height: u32) {
            *self.next_version_from.lock().unwrap() = Some(height);
        }

        fn hold_another_election(&self) {
            *self.another_election.lock().unwrap() = true;
        }

        fn move_on_diagnosis(&self, height: u32) {
            *self.moves_to.lock().unwrap() = Some(height);
        }

        fn heights(headers: &[Vec<u8>]) -> Vec<u32> {
            headers
                .iter()
                .map(|h| u32::from_be_bytes(h.as_slice().try_into().unwrap()))
                .collect()
        }

        fn rejection(&self, heights: &[u32]) -> Option<String> {
            if let Some((from, reason)) = *self.rejected_from.lock().unwrap() {
                if heights.iter().any(|&h| h >= from) {
                    return Some(reason.to_string());
                }
            }
            let height = self.height();
            heights
                .iter()
                .enumerate()
                .any(|(i, &h)| h != height + (i as u32 + 1) * self.header_interval)
                .then(|| "EvmOracle: not the next macro block".to_string())
        }
    }

    impl HeaderStore for FakeOracle {
        async fn stored_height(&self) -> AnyResult<u32> {
            Ok(self.height())
        }

        async fn reads_with_fixed_format(&self, header: &[u8]) -> AnyResult<bool> {
            let [height] = Self::heights(&[header.to_vec()])[..] else {
                unreachable!()
            };
            Ok(self
                .next_version_from
                .lock()
                .unwrap()
                .is_none_or(|from| height < from))
        }

        async fn latest_election(&self) -> AnyResult<(u32, Blake2bHash)> {
            // The hash of the last election block counted from the anchor, as FakeChain serves it,
            // or another.
            if let Some(height) = self.moves_to.lock().unwrap().take() {
                *self.height.lock().unwrap() = height;
            }
            let height = self.height();
            let election = ANCHOR + (height - ANCHOR) / EPOCH * EPOCH;
            let header = if *self.another_election.lock().unwrap() {
                b"another chain's election block".to_vec()
            } else {
                election.to_be_bytes().to_vec()
            };
            Ok((height, Blake2bHasher::default().digest(&header)))
        }

        async fn parent_election_offset(&self, _version: u16) -> AnyResult<u16> {
            Ok(PARENT_ELECTION_OFFSET)
        }

        async fn estimate(&self, headers: &[Vec<u8>]) -> AnyResult<Estimate> {
            self.estimates.lock().unwrap().push(headers.len());
            ensure!(!*self.unreachable.lock().unwrap(), "connection refused");
            Ok(match self.rejection(&Self::heights(headers)) {
                Some(reason) => Estimate::Rejected(reason),
                None => Estimate::Gas(U256::from(41_000 * headers.len())),
            })
        }

        async fn store(&self, headers: Vec<Vec<u8>>, gas: U256) -> AnyResult<Stored> {
            let mut heights = Self::heights(&headers);
            if let Some(reason) = self.rejection(&heights) {
                bail!(reason);
            }
            assert_eq!(gas, U256::from(41_000 * headers.len()));
            if let Some(kept) = self.store_only.lock().unwrap().take() {
                heights.truncate(kept);
            }
            let height = *heights.last().unwrap();
            *self.height.lock().unwrap() = height;
            self.transactions.lock().unwrap().push(heights);
            Ok(Stored {
                tx_hash: TxHash::zero(),
                height,
            })
        }
    }

    fn target() -> RelayTarget {
        RelayTarget {
            oracle: EthAddress::from(ORACLE),
            network_id: NETWORK,
            geometry: ChainGeometry {
                genesis_block_number: GENESIS,
                blocks_per_batch: BATCH,
                blocks_per_epoch: EPOCH,
            },
        }
    }

    /// The headers an oracle of the node's chain stores, one every `interval` blocks.
    fn storing(interval: u32) -> StoredHeaders {
        target().geometry.stored_headers(EPOCH, interval).unwrap()
    }

    fn relay(max_headers_per_submit: u32) -> HeaderRelay {
        HeaderRelay {
            target: target(),
            headers: storing(BATCH),
            max_headers_per_submit,
        }
    }

    fn election_relay(max_headers_per_submit: u32) -> HeaderRelay {
        HeaderRelay {
            headers: storing(EPOCH),
            ..relay(max_headers_per_submit)
        }
    }

    fn progress_db() -> (MdbxDatabase, TempDir) {
        let dir = TempDir::new().unwrap();
        let db = MdbxDatabase::new(dir.path(), Default::default()).unwrap();
        db.create_regular_table(&NimiqRelayProgressTable);
        db.create_regular_table(&NimiqHeaderSubmissionTable);
        (db, dir)
    }

    fn stored_progress(db: &MdbxDatabase) -> NimiqRelayProgress {
        db.read_transaction()
            .get(&NimiqRelayProgressTable, &())
            .expect("the round records its progress")
    }

    fn progress(submitted: u32, newest: u32) -> NimiqRelayProgress {
        relay(32).progress(submitted, newest)
    }

    fn macro_heights(from: u32, to: u32) -> Vec<u32> {
        (from..=to).step_by(BATCH as usize).collect()
    }

    #[tokio::test]
    async fn submits_each_new_macro_header_on_its_own() {
        let (db, _dir) = progress_db();
        let stored = ANCHOR + 5 * BATCH;
        let chain = FakeChain::at(stored + BATCH + 17);
        let oracle = FakeOracle::at(stored);

        assert_eq!(relay(32).catch_up(&chain, &oracle, &db).await.unwrap(), 1);
        assert_eq!(oracle.transactions(), vec![vec![stored + BATCH]]);

        // Micro blocks alone bring nothing new.
        chain.advance_to(stored + 2 * BATCH - 1);
        assert_eq!(relay(32).catch_up(&chain, &oracle, &db).await.unwrap(), 0);
        assert_eq!(oracle.transactions().len(), 1);
        assert_eq!(
            stored_progress(&db),
            progress(stored + BATCH, stored + BATCH)
        );
        assert_eq!(stored_progress(&db).backlog(), 0);
    }

    #[tokio::test]
    async fn catches_up_after_an_outage_across_an_epoch() {
        let (db, _dir) = progress_db();
        // The oracle stopped ten macro blocks before an election block, and the chain went on for
        // 810 more, past the next two election blocks.
        let stored = ANCHOR + EPOCH - 10 * BATCH;
        let newest = stored + 810 * BATCH;
        let chain = FakeChain::at(newest + 42);
        let oracle = FakeOracle::at(stored);

        assert_eq!(relay(32).catch_up(&chain, &oracle, &db).await.unwrap(), 810);
        let transactions = oracle.transactions();
        assert_eq!(transactions.len(), 26);
        assert!(transactions[..25].iter().all(|tx| tx.len() == 32));
        assert_eq!(transactions[25].len(), 10);
        let submitted: Vec<u32> = transactions.concat();
        assert_eq!(submitted, macro_heights(stored + BATCH, newest));
        assert!(submitted.contains(&(ANCHOR + EPOCH)));
        assert!(submitted.contains(&(ANCHOR + 2 * EPOCH)));
        assert_eq!(stored_progress(&db), progress(newest, newest));

        // Back to one header per macro block.
        chain.advance_to(newest + BATCH);
        assert_eq!(relay(32).catch_up(&chain, &oracle, &db).await.unwrap(), 1);
        assert_eq!(oracle.transactions().last().unwrap(), &vec![newest + BATCH]);
    }

    #[tokio::test]
    async fn an_oracle_of_election_blocks_gets_only_those() {
        let (db, _dir) = progress_db();
        let relay = election_relay(32);
        let chain = FakeChain::at(ANCHOR + EPOCH - 1);
        let oracle = FakeOracle::of_elections_at(ANCHOR);

        // The checkpoints of the epoch are not submitted.
        assert_eq!(relay.catch_up(&chain, &oracle, &db).await.unwrap(), 0);
        assert!(oracle.transactions().is_empty());
        assert_eq!(stored_progress(&db), relay.progress(ANCHOR, ANCHOR));

        chain.advance_to(ANCHOR + EPOCH + 5 * BATCH);
        assert_eq!(relay.catch_up(&chain, &oracle, &db).await.unwrap(), 1);
        assert_eq!(oracle.transactions(), vec![vec![ANCHOR + EPOCH]]);
        let progress = stored_progress(&db);
        assert_eq!(progress, relay.progress(ANCHOR + EPOCH, ANCHOR + EPOCH));
        assert_eq!(progress.header_interval, EPOCH);
        assert_eq!(progress.backlog(), 0);
    }

    #[tokio::test]
    async fn an_oracle_of_election_blocks_catches_up_on_election_blocks() {
        let (db, _dir) = progress_db();
        let newest = ANCHOR + 5 * EPOCH;
        let chain = FakeChain::at(newest + 3 * BATCH);
        let oracle = FakeOracle::of_elections_at(ANCHOR + EPOCH);

        assert_eq!(
            election_relay(2)
                .catch_up(&chain, &oracle, &db)
                .await
                .unwrap(),
            4
        );
        assert_eq!(
            oracle.transactions(),
            vec![
                vec![ANCHOR + 2 * EPOCH, ANCHOR + 3 * EPOCH],
                vec![ANCHOR + 4 * EPOCH, newest],
            ]
        );
    }

    #[tokio::test]
    async fn an_oracle_of_every_few_macro_blocks_gets_those_and_the_election_blocks() {
        let (db, _dir) = progress_db();
        let interval = 240 * BATCH;
        let relay = HeaderRelay {
            headers: storing(interval),
            ..relay(32)
        };
        let chain = FakeChain::at(ANCHOR + EPOCH + 5 * BATCH);
        let oracle = FakeOracle::storing(interval, ANCHOR);

        assert_eq!(relay.catch_up(&chain, &oracle, &db).await.unwrap(), 3);
        assert_eq!(
            oracle.transactions(),
            vec![vec![
                ANCHOR + interval,
                ANCHOR + 2 * interval,
                ANCHOR + EPOCH
            ]]
        );
        assert_eq!(
            stored_progress(&db),
            relay.progress(ANCHOR + EPOCH, ANCHOR + EPOCH)
        );
    }

    #[tokio::test]
    async fn an_oracle_of_election_blocks_at_a_checkpoint_halts_the_worker() {
        let (db, _dir) = progress_db();
        let chain = FakeChain::at(ANCHOR + 2 * EPOCH);
        let oracle = FakeOracle::of_elections_at(ANCHOR + BATCH);

        let error = election_relay(32)
            .catch_up(&chain, &oracle, &db)
            .await
            .unwrap_err();
        assert!(matches!(
            error.downcast_ref::<Halt>(),
            Some(Halt::ChainMismatch(_))
        ));
    }

    #[tokio::test]
    async fn a_rejected_submission_is_retried_from_the_same_height() {
        let (db, _dir) = progress_db();
        let stored = ANCHOR + EPOCH - BATCH;
        let chain = FakeChain::at(stored + 3 * BATCH);
        let oracle = FakeOracle::at(stored);

        // A new protocol version whose header format is not set yet stalls the oracle.
        oracle.reject_from(Some((
            stored + BATCH,
            "EvmOracle: unsupported header version",
        )));
        let error = relay(32).catch_up(&chain, &oracle, &db).await.unwrap_err();
        assert!(format!("{error:#}").contains("unsupported header version"));
        assert!(!Halt::caused(&error));
        assert_eq!(oracle.height(), stored);
        assert_eq!(stored_progress(&db), progress(stored, stored + 3 * BATCH));
        assert_eq!(stored_progress(&db).backlog(), 3);

        // Once it accepts again, the next round submits the same headers, gap-free.
        oracle.reject_from(None);
        assert_eq!(relay(32).catch_up(&chain, &oracle, &db).await.unwrap(), 3);
        assert_eq!(
            oracle.transactions(),
            vec![macro_heights(stored + BATCH, stored + 3 * BATCH)]
        );
    }

    #[tokio::test]
    async fn an_oracle_holding_another_election_block_is_refused_at_start() {
        let chain = FakeChain::at(ANCHOR + EPOCH + 5 * BATCH);
        let geometry = target().geometry;
        let oracle = FakeOracle::at(ANCHOR + EPOCH + 3 * BATCH);
        let node = Blake2bHasher::default().digest(&(ANCHOR + EPOCH).to_be_bytes());
        assert_eq!(
            check_latest_election(&oracle, &chain, &geometry)
                .await
                .unwrap(),
            (ANCHOR + EPOCH + 3 * BATCH, node.clone())
        );

        oracle.hold_another_election();
        let error = check_latest_election(&oracle, &chain, &geometry)
            .await
            .unwrap_err();
        assert!(
            matches!(
                error.downcast_ref::<Halt>(),
                Some(Halt::ChainMismatch(reason))
                    if reason.contains(&format!("at {}, is {node}", ANCHOR + EPOCH))
            ),
            "{error:#}"
        );

        // A node behind the oracle's election block is waited for.
        let error = check_latest_election(&oracle, &FakeChain::at(ANCHOR + EPOCH - 1), &geometry)
            .await
            .unwrap_err();
        assert!(!Halt::caused(&error));
    }

    #[tokio::test]
    async fn an_oracle_holding_another_election_block_halts_the_worker() {
        // Whatever the refused header's version: no format the owner sets changes which election
        // block the oracle holds.
        for new_version in [false, true] {
            let (db, _dir) = progress_db();
            let stored = ANCHOR + EPOCH - 6 * BATCH;
            let chain = FakeChain::at(stored + 10 * BATCH);
            let oracle = FakeOracle::at(stored);
            oracle.hold_another_election();
            let election = ANCHOR + EPOCH;
            if new_version {
                oracle.next_version_from(election);
            }

            // The oracle refuses the sixth header, the election block, for its parent election; the
            // five before it go in.
            oracle.reject_from(Some((election, WRONG_PARENT_ELECTION)));
            let error = relay(32).catch_up(&chain, &oracle, &db).await.unwrap_err();
            assert!(
                matches!(
                    error.downcast_ref::<Halt>(),
                    Some(Halt::ChainMismatch(reason))
                        if reason.contains(&format!("at {ANCHOR}, is "))
                ),
                "{error:#}"
            );
            assert!(format!("{error:#}").contains(WRONG_PARENT_ELECTION));
            assert_eq!(
                oracle.transactions(),
                vec![macro_heights(stored + BATCH, election - BATCH)]
            );
        }
    }

    #[tokio::test]
    async fn a_latest_format_reading_the_parent_election_elsewhere_halts_the_worker() {
        let (db, _dir) = progress_db();
        let chain = FakeChain::at(ANCHOR + 10 * BATCH);
        let oracle = FakeOracle::at(ANCHOR);

        // The oracle holds the node's election block, so its own format, which the owner can no
        // longer correct, reads the parent election hash at the wrong offset: it refuses the first
        // header after the anchor.
        oracle.reject_from(Some((ANCHOR + BATCH, WRONG_PARENT_ELECTION)));
        let error = relay(32).catch_up(&chain, &oracle, &db).await.unwrap_err();
        assert!(
            matches!(
                error.downcast_ref::<Halt>(),
                Some(Halt::WrongFormat(reason))
                    if reason.contains(&format!("at byte {PARENT_ELECTION_OFFSET}"))
            ),
            "{error:#}"
        );
        assert!(oracle.transactions().is_empty());
    }

    #[tokio::test]
    async fn a_refusal_the_oracle_has_moved_past_is_retried() {
        let (db, _dir) = progress_db();
        let chain = FakeChain::at(ANCHOR + 10 * BATCH);
        let oracle = FakeOracle::at(ANCHOR);

        // Another writer stores the header between the refusal and the diagnosis.
        oracle.reject_from(Some((ANCHOR + BATCH, WRONG_PARENT_ELECTION)));
        oracle.move_on_diagnosis(ANCHOR + BATCH);
        let error = relay(32).catch_up(&chain, &oracle, &db).await.unwrap_err();
        assert!(!Halt::caused(&error), "{error:#}");
        assert!(format!("{error:#}").contains("has moved"));
    }

    #[tokio::test]
    async fn a_new_versions_format_reading_the_parent_election_elsewhere_is_retried() {
        let (db, _dir) = progress_db();
        let stored = ANCHOR + EPOCH - 3 * BATCH;
        let chain = FakeChain::at(stored + 5 * BATCH);
        let oracle = FakeOracle::at(stored);

        // The election block starts a new version, whose format reads the parent election hash at
        // the wrong offset. The owner can still correct it, so the worker does not halt.
        let election = ANCHOR + EPOCH;
        oracle.next_version_from(election);
        oracle.reject_from(Some((election, WRONG_PARENT_ELECTION)));
        let error = relay(32).catch_up(&chain, &oracle, &db).await.unwrap_err();
        assert!(!Halt::caused(&error));
        let message = format!("{error:#}");
        assert!(message.contains("first header of a new protocol version"));
        assert!(message.contains(&format!("at byte {PARENT_ELECTION_OFFSET}")));
        assert_eq!(oracle.height(), election - BATCH);

        // Once the format is corrected, the same header goes in, and the chain continues.
        oracle.reject_from(None);
        assert_eq!(relay(32).catch_up(&chain, &oracle, &db).await.unwrap(), 3);
        assert_eq!(oracle.height(), stored + 5 * BATCH);
    }

    /// The worker tells a refused parent election from other refusals by the oracle's reason.
    #[test]
    fn the_oracle_gives_the_parent_election_reason_the_worker_looks_for() {
        let oracle = include_str!("../../evm/oracle/contracts/2_EvmOracle.sol");
        assert!(oracle.contains(&format!("\"{WRONG_PARENT_ELECTION}\"")));
    }

    #[test]
    fn a_headers_version_follows_its_network_id() {
        assert_eq!(header_version(&[5, 0, 3, 0xff]), Some(3));
        assert_eq!(header_version(&[5, 1, 0]), Some(256));
        assert_eq!(header_version(&[5, 0]), None);
    }

    #[tokio::test]
    async fn the_headers_before_a_rejected_one_are_still_stored() {
        let (db, _dir) = progress_db();
        let stored = ANCHOR + 4 * BATCH;
        let chain = FakeChain::at(stored + 10 * BATCH);
        let oracle = FakeOracle::at(stored);

        // The sixth header is rejected, and with it the batch of ten, but the first five go in.
        oracle.reject_from(Some((
            stored + 6 * BATCH,
            "EvmOracle: unsupported header version",
        )));
        let error = relay(32).catch_up(&chain, &oracle, &db).await.unwrap_err();
        assert!(format!("{error:#}").contains(&format!(
            "Cannot submit the macro header at {}",
            stored + 6 * BATCH
        )));
        assert_eq!(
            oracle.transactions(),
            vec![macro_heights(stored + BATCH, stored + 5 * BATCH)]
        );
        assert_eq!(oracle.height(), stored + 5 * BATCH);
    }

    #[tokio::test]
    async fn an_estimate_that_fails_to_arrive_does_not_shrink_the_batch() {
        let (db, _dir) = progress_db();
        let stored = ANCHOR + 4 * BATCH;
        let chain = FakeChain::at(stored + 10 * BATCH);
        let oracle = FakeOracle::at(stored);
        *oracle.unreachable.lock().unwrap() = true;

        let error = relay(32).catch_up(&chain, &oracle, &db).await.unwrap_err();
        assert!(format!("{error:#}").contains("connection refused"));
        assert_eq!(*oracle.estimates.lock().unwrap(), vec![10]);
        assert!(oracle.transactions().is_empty());
    }

    #[tokio::test]
    async fn the_heights_the_oracle_holds_count_not_the_ones_sent() {
        let (db, _dir) = progress_db();
        let stored = ANCHOR + 4 * BATCH;
        let chain = FakeChain::at(stored + 10 * BATCH);
        let oracle = FakeOracle::at(stored);
        // The first transaction mined is an earlier one at the same nonce, with one header.
        *oracle.store_only.lock().unwrap() = Some(1);

        assert_eq!(relay(32).catch_up(&chain, &oracle, &db).await.unwrap(), 10);
        assert_eq!(
            oracle.transactions(),
            vec![
                vec![stored + BATCH],
                macro_heights(stored + 2 * BATCH, stored + 10 * BATCH)
            ]
        );
        assert_eq!(
            stored_progress(&db),
            progress(stored + 10 * BATCH, stored + 10 * BATCH)
        );
    }

    #[tokio::test]
    async fn the_headers_fetched_before_a_pruned_one_all_go_in_before_the_halt() {
        let (db, _dir) = progress_db();
        let stored = ANCHOR + 4 * BATCH;
        let chain = FakeChain::at(stored + 5 * BATCH);
        chain.prune(stored + 4 * BATCH);
        let oracle = FakeOracle::at(stored);
        // The first transaction mined is an earlier one at the same nonce, with one header.
        *oracle.store_only.lock().unwrap() = Some(1);

        let error = relay(32).catch_up(&chain, &oracle, &db).await.unwrap_err();
        assert!(matches!(
            error.downcast_ref::<Halt>(),
            Some(Halt::Pruned(height)) if *height == stored + 4 * BATCH
        ));
        assert_eq!(
            oracle.transactions(),
            vec![
                vec![stored + BATCH],
                macro_heights(stored + 2 * BATCH, stored + 3 * BATCH)
            ]
        );
    }

    #[tokio::test]
    async fn a_pruned_header_after_a_rejected_one_reports_the_rejection() {
        let (db, _dir) = progress_db();
        let stored = ANCHOR + 4 * BATCH;
        let chain = FakeChain::at(stored + 8 * BATCH);
        chain.prune(stored + 6 * BATCH);
        let oracle = FakeOracle::at(stored);
        oracle.reject_from(Some((
            stored + 3 * BATCH,
            "EvmOracle: unsupported header version",
        )));

        let error = relay(32).catch_up(&chain, &oracle, &db).await.unwrap_err();
        assert!(!Halt::caused(&error));
        assert!(format!("{error:#}").contains(&format!(
            "Cannot submit the macro header at {}",
            stored + 3 * BATCH
        )));
        assert_eq!(
            oracle.transactions(),
            vec![macro_heights(stored + BATCH, stored + 2 * BATCH)]
        );
    }

    #[tokio::test]
    async fn a_node_behind_the_oracle_submits_nothing() {
        let (db, _dir) = progress_db();
        let stored = ANCHOR + 20 * BATCH;
        let chain = FakeChain::at(stored - BATCH - 1);
        let oracle = FakeOracle::at(stored);

        assert_eq!(relay(32).catch_up(&chain, &oracle, &db).await.unwrap(), 0);
        assert!(oracle.transactions().is_empty());
        assert_eq!(stored_progress(&db), progress(stored, stored - 2 * BATCH));
        assert_eq!(stored_progress(&db).backlog(), 0);
    }

    #[tokio::test]
    async fn a_pruned_next_header_halts_the_worker() {
        let (db, _dir) = progress_db();
        let stored = ANCHOR + 3 * BATCH;
        let chain = FakeChain::at(stored + 4 * BATCH);
        chain.prune(stored + BATCH);
        let oracle = FakeOracle::at(stored);

        let error = relay(32).catch_up(&chain, &oracle, &db).await.unwrap_err();
        assert!(Halt::caused(&error));
        assert!(matches!(
            error.downcast_ref::<Halt>(),
            Some(Halt::Pruned(height)) if *height == stored + BATCH
        ));
        assert!(oracle.transactions().is_empty());
    }

    #[tokio::test]
    async fn the_headers_before_a_pruned_one_go_in_before_the_halt() {
        let (db, _dir) = progress_db();
        // The node pruned the checkpoints after an election but kept the election block itself.
        let stored = ANCHOR + EPOCH - 2 * BATCH;
        let chain = FakeChain::at(stored + 6 * BATCH);
        for height in [ANCHOR + EPOCH + BATCH, ANCHOR + EPOCH + 2 * BATCH] {
            chain.prune(height);
        }
        let oracle = FakeOracle::at(stored);

        let error = relay(32).catch_up(&chain, &oracle, &db).await.unwrap_err();
        assert!(matches!(
            error.downcast_ref::<Halt>(),
            Some(Halt::Pruned(height)) if *height == ANCHOR + EPOCH + BATCH
        ));
        assert_eq!(
            oracle.transactions(),
            vec![macro_heights(stored + BATCH, ANCHOR + EPOCH)]
        );
    }

    #[tokio::test]
    async fn a_header_declined_for_another_reason_is_retried() {
        let (db, _dir) = progress_db();
        let stored = ANCHOR + 3 * BATCH;
        let chain = FakeChain::at(stored + BATCH);
        chain.decline(stored + BATCH);
        let oracle = FakeOracle::at(stored);

        let error = relay(32).catch_up(&chain, &oracle, &db).await.unwrap_err();
        assert!(!Halt::caused(&error));
        assert!(format!("{error:#}").contains("Method not found"));
    }

    #[tokio::test]
    async fn an_oracle_off_the_macro_grid_halts_the_worker() {
        let (db, _dir) = progress_db();
        let chain = FakeChain::at(ANCHOR + 10 * BATCH);
        let oracle = FakeOracle::at(ANCHOR + 7);

        let error = relay(32).catch_up(&chain, &oracle, &db).await.unwrap_err();
        assert!(matches!(
            error.downcast_ref::<Halt>(),
            Some(Halt::ChainMismatch(_))
        ));
    }

    fn oracle_chain() -> OracleChain {
        OracleChain {
            network_id: NETWORK,
            blocks_per_epoch: EPOCH,
            header_interval: BATCH,
            anchor_height: ANCHOR,
            latest_height: ANCHOR,
        }
    }

    #[test]
    fn an_oracle_anchored_off_the_nodes_election_blocks_halts_the_worker() {
        let target = target();
        for interval in [BATCH, EPOCH] {
            let anchored = |anchor_height| OracleChain {
                header_interval: interval,
                anchor_height,
                latest_height: ANCHOR + EPOCH,
                ..oracle_chain()
            };
            // A checkpoint, the last one before an election, and a height below the genesis.
            for anchor_height in [ANCHOR + BATCH, ANCHOR + EPOCH - BATCH, GENESIS - EPOCH] {
                assert!(
                    matches!(
                        target.check(&anchored(anchor_height), None),
                        Err(Halt::ChainMismatch(reason)) if reason.contains("not an election block")
                    ),
                    "{interval} {anchor_height}"
                );
            }
            // The genesis and any later election block pass.
            for anchor_height in [GENESIS, ANCHOR, ANCHOR + EPOCH] {
                assert!(target.check(&anchored(anchor_height), None).is_ok());
            }
        }
    }

    #[test]
    fn an_oracle_of_the_nodes_chain_passes() {
        let target = target();
        assert_eq!(
            target.check(&oracle_chain(), None).unwrap().interval(),
            BATCH
        );
        assert!(target
            .check(&oracle_chain(), Some(&progress(ANCHOR, ANCHOR + BATCH)))
            .is_ok());
        // A replaced oracle on the same chain only takes over the progress record.
        let replaced = NimiqRelayProgress {
            oracle: [8; 20],
            ..progress(ANCHOR, ANCHOR)
        };
        assert!(target.check(&oracle_chain(), Some(&replaced)).is_ok());
    }

    #[test]
    fn an_oracle_of_the_nodes_election_blocks_passes() {
        let target = target();
        let elections = OracleChain {
            header_interval: EPOCH,
            latest_height: ANCHOR + EPOCH,
            ..oracle_chain()
        };
        assert_eq!(target.check(&elections, None).unwrap().interval(), EPOCH);
        // The database of an oracle of other macro blocks on the same chain is not foreign.
        let recorded = election_relay(32).progress(ANCHOR, ANCHOR);
        assert!(target.check(&elections, Some(&recorded)).is_ok());
        assert!(target.check(&oracle_chain(), Some(&recorded)).is_ok());

        let at_a_checkpoint = OracleChain {
            latest_height: ANCHOR + BATCH,
            ..elections
        };
        assert!(matches!(
            target.check(&at_a_checkpoint, None),
            Err(Halt::ChainMismatch(_))
        ));
    }

    #[test]
    fn an_oracle_of_any_whole_number_of_batches_that_divides_the_epoch_passes() {
        let target = target();
        for batches in [2, 3, 360] {
            let oracle = OracleChain {
                header_interval: batches * BATCH,
                latest_height: ANCHOR + EPOCH - batches * BATCH,
                ..oracle_chain()
            };
            assert_eq!(
                target.check(&oracle, None).unwrap().interval(),
                batches * BATCH
            );
        }

        let off_its_grid = OracleChain {
            header_interval: 2 * BATCH,
            latest_height: ANCHOR + BATCH,
            ..oracle_chain()
        };
        assert!(matches!(
            target.check(&off_its_grid, None),
            Err(Halt::ChainMismatch(_))
        ));
    }

    #[test]
    fn an_oracle_of_another_chain_halts_the_worker() {
        let target = target();
        let other_network = OracleChain {
            network_id: 24,
            ..oracle_chain()
        };
        let other_batch = OracleChain {
            header_interval: 32,
            ..oracle_chain()
        };
        // 720 batches are no whole number of 7.
        let seven_batches = OracleChain {
            header_interval: 7 * BATCH,
            ..oracle_chain()
        };
        let a_batch_and_a_half = OracleChain {
            header_interval: BATCH + BATCH / 2,
            ..oracle_chain()
        };
        let other_epoch = OracleChain {
            blocks_per_epoch: 4 * BATCH,
            ..oracle_chain()
        };
        let elections_of_other_epochs = OracleChain {
            header_interval: 4 * BATCH,
            ..other_epoch
        };
        let off_grid = OracleChain {
            latest_height: ANCHOR + 1,
            ..oracle_chain()
        };
        for oracle in [
            other_network,
            other_batch,
            seven_batches,
            a_batch_and_a_half,
            other_epoch,
            elections_of_other_epochs,
            off_grid,
        ] {
            assert!(matches!(
                target.check(&oracle, None),
                Err(Halt::ChainMismatch(_))
            ));
        }
    }

    #[test]
    fn a_database_of_another_chain_halts_the_worker() {
        let target = target();
        let recorded = progress(ANCHOR, ANCHOR);
        for foreign in [
            NimiqRelayProgress {
                network_id: 24,
                ..recorded
            },
            NimiqRelayProgress {
                header_interval: 32,
                ..recorded
            },
            NimiqRelayProgress {
                header_interval: 7 * BATCH,
                ..recorded
            },
        ] {
            assert!(matches!(
                target.check(&oracle_chain(), Some(&foreign)),
                Err(Halt::ForeignDatabase(_))
            ));
        }
    }

    #[test]
    fn a_bump_raises_both_fees_by_more_than_a_tenth() {
        let fees = Fees {
            max_fee: U256::from(100),
            max_priority_fee: U256::from(1),
        }
        .bumped();
        assert_eq!(fees.max_fee, U256::from(120));
        // Even the smallest fee rises.
        assert_eq!(fees.max_priority_fee, U256::from(2));
    }

    // ---- sending ----------------------------------------------------------------------------

    /// What the fake node does with the `n`-th transaction sent to it.
    #[derive(Clone, Copy)]
    enum OnSend {
        /// Takes it and mines it at once.
        Mine,
        /// Takes it, and mines the `i`-th transaction sent instead.
        MineEarlier(usize),
        /// Takes it and mines it, after the transactions ahead of it, but it reverts.
        MineReverted,
        /// Mines the `i`-th transaction sent, then refuses this one: its nonce is taken.
        RefuseAfterMining(usize),
        /// Takes it, and the current fees become these.
        SetFees(Fees),
        /// Takes it, but another transaction of the owner's takes its nonce.
        TakeNonce,
        /// Takes it, but no answer arrives.
        Unanswered,
        /// Refuses it.
        Refuse,
        /// Refuses it, and cannot say afterwards whether it holds it.
        RefuseUnknowable,
        /// Takes it, and the pool then counts only this many: the transactions from that nonce
        /// on fell out, this one among them. The current fees may change too.
        PendingFallsTo(u64, Option<Fees>),
    }

    #[derive(Default)]
    struct Node {
        mined: u64,
        pending: u64,
        fees: Fees,
        /// Every transaction signed: its nonce and bid, by hash.
        signed: HashMap<TxHash, (U256, Fees)>,
        /// Every transaction sent, in order, taken or not.
        sent: Vec<(U256, Fees, TxHash)>,
        known: HashSet<TxHash>,
        knows_fails: bool,
        receipts: HashMap<TxHash, TransactionReceipt>,
        on_send: HashMap<usize, OnSend>,
    }

    struct FakeSender(Mutex<Node>);

    impl FakeSender {
        fn new(mined: u64, pending: u64, on_send: &[(usize, OnSend)]) -> Self {
            Self(Mutex::new(Node {
                mined,
                pending,
                fees: fees(30, 90),
                on_send: on_send.iter().copied().collect(),
                ..Default::default()
            }))
        }

        fn sent(&self) -> Vec<(U256, Fees, TxHash)> {
            self.0.lock().unwrap().sent.clone()
        }

        fn on_next_send(&self, on_send: OnSend) {
            let mut node = self.0.lock().unwrap();
            let next = node.sent.len();
            node.on_send.insert(next, on_send);
        }

        fn mine(node: &mut Node, hash: TxHash) {
            let (nonce, _) = node.signed[&hash];
            node.receipts.insert(
                hash,
                TransactionReceipt {
                    transaction_hash: hash,
                    status: Some(1u64.into()),
                    ..Default::default()
                },
            );
            node.known.insert(hash);
            node.mined = node.mined.max(nonce.as_u64() + 1);
            node.pending = node.pending.max(node.mined);
        }
    }

    impl TransactionSender for FakeSender {
        async fn nonces(&self) -> AnyResult<Nonces> {
            let node = self.0.lock().unwrap();
            Ok(Nonces {
                mined: node.mined.into(),
                pending: node.pending.max(node.mined).into(),
            })
        }

        async fn current_fees(&self) -> AnyResult<Fees> {
            Ok(self.0.lock().unwrap().fees)
        }

        async fn sign(&self, tx: &Eip1559TransactionRequest) -> AnyResult<(TxHash, Bytes)> {
            let nonce = tx.nonce.unwrap();
            let bid = Fees {
                max_fee: tx.max_fee_per_gas.unwrap(),
                max_priority_fee: tx.max_priority_fee_per_gas.unwrap(),
            };
            // The same transaction signs to the same hash, as with a deterministic signer.
            let mut preimage = [0u8; 96];
            nonce.to_big_endian(&mut preimage[..32]);
            bid.max_fee.to_big_endian(&mut preimage[32..64]);
            bid.max_priority_fee.to_big_endian(&mut preimage[64..]);
            let hash = TxHash::from(keccak256(preimage));
            self.0.lock().unwrap().signed.insert(hash, (nonce, bid));
            Ok((hash, Bytes::from(hash.0.to_vec())))
        }

        async fn send_raw(&self, raw: Bytes) -> Result<(), SendError> {
            let hash = TxHash::from_slice(&raw);
            let mut node = self.0.lock().unwrap();
            let (nonce, bid) = node.signed[&hash];
            let index = node.sent.len();
            node.sent.push((nonce, bid, hash));
            let on_send = node.on_send.get(&index).copied();
            let refused = matches!(
                on_send,
                Some(OnSend::Refuse | OnSend::RefuseUnknowable | OnSend::RefuseAfterMining(_))
            );
            if !refused {
                node.known.insert(hash);
                node.pending = node.pending.max(nonce.as_u64() + 1);
            }
            match on_send {
                Some(OnSend::Mine) => Self::mine(&mut node, hash),
                Some(OnSend::MineReverted) => {
                    Self::mine(&mut node, hash);
                    node.receipts.get_mut(&hash).unwrap().status = Some(0u64.into());
                }
                Some(OnSend::MineEarlier(earlier)) => {
                    let earlier = node.sent[earlier].2;
                    Self::mine(&mut node, earlier);
                }
                Some(OnSend::RefuseAfterMining(earlier)) => {
                    let earlier = node.sent[earlier].2;
                    Self::mine(&mut node, earlier);
                    return Err(SendError::Refused("nonce too low".into()));
                }
                Some(OnSend::SetFees(fees)) => node.fees = fees,
                Some(OnSend::TakeNonce) => {
                    node.mined = nonce.as_u64() + 1;
                    node.pending = node.pending.max(node.mined);
                }
                Some(OnSend::Unanswered) => {
                    return Err(SendError::Unanswered("request timed out".into()))
                }
                Some(OnSend::Refuse) => {
                    return Err(SendError::Refused(
                        "insufficient funds for gas * price + value".into(),
                    ))
                }
                Some(OnSend::RefuseUnknowable) => {
                    node.knows_fails = true;
                    return Err(SendError::Refused("already known".into()));
                }
                Some(OnSend::PendingFallsTo(pending, fees)) => {
                    node.pending = pending;
                    node.known.remove(&hash);
                    if let Some(fees) = fees {
                        node.fees = fees;
                    }
                }
                None => {}
            }
            Ok(())
        }

        async fn knows(&self, hash: TxHash) -> AnyResult<bool> {
            let node = self.0.lock().unwrap();
            ensure!(!node.knows_fails, "request timed out");
            Ok(node.known.contains(&hash))
        }

        async fn receipt(&self, hash: TxHash) -> AnyResult<Option<TransactionReceipt>> {
            Ok(self.0.lock().unwrap().receipts.get(&hash).cloned())
        }
    }

    fn fees(tip: u64, max: u64) -> Fees {
        Fees {
            max_fee: U256::from(max) * 1_000_000_000u64,
            max_priority_fee: U256::from(tip) * 1_000_000_000u64,
        }
    }

    const FAST: ReceiptWait = ReceiptWait {
        timeout: Duration::from_millis(20),
        poll_interval: Duration::from_millis(2),
    };

    async fn send(
        sender: &FakeSender,
        outstanding: &OutstandingStore,
    ) -> AnyResult<TransactionReceipt> {
        send_until_mined(sender, Eip1559TransactionRequest::new(), outstanding, FAST).await
    }

    fn owner() -> SubmissionOwner {
        SubmissionOwner {
            sender: EthAddress::from([1; 20]),
            chain_id: 137,
            oracle: EthAddress::from(ORACLE),
        }
    }

    #[tokio::test]
    async fn a_submission_mined_at_once_is_sent_once() {
        let sender = FakeSender::new(7, 7, &[(0, OnSend::Mine)]);
        let outstanding = OutstandingStore::in_memory();

        let receipt = send(&sender, &outstanding).await.unwrap();
        let sent = sender.sent();
        assert_eq!(sent.len(), 1);
        assert_eq!((sent[0].0, sent[0].1), (7.into(), fees(30, 90)));
        assert_eq!(receipt.transaction_hash, sent[0].2);
        assert!(outstanding.all().is_empty());
    }

    #[tokio::test]
    async fn bids_stay_within_a_fifth_of_the_market_while_nothing_is_mined() {
        let sender = FakeSender::new(7, 7, &[]);
        let outstanding = OutstandingStore::in_memory();

        for _ in 0..3 {
            let error = send(&sender, &outstanding).await.unwrap_err();
            assert!(format!("{error:#}").contains("not mined in this round"));
        }
        // One bid at the market, then one a fifth above it, sent again from then on: a node that
        // holds the first without spreading it takes and spreads the second.
        let sent = sender.sent();
        assert_eq!(sent.len(), 3 * (FEE_BUMPS as usize + 1));
        assert_eq!(sent[0].1, fees(30, 90));
        assert!(sent[1..]
            .iter()
            .all(|(nonce, bid, _)| (*nonce, *bid) == (7.into(), fees(30, 90).bumped())));
        assert_eq!(outstanding.all()[0].hashes.len(), 2);
    }

    #[tokio::test]
    async fn a_market_that_moves_past_the_bid_is_outbid() {
        // The base fee jumps past what a fifth more would bid.
        let raised = fees(30, 400);
        let sender = FakeSender::new(7, 7, &[(0, OnSend::SetFees(raised)), (1, OnSend::Mine)]);
        let outstanding = OutstandingStore::in_memory();

        send(&sender, &outstanding).await.unwrap();
        let sent = sender.sent();
        assert_eq!(sent[1].0, sent[0].0);
        assert_eq!(sent[1].1, raised.max(sent[0].1.bumped()));
    }

    #[tokio::test]
    async fn a_tip_that_moves_past_the_bid_is_outbid_too() {
        // After one bump above the market, only the tip rises past the bid.
        let sender = FakeSender::new(
            7,
            7,
            &[(1, OnSend::SetFees(fees(40, 90))), (2, OnSend::Mine)],
        );
        let outstanding = OutstandingStore::in_memory();

        send(&sender, &outstanding).await.unwrap();
        let sent = sender.sent();
        assert_eq!(sent[1].1, fees(30, 90).bumped());
        assert!(sent[2].1.max_priority_fee > fees(40, 90).max_priority_fee);
    }

    #[tokio::test]
    async fn a_submission_the_pool_dropped_goes_out_again_at_the_market() {
        // The pool drops the submission, and the market falls back from a spike.
        let lower = fees(30, 90);
        let sender = FakeSender::new(
            7,
            7,
            &[
                (0, OnSend::PendingFallsTo(7, Some(lower))),
                (1, OnSend::Mine),
            ],
        );
        sender.0.lock().unwrap().fees = fees(30, 200);
        let outstanding = OutstandingStore::in_memory();

        send(&sender, &outstanding).await.unwrap();
        let sent = sender.sent();
        assert_eq!(sent[0].1, fees(30, 200));
        assert_eq!((sent[1].0, sent[1].1), (7.into(), lower));
    }

    #[tokio::test]
    async fn the_original_may_be_the_one_mined() {
        let sender = FakeSender::new(7, 7, &[(1, OnSend::MineEarlier(0))]);
        let outstanding = OutstandingStore::in_memory();
        let receipt = send(&sender, &outstanding).await.unwrap();
        assert_eq!(receipt.transaction_hash, sender.sent()[0].2);

        // Or it is mined just as the node refuses its replacement at a higher bid.
        let sender = FakeSender::new(
            7,
            7,
            &[
                (0, OnSend::SetFees(fees(30, 400))),
                (1, OnSend::RefuseAfterMining(0)),
            ],
        );
        let outstanding = OutstandingStore::in_memory();
        let receipt = send(&sender, &outstanding).await.unwrap();
        assert_eq!(receipt.transaction_hash, sender.sent()[0].2);
        assert!(outstanding.all().is_empty());
    }

    #[tokio::test]
    async fn a_refused_replacement_leaves_the_earlier_bid_standing() {
        // The market moves, and every replacement is refused.
        let mut on_send = vec![(0, OnSend::SetFees(fees(30, 400)))];
        on_send.extend((1..=FEE_BUMPS as usize).map(|index| (index, OnSend::Refuse)));
        let sender = FakeSender::new(7, 7, &on_send);
        let outstanding = OutstandingStore::in_memory();

        send(&sender, &outstanding).await.unwrap_err();
        let first = sender.sent()[0];
        assert_eq!(
            outstanding.all(),
            vec![Outstanding {
                nonce: 7.into(),
                fees: first.1,
                hashes: vec![first.2],
            }]
        );
    }

    #[tokio::test]
    async fn a_submission_without_an_answer_is_still_watched() {
        let sender = FakeSender::new(
            7,
            7,
            &[(0, OnSend::Unanswered), (1, OnSend::MineEarlier(0))],
        );
        let outstanding = OutstandingStore::in_memory();

        let receipt = send(&sender, &outstanding).await.unwrap();
        assert_eq!(receipt.transaction_hash, sender.sent()[0].2);
    }

    #[tokio::test]
    async fn a_refusal_the_node_cannot_explain_keeps_the_submission() {
        let sender = FakeSender::new(
            7,
            7,
            &[(0, OnSend::RefuseUnknowable), (1, OnSend::MineEarlier(0))],
        );
        let outstanding = OutstandingStore::in_memory();

        let receipt = send(&sender, &outstanding).await.unwrap();
        assert_eq!(receipt.transaction_hash, sender.sent()[0].2);
    }

    #[tokio::test]
    async fn a_refused_first_send_is_the_error() {
        let sender = FakeSender::new(7, 7, &[(0, OnSend::Refuse)]);
        let outstanding = OutstandingStore::in_memory();

        let error = send(&sender, &outstanding).await.unwrap_err();
        assert!(format!("{error:#}").contains("insufficient funds"));
        assert!(outstanding.all().is_empty());
    }

    #[tokio::test]
    async fn a_later_round_carries_on_from_its_own_pending_submission() {
        let sender = FakeSender::new(7, 7, &[]);
        let outstanding = OutstandingStore::in_memory();
        send(&sender, &outstanding).await.unwrap_err();
        let earlier = outstanding.all()[0].clone();

        // The market has moved past the earlier bid.
        let raised = fees(30, 400);
        sender.0.lock().unwrap().fees = raised;
        sender.on_next_send(OnSend::Mine);
        let receipt = send(&sender, &outstanding).await.unwrap();
        let resumed = *sender.sent().last().unwrap();
        assert_eq!(receipt.transaction_hash, resumed.2);
        assert_eq!(resumed.0, earlier.nonce);
        assert_eq!(resumed.1, raised.max(earlier.fees.bumped()));
    }

    #[tokio::test]
    async fn a_restarted_worker_recognizes_its_own_pending_submission() {
        let (db, _dir) = progress_db();
        let sender = FakeSender::new(7, 7, &[]);
        send(&sender, &OutstandingStore::persisted(db.clone(), owner()))
            .await
            .unwrap_err();

        let restarted = OutstandingStore::persisted(db.clone(), owner());
        assert_eq!(restarted.all()[0].nonce, 7.into());
        sender.0.lock().unwrap().fees = fees(30, 400);
        sender.on_next_send(OnSend::Mine);
        send(&sender, &restarted).await.unwrap();
        // Replaced at its own nonce, not queued behind itself at the next one.
        assert_eq!(sender.sent().last().unwrap().0, 7.into());
        assert!(OutstandingStore::persisted(db, owner()).all().is_empty());
    }

    #[test]
    fn a_record_of_another_key_chain_or_oracle_is_not_this_workers() {
        let (db, _dir) = progress_db();
        let store = OutstandingStore::persisted(db.clone(), owner());
        store.put(Outstanding {
            nonce: 7.into(),
            fees: fees(30, 90),
            hashes: vec![TxHash::from_low_u64_be(1)],
        });

        assert_eq!(
            OutstandingStore::persisted(db.clone(), owner()).all().len(),
            1
        );
        for other in [
            SubmissionOwner {
                sender: EthAddress::from([2; 20]),
                ..owner()
            },
            SubmissionOwner {
                chain_id: 80_002,
                ..owner()
            },
            SubmissionOwner {
                oracle: EthAddress::from([9; 20]),
                ..owner()
            },
        ] {
            assert!(OutstandingStore::persisted(db.clone(), other)
                .all()
                .is_empty());
        }
    }

    #[tokio::test]
    async fn another_pending_transaction_is_queued_behind_never_replaced() {
        // An operator transaction is pending at nonce 7.
        let sender = FakeSender::new(7, 8, &[]);
        let outstanding = OutstandingStore::in_memory();

        let error = send(&sender, &outstanding).await.unwrap_err();
        assert!(format!("{error:#}").contains("not mined"));
        // Sent once at nonce 8, then left to wait: outbidding cannot pass the transaction ahead.
        let sent = sender.sent();
        assert_eq!(sent.len(), 1);
        assert_eq!((sent[0].0, sent[0].1), (8.into(), fees(30, 90)));
        assert_eq!(outstanding.all()[0].nonce, 8.into());
    }

    /// Another relayer with the same key has a submission pending at nonce 7, so this one queues
    /// at 8. The other's is mined first and stores the headers, and this one reverts: the round
    /// fails without halting and forgets the submission, so the next starts from the height the
    /// other stored.
    #[tokio::test]
    async fn a_queued_submission_that_reverts_fails_the_round_and_is_forgotten() {
        let sender = FakeSender::new(7, 8, &[(0, OnSend::MineReverted)]);
        let outstanding = OutstandingStore::in_memory();

        let receipt = send(&sender, &outstanding).await.unwrap();
        assert_eq!(sender.sent()[0].0, 8.into());
        assert_eq!(receipt.transaction_hash, sender.sent()[0].2);
        assert!(outstanding.all().is_empty());

        let error = stored(&receipt, EthAddress::from(ORACLE)).unwrap_err();
        assert!(format!("{error:#}").contains("reverted"));
        assert!(!Halt::caused(&error));
    }

    #[tokio::test]
    async fn a_queued_submission_that_fell_out_of_the_pool_is_sent_again() {
        // The operator's transaction at 7 stays; the submission at 8 falls out.
        let sender = FakeSender::new(7, 8, &[(0, OnSend::PendingFallsTo(8, None))]);
        let outstanding = OutstandingStore::in_memory();

        send(&sender, &outstanding).await.unwrap_err();
        let sent = sender.sent();
        assert_eq!(sent[1], sent[0]);
    }

    #[tokio::test]
    async fn a_vanished_transaction_ahead_frees_its_nonce() {
        // Operator transactions are pending at 7 and 8; the one at 8 vanishes.
        let sender = FakeSender::new(
            7,
            9,
            &[(0, OnSend::PendingFallsTo(8, None)), (1, OnSend::Mine)],
        );
        let outstanding = OutstandingStore::in_memory();

        let receipt = send(&sender, &outstanding).await.unwrap();
        let sent = sender.sent();
        assert_eq!(sent[0].0, 9.into());
        assert_eq!(sent[1].0, 8.into());
        assert_eq!(receipt.transaction_hash, sent[1].2);

        // The submission left at 9 is still this worker's: once 8 is mined it is next, and the
        // next round replaces it rather than queueing behind it.
        assert_eq!(outstanding.all()[0].nonce, 9.into());
        {
            let mut node = sender.0.lock().unwrap();
            node.mined = 9;
            node.pending = 10;
        }
        sender.on_next_send(OnSend::Mine);
        send(&sender, &outstanding).await.unwrap();
        assert_eq!(sender.sent().last().unwrap().0, 9.into());
        assert!(outstanding.all().is_empty());
    }

    #[tokio::test]
    async fn a_nonce_taken_by_another_transaction_drops_the_submission() {
        let sender = FakeSender::new(7, 7, &[(0, OnSend::TakeNonce)]);
        let outstanding = OutstandingStore::in_memory();

        let error = send(&sender, &outstanding).await.unwrap_err();
        assert!(format!("{error:#}").contains("took nonce 7"));
        assert!(outstanding.all().is_empty());
        assert_eq!(sender.sent().len(), 1);
    }

    #[tokio::test]
    async fn a_settled_earlier_submission_is_not_resumed() {
        // An earlier round's submission at nonce 5 was mined; its receipt must not answer for
        // this one.
        let sender = FakeSender::new(7, 7, &[(0, OnSend::Mine)]);
        let old = TxHash::from_low_u64_be(5);
        sender.0.lock().unwrap().receipts.insert(
            old,
            TransactionReceipt {
                transaction_hash: old,
                status: Some(1u64.into()),
                ..Default::default()
            },
        );
        let outstanding = OutstandingStore::in_memory();
        outstanding.put(Outstanding {
            nonce: 5.into(),
            fees: fees(30, 90),
            hashes: vec![old],
        });

        let receipt = send(&sender, &outstanding).await.unwrap();
        let sent = sender.sent();
        assert_eq!(sent[0].0, 7.into());
        assert_eq!(receipt.transaction_hash, sent[0].2);
    }
}
