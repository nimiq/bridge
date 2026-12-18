use std::{
    borrow::Cow,
    collections::BTreeSet,
    future::Future,
    net::{IpAddr, SocketAddr},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use anyhow::{Context, Result};
use clap::{crate_authors, crate_description, crate_version, Arg, Command};
use ethers::{
    providers::{Http, Middleware, Provider},
    types::Address as EthAddress,
};
use nimiq_database::{declare_table, mdbx::MdbxDatabase, traits::Database};
use nimiq_database_value::{AsDatabaseBytes, FromDatabaseBytes};
use nimiq_database_value_derive::DbSerializable;
use nimiq_hash::Blake2bHash;
use nimiq_keys::{Address, PrivateKey};
use nimiq_primitives::networks::NetworkId;
use nimiq_serde::{Deserialize, Serialize};
use nimiq_utils::Sensitive;
use serde::{Deserialize as SerdeDeserialize, Serialize as SerdeSerialize};
use tokio::{sync::watch, task::JoinHandle, time::Duration};
use tracing::{error, info};
use url::Url;

use crate::halt::{retry_until_halt, Halt};

mod api;
pub mod contracts;
pub mod evm_rpc;
mod evm_to_nimiq;
mod halt;
pub mod nimiq_rpc;
mod nimiq_to_evm;
#[cfg(test)]
mod sim_evm;

pub use api::{
    proof::{
        extract_tx_hash, get_merkle_proof, get_merkle_proof_impl, get_merkle_root,
        get_merkle_root_impl, MerklePathNode, MerkleProofResponse, MerkleRootResponse,
        RecordResponse,
    },
    relay_status::{get_relay_status, get_relay_status_impl},
    ApiState,
};
pub use evm_to_nimiq::{
    attest_oracle_root, create_record_tables, hand_over_oracle, oracle_transaction_wait,
    store_records, sync_record_tree, EvmToNimiqConfig, EvmToNimiqSettings,
    DEFAULT_ORACLE_TRANSACTION_WAIT,
};
pub use nimiq_to_evm::{NimiqToEvmConfig, NimiqToEvmSettings};

#[derive(Debug, Clone, SerdeSerialize, SerdeDeserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct Config {
    /// Shared EVM RPC endpoint used by both relay directions.
    pub evm_rpc_url: Option<String>,
    /// EVM bridge contract address: the wNIM token, which `GET /info` serves and the verifier
    /// checks.
    pub evm_bridge_address: Option<String>,
    /// Shared Nimiq RPC endpoint used by both relay directions.
    pub nimiq_rpc_url: Option<String>,
    /// Nimiq oracle contract address (user-friendly address format).
    #[serde(deserialize_with = "deserialize_nimiq_address_optional", default)]
    pub nimiq_oracle_address: Option<Address>,
    /// Private key for signing Nimiq oracle update transactions.
    #[serde(deserialize_with = "deserialize_sensitive_string", default)]
    pub nimiq_oracle_private_key: Option<Sensitive<String>>,
    /// Network ID for Nimiq (e.g., "main-albatross", "test-albatross", "unit-albatross")
    pub network: Option<NetworkId>,
    /// Starting block number to monitor from (optional, defaults to latest)
    pub start_block: Option<u64>,
    /// Polling interval in seconds (default: 12)
    pub polling_interval: Option<u64>,
    /// Database path for storing forwarded records
    pub database_path: Option<String>,
    /// API server port (default: 8080)
    pub api_port: Option<u16>,
    /// API server bind address (default: "0.0.0.0")
    pub api_bind_address: Option<String>,
    /// API username for basic authentication (optional)
    pub api_username: Option<String>,
    /// API password for basic authentication (optional, wrapped in Sensitive)
    #[serde(deserialize_with = "deserialize_sensitive_string", default)]
    pub api_password: Option<Sensitive<String>>,
    /// CORS allowed origins (comma-separated, optional, defaults to "*" if not set)
    pub api_cors_origins: Option<String>,
    /// Logging level/filter (e.g., "info", "debug", or full RUST_LOG-style filter). Optional.
    pub log_level: Option<String>,
    /// How many times an oracle update that is not yet included is resubmitted, the same bytes
    /// every 30 seconds (default: 1). The wait for a macro block to finalize it is bounded at
    /// `oracle_transaction_wait_secs` per allowed attempt; past that the cycle fails and the block
    /// range is retried.
    pub oracle_transaction_retry_count: Option<u32>,
    /// Seconds an oracle update is given per allowed attempt to be finalized by a macro block
    /// (default: 600, at least 60, at most 86400).
    pub oracle_transaction_wait_secs: Option<u64>,
    /// EVM->Nimiq monitor controls
    #[serde(default)]
    pub evm_to_nimiq: EvmToNimiqSettings,
    /// Nimiq->EVM monitor controls and endpoints
    #[serde(default)]
    pub nimiq_to_evm: NimiqToEvmSettings,
    /// Independent oracle-root verifier controls
    #[serde(default)]
    pub oracle_verifier: OracleVerifierSettings,
}

impl Config {
    /// The Nimiq bridge: `oracle_verifier.nimiq_bridge_address`, or else
    /// `nimiq_to_evm.nimiq_bridge_address`. Refuses the two set to different addresses.
    pub fn nimiq_bridge_address(&self) -> Result<Option<Address>> {
        match (
            &self.oracle_verifier.nimiq_bridge_address,
            &self.nimiq_to_evm.nimiq_bridge_address,
        ) {
            (Some(verifier), Some(relayer)) if verifier != relayer => Err(anyhow::anyhow!(
                "oracle_verifier.nimiq_bridge_address {} and nimiq_to_evm.nimiq_bridge_address {} \
                 name different Nimiq bridges",
                verifier.to_user_friendly_address(),
                relayer.to_user_friendly_address()
            )),
            (verifier, relayer) => Ok(verifier.clone().or_else(|| relayer.clone())),
        }
    }
}

/// Helper function to deserialize Option<Sensitive<String>> from TOML
pub(crate) fn deserialize_sensitive_string<'de, D>(
    deserializer: D,
) -> Result<Option<Sensitive<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let s: Option<String> = <Option<String> as SerdeDeserialize>::deserialize(deserializer)?;
    Ok(s.map(Sensitive))
}

/// Helper function to deserialize Option<Address> from user-friendly string format
pub(crate) fn deserialize_nimiq_address_optional<'de, D>(
    deserializer: D,
) -> Result<Option<Address>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    use serde::de::Error;
    let s: Option<String> = <Option<String> as SerdeDeserialize>::deserialize(deserializer)?;
    match s {
        Some(value) => Address::from_user_friendly_address(&value)
            .map(Some)
            .map_err(|e| D::Error::custom(format!("Invalid Nimiq address: {}", e))),
        None => Ok(None),
    }
}
/// Controls for the read-only `oracle-verifier` binary. Everything else it needs — endpoints,
/// oracle and bridge addresses — is shared with the relay workers above.
#[derive(Debug, Clone, SerdeSerialize, SerdeDeserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct OracleVerifierSettings {
    /// Nimiq bridge contract address whose balance backs the wrapped supply, which `GET /info`
    /// also serves. Falls back to `nimiq_to_evm.nimiq_bridge_address`.
    #[serde(deserialize_with = "deserialize_nimiq_address_optional", default)]
    pub nimiq_bridge_address: Option<Address>,
    /// EVM oracle contract address. Falls back to `nimiq_to_evm.evm_oracle_address`, then
    /// `evm_to_nimiq.evm_oracle_address`.
    pub evm_oracle_address: Option<String>,
    /// EVM block to start scanning the oracle's `DataForwarded` and `Submitted` logs, the bridge's
    /// `Minted` logs and both contracts' configuration changes from — the earlier of the oracle's
    /// and the bridge's deployment blocks, so that every record an attested root could commit to,
    /// every stored header, every mint, also against an oracle the bridge used before, and every
    /// configuration change is observed. Falls back to `start_block` /
    /// `evm_to_nimiq.start_block`.
    pub burns_from_block: Option<u64>,
    /// Re-run every N seconds instead of exiting after a single round (optional).
    pub watch_interval: Option<u64>,
    /// Port to serve the metrics of the rounds on, at `GET /metrics` (optional, served only if
    /// set). Needs `watch_interval`.
    pub metrics_port: Option<u16>,
    /// IP address to serve the metrics on (default: "127.0.0.1").
    pub metrics_bind_address: Option<String>,
    /// Nimiq oracle indices whose finding someone has reviewed. They are reported but no longer
    /// alarm, so a new finding does not hide behind an old one.
    #[serde(default)]
    pub reviewed_nimiq_oracle_indices: Vec<u64>,
    /// The EVM block up to which someone has reviewed every change to the bridge's or the EVM
    /// oracle's configuration, the deployment's own included. Those changes no longer alarm;
    /// every later one does, and so does a block past the one the verifier reads at.
    pub reviewed_evm_configuration_block: Option<u64>,
    /// The Nimiq block up to which someone has reviewed every change of the Nimiq oracle's owner.
    /// One past the node's last macro block alarms.
    pub reviewed_nimiq_configuration_block: Option<u32>,
}

// Database table declarations
pub mod tables {
    use super::*;
    declare_table!(ForwardedRecordTable, "ForwardedRecords", RecordPosition => ForwardedRecord);
    declare_table!(RecordLeafTable, "RecordLeaves", u64 => RecordLeaf);
    declare_table!(TransactionRecordTable, "TransactionRecords", TransactionRecord => ());
    declare_table!(MerkleRootTable, "MerkleRoot", u64 => PublishedRoot);
    declare_table!(EvmBlockCursorTable, "EvmBlockCursor", () => u64);
    declare_table!(EvmFinalityAnchorTable, "EvmFinalityAnchor", () => FinalityAnchor);
    declare_table!(NimiqRelayProgressTable, "NimiqHeaderRelayProgress", () => NimiqRelayProgress);
    declare_table!(NimiqHeaderSubmissionTable, "NimiqHeaderSubmissions", () => PendingSubmissions);
    declare_table!(BurnRelayTargetTable, "BurnRelayTarget", () => BurnRelayTarget);
    declare_table!(DeepReorgAlarmTable, "DeepReorgAlarms", u64 => DeepReorgAlarm);
    declare_table!(EvmFinalityProgressTable, "EvmFinalityProgress", () => EvmFinalityProgress);
}

pub use tables::{
    BurnRelayTargetTable, DeepReorgAlarmTable, EvmBlockCursorTable, EvmFinalityAnchorTable,
    EvmFinalityProgressTable, ForwardedRecordTable, MerkleRootTable, NimiqHeaderSubmissionTable,
    NimiqRelayProgressTable, RecordLeafTable, TransactionRecordTable,
};

pub mod verifier;

/// The last EVM block the monitor finished processing, together with the hash it had at the time.
///
/// Re-reading this block's hash on a later cycle is how a reorg of a block the EVM node had tagged
/// finalized is detected. Such a reorg is outside the bridge's security model — it can rewrite a
/// burn whose Merkle root was already published to the Nimiq oracle, and funds may already have
/// been released against it — so it must be surfaced loudly rather than silently absorbed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, DbSerializable)]
pub struct FinalityAnchor {
    /// The block number that was last processed.
    pub block_number: u64,
    /// That block's hash when it was processed.
    pub block_hash: [u8; 32],
}

/// A reorg of a finalized block, found at a block the EVM->Nimiq worker had already
/// processed: burns relayed from it may no longer exist. Keyed by the block's number, it
/// stays raised, on `/relay-status`, until `evm_to_nimiq.reconciled_deep_reorgs` lists its
/// current hash.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, DbSerializable)]
pub struct DeepReorgAlarm {
    /// The block's hash when the worker processed it.
    pub processed_hash: [u8; 32],
    /// The hash the EVM node reported for it instead.
    pub current_hash: [u8; 32],
}

/// How far the EVM chain was final at the last cycle of the EVM->Nimiq worker that read it.
/// Nothing past the final block is relayed, so a stalled finality stalls the worker too, while it
/// looks idle.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, DbSerializable)]
pub struct EvmFinalityProgress {
    /// When the cycle read it, in seconds since the Unix epoch: a cycle that cannot read it
    /// leaves the row as it was, so its age shows how long ago the worker last could.
    pub read_at: u64,
    /// The EVM tip the cycle read.
    pub latest_block: u64,
    /// The block the node tagged finalized then.
    pub final_block: u64,
    /// Whether the final block trailed the tip by more than the chain's finality does when it
    /// works.
    pub stalled: bool,
}

impl EvmFinalityProgress {
    /// Blocks between the final block and the tip.
    pub fn lag(&self) -> u64 {
        self.latest_block.saturating_sub(self.final_block)
    }
}

/// What the EVM->Nimiq worker's records and roots belong to: the EVM oracle whose
/// `DataForwarded` logs it commits, on its chain, and the Nimiq oracle it writes the roots to, on
/// its network. A database records the first it is written for.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, DbSerializable)]
pub struct BurnRelayTarget {
    /// The EVM chain's ID.
    pub evm_chain_id: u64,
    /// The EVM oracle.
    pub evm_oracle: [u8; 20],
    /// The Nimiq network.
    pub nimiq_network_id: NetworkId,
    /// The Nimiq oracle.
    pub nimiq_oracle: Address,
}

impl std::fmt::Display for BurnRelayTarget {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "EVM oracle {:?} on chain {} and Nimiq oracle {} on {}",
            EthAddress::from(self.evm_oracle),
            self.evm_chain_id,
            self.nimiq_oracle,
            self.nimiq_network_id
        )
    }
}

/// Where a `DataForwarded` log was emitted. Keys are big-endian, so the records table iterates
/// in block-then-log order, the order the record tree commits to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct RecordPosition {
    pub block_number: u64,
    pub log_index: u64,
}

impl AsDatabaseBytes for RecordPosition {
    fn as_key_bytes(&self) -> Cow<'_, [u8]> {
        let mut bytes = self.block_number.to_be_bytes().to_vec();
        bytes.extend_from_slice(&self.log_index.to_be_bytes());
        Cow::Owned(bytes)
    }

    const FIXED_SIZE: Option<usize> = Some(16);
}

impl FromDatabaseBytes for RecordPosition {
    fn from_key_bytes(bytes: &[u8]) -> Self {
        let (block_number, log_index) = bytes.split_at(8);
        Self {
            block_number: u64::from_be_bytes(block_number.try_into().expect("16-byte key")),
            log_index: u64::from_be_bytes(log_index.try_into().expect("16-byte key")),
        }
    }
}

/// A record's leaf, keyed by its index in the record tree.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, DbSerializable)]
pub struct RecordLeaf {
    pub block_number: u64,
    pub log_index: u64,
    pub leaf: Blake2bHash,
}

impl RecordLeaf {
    pub fn position(&self) -> RecordPosition {
        RecordPosition {
            block_number: self.block_number,
            log_index: self.log_index,
        }
    }
}

/// A record by the EVM transaction that forwarded it: the transaction hash, then the record's
/// index in the tree, big-endian, so one transaction's records are adjacent and in log order.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct TransactionRecord {
    pub tx_hash: [u8; 32],
    pub index: u64,
}

impl AsDatabaseBytes for TransactionRecord {
    fn as_key_bytes(&self) -> Cow<'_, [u8]> {
        Cow::Owned([&self.tx_hash[..], &self.index.to_be_bytes()].concat())
    }

    const FIXED_SIZE: Option<usize> = Some(40);
}

impl FromDatabaseBytes for TransactionRecord {
    fn from_key_bytes(bytes: &[u8]) -> Self {
        let (tx_hash, index) = bytes.split_at(32);
        Self {
            tx_hash: tx_hash.try_into().expect("40-byte key"),
            index: u64::from_be_bytes(index.try_into().expect("40-byte key")),
        }
    }
}

/// A root whose oracle update a macro block finalized, keyed by the oracle index it was written at.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, DbSerializable)]
pub struct PublishedRoot {
    /// The record-tree root.
    pub root: Blake2bHash,
    /// How many records, in block-then-log order, the root commits to.
    pub record_count: u64,
    /// The slot's value before the write, zero on its first use: a proof's first buffer level.
    pub overwritten: Blake2bHash,
}

/// A record forwarded through the EVM oracle, as committed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, DbSerializable)]
pub struct ForwardedRecord {
    /// The EVM transaction that emitted the log.
    pub tx_hash: [u8; 32],
    /// `source ++ data`.
    pub record: Vec<u8>,
}

/// Where the Nimiq->EVM worker stands, as of its last check, and the oracle and chain it checked.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, DbSerializable)]
pub struct NimiqRelayProgress {
    /// The EVM oracle the worker submits to.
    pub oracle: [u8; 20],
    /// The Nimiq network of the oracle and the node.
    pub network_id: u8,
    /// Blocks from one header the EVM oracle stores to the next: a whole number of batches that
    /// divides the epoch, one batch to store every macro block and one epoch for election blocks.
    pub header_interval: u32,
    /// Height of the last macro header the EVM oracle holds.
    pub submitted_height: u32,
    /// Height of the newest Nimiq macro block the EVM oracle stores, of those the chain has: the
    /// newest election block where the oracle stores only those.
    pub nimiq_macro_height: u32,
}

impl NimiqRelayProgress {
    /// Headers between the two, which the worker has not submitted yet.
    pub fn backlog(&self) -> u32 {
        self.nimiq_macro_height
            .saturating_sub(self.submitted_height)
            .checked_div(self.header_interval)
            .unwrap_or_default()
    }
}

/// The Nimiq->EVM worker's submissions that it has not seen mined, and whose they are: what a
/// restarted worker needs to recognize its own pending transactions instead of queueing a duplicate
/// behind them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, DbSerializable)]
pub struct PendingSubmissions {
    /// The oracle owner that signed them.
    pub sender: [u8; 20],
    /// The EVM chain they were sent on.
    pub chain_id: u64,
    /// The oracle they call.
    pub oracle: [u8; 20],
    /// One per nonce, lowest first.
    pub submissions: Vec<PendingSubmission>,
}

/// One of the worker's submissions not seen mined.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingSubmission {
    /// The oracle owner's nonce it was sent at.
    pub nonce: u64,
    /// The last bid, big-endian: the most paid per gas, base fee included.
    pub max_fee: [u8; 32],
    /// The last bid, big-endian: the most paid per gas above the base fee.
    pub max_priority_fee: [u8; 32],
    /// Every transaction hash signed at that nonce, any of which may be the one mined.
    pub hashes: Vec<[u8; 32]>,
}

/// Application state shared between monitoring and API
pub struct AppState {
    /// Database for storing forwarded records and Merkle roots
    pub db: MdbxDatabase,
    /// Shared EVM RPC endpoint
    pub evm_rpc_url: String,
    /// Nimiq RPC endpoint for submitting transactions
    pub nimiq_rpc_url: Url,
    /// Private key for signing Nimiq oracle update transactions
    pub nimiq_oracle_private_key: Sensitive<PrivateKey>,
    /// Oracle contract address on Nimiq
    pub nimiq_oracle_address: Address,
    /// The Nimiq network ID (e.g., mainnet, testnet)
    pub network_id: NetworkId,
    /// Number of macro blocks to wait before retrying Oracle transaction submission
    pub oracle_transaction_retry_count: u32,
    /// How long an oracle update is given per allowed attempt to be finalized
    pub oracle_transaction_wait: Duration,
    /// The stored records' tree, kept between cycles.
    pub records: Mutex<contracts::RecordTree>,
    /// The current hashes of the deep-reorg alarms an operator has reconciled, which are not raised
    /// again
    pub reconciled_deep_reorgs: BTreeSet<[u8; 32]>,
}
/// Parsed and validated configuration for monitoring
#[derive(Debug)]
pub struct MonitorConfig {
    database_path: PathBuf,
    api_port: u16,
    api_bind_address: String,
    api_config: api::ApiConfig,
    reconciled_deep_reorgs: BTreeSet<[u8; 32]>,
    evm_to_nimiq: Option<EvmToNimiqConfig>,
    nimiq_to_evm: Option<NimiqToEvmConfig>,
    info: api::info::InfoConfig,
}
/// Parsed and validated configuration for the independent `oracle-verifier` binary.
///
/// Every endpoint and address here is also used by the relay workers, so the verifier reads the
/// same config file rather than taking its own set of arguments. It deliberately holds no keys:
/// verification is read-only.
#[derive(Debug, Clone)]
pub struct OracleVerifierConfig {
    /// The Nimiq node it checks both oracles against: a history node with the history index, for
    /// the Nimiq oracle's whole history and the lock proofs.
    pub nimiq_rpc_url: Url,
    /// The EVM node it reads the contracts and their logs from.
    pub evm_rpc_url: String,
    /// The Nimiq oracle, whose roots it re-derives from the forwarded records.
    pub nimiq_oracle_address: Address,
    /// The Nimiq bridge, whose balance backs the wrapped supply and whose locks it follows.
    pub nimiq_bridge_address: Address,
    /// The EVM oracle, whose stored headers it compares with the Nimiq chain.
    pub evm_oracle_address: EthAddress,
    /// The EVM bridge, which must mint against `evm_oracle_address`.
    pub evm_bridge_address: EthAddress,
    /// The EVM block every log scan starts at (`oracle_verifier.burns_from_block`).
    pub burns_from_block: u64,
    /// The pause between rounds, or `None` to run one round and exit.
    pub watch_interval: Option<Duration>,
    /// Where the metrics are served while it watches, if anywhere
    /// (`oracle_verifier.metrics_port` and `metrics_bind_address`).
    pub metrics_address: Option<SocketAddr>,
    /// Nimiq oracle indices whose finding someone has reviewed: reported, but not an alarm
    /// (`oracle_verifier.reviewed_nimiq_oracle_indices`).
    pub reviewed_nimiq_oracle_indices: BTreeSet<u64>,
    /// The EVM block up to which every configuration change of the bridge and the EVM oracle has
    /// been reviewed, or `None` if none has (`oracle_verifier.reviewed_evm_configuration_block`).
    pub reviewed_evm_configuration_block: Option<u64>,
    /// The Nimiq block up to which every owner change of the Nimiq oracle has been reviewed, or
    /// `None` if none has (`oracle_verifier.reviewed_nimiq_configuration_block`).
    pub reviewed_nimiq_configuration_block: Option<u32>,
}
pub async fn run_app() -> Result<()> {
    let matches = Command::new("EVM Relayer")
        .version(crate_version!())
        .author(crate_authors!())
        .about(crate_description!())
        .arg(
            Arg::new("config")
                .short('c')
                .long("config")
                .value_name("CONFIG_FILE")
                .help("Path to configuration file (TOML format)")
                .required(true),
        )
        .get_matches();

    let config_path = matches
        .get_one::<String>("config")
        .expect("config is required");
    let config = load_config(&PathBuf::from(config_path))?;

    // Parse, validate, and prepare configuration
    let monitor_config = parse_and_validate_config(config)?;

    info!(version = env!("CARGO_PKG_VERSION"), "Starting EVM Relayer");
    info!(
        evm_to_nimiq_enabled = monitor_config.evm_to_nimiq.is_some(),
        nimiq_to_evm_enabled = monitor_config.nimiq_to_evm.is_some(),
        "Relay workers configured"
    );

    // Run the monitor
    monitor_bridge_events(monitor_config).await
}

/// Read and deserialize a TOML configuration file.
///
/// Every binary in this crate is driven by the same file, so they all load it the same way.
pub fn load_config(config_path: &Path) -> Result<Config> {
    let config_content = std::fs::read_to_string(config_path)
        .with_context(|| format!("Failed to read config file: {:?}", config_path))?;
    toml::from_str(&config_content).map_err(|e| {
        error!(
            error = %e,
            config_path = ?config_path,
            "Failed to parse config file as TOML"
        );
        anyhow::anyhow!(
            "Failed to parse config file as TOML: {}\nConfig file: {:?}",
            e,
            config_path
        )
    })
}

/// Parse and validate the subset of the configuration the `oracle-verifier` binary needs.
///
/// The verifier watches the same deployment the relay workers serve, so it reuses their endpoints
/// and addresses; only `burns_from_block`, `watch_interval` and what has been reviewed are its
/// own, and `burns_from_block` falls back to values that are already in the file.
pub fn parse_oracle_verifier_config(config: Config) -> Result<OracleVerifierConfig> {
    let verifier = &config.oracle_verifier;
    config.evm_to_nimiq.refuse_removed_keys()?;

    let nimiq_rpc_url = config
        .nimiq_rpc_url
        .clone()
        .ok_or_else(|| anyhow::anyhow!("nimiq_rpc_url is required by the oracle verifier"))?
        .parse::<Url>()
        .context("Invalid nimiq_rpc_url format")?;
    let evm_rpc_url = config
        .evm_rpc_url
        .clone()
        .ok_or_else(|| anyhow::anyhow!("evm_rpc_url is required by the oracle verifier"))?;

    let nimiq_oracle_address = config.nimiq_oracle_address.clone().ok_or_else(|| {
        anyhow::anyhow!("nimiq_oracle_address is required by the oracle verifier")
    })?;
    let nimiq_bridge_address = config.nimiq_bridge_address()?.ok_or_else(|| {
        anyhow::anyhow!(
            "oracle_verifier.nimiq_bridge_address (or nimiq_to_evm.nimiq_bridge_address) is \
             required by the oracle verifier"
        )
    })?;

    let evm_oracle_address = verifier
        .evm_oracle_address
        .clone()
        .or_else(|| config.nimiq_to_evm.evm_oracle_address.clone())
        .or_else(|| config.evm_to_nimiq.evm_oracle_address.clone())
        .ok_or_else(|| {
            anyhow::anyhow!(
                "oracle_verifier.evm_oracle_address (or nimiq_to_evm.evm_oracle_address) is \
                 required by the oracle verifier"
            )
        })?
        .parse::<EthAddress>()
        .context("Invalid evm_oracle_address")?;
    let evm_bridge_address = config
        .evm_bridge_address
        .clone()
        .ok_or_else(|| anyhow::anyhow!("evm_bridge_address is required by the oracle verifier"))?
        .parse::<EthAddress>()
        .context("Invalid evm_bridge_address")?;

    // Without a start block the verifier would miss the records an early attested root commits to,
    // and the logs of early stored headers, and report honest entries as unexplained, so it refuses
    // to guess.
    let burns_from_block = verifier
        .burns_from_block
        .or(config.start_block)
        .or(config.evm_to_nimiq.start_block)
        .ok_or_else(|| {
            anyhow::anyhow!(
                "oracle_verifier.burns_from_block (or start_block) is required by the oracle \
                 verifier: scanning must start at the earlier of the oracle's and the bridge's \
                 deployment blocks so that every record an attested root can commit to, every \
                 stored header and every mint is observed"
            )
        })?;

    let metrics_address = match verifier.metrics_port {
        Some(_) if verifier.watch_interval.is_none() => {
            return Err(anyhow::anyhow!(
                "oracle_verifier.metrics_port requires oracle_verifier.watch_interval: a single \
                 run exits before anything could read its metrics"
            ));
        }
        Some(port) => {
            let bind_address = verifier
                .metrics_bind_address
                .as_deref()
                .unwrap_or("127.0.0.1")
                .parse::<IpAddr>()
                .context("oracle_verifier.metrics_bind_address must be an IP address")?;
            Some(SocketAddr::new(bind_address, port))
        }
        None => None,
    };

    Ok(OracleVerifierConfig {
        nimiq_rpc_url,
        evm_rpc_url,
        nimiq_oracle_address,
        nimiq_bridge_address,
        evm_oracle_address,
        evm_bridge_address,
        burns_from_block,
        watch_interval: verifier.watch_interval.map(Duration::from_secs),
        metrics_address,
        reviewed_nimiq_oracle_indices: verifier
            .reviewed_nimiq_oracle_indices
            .iter()
            .copied()
            .collect(),
        reviewed_evm_configuration_block: verifier.reviewed_evm_configuration_block,
        reviewed_nimiq_configuration_block: verifier.reviewed_nimiq_configuration_block,
    })
}

/// Parse, validate, and prepare configuration
/// Returns a MonitorConfig with all parsed and validated data
pub fn parse_and_validate_config(config: Config) -> Result<MonitorConfig> {
    let evm_to_nimiq_enabled = config.evm_to_nimiq.enabled.unwrap_or(true);
    let nimiq_to_evm_enabled = config.nimiq_to_evm.enabled.unwrap_or(false);
    // The verifier reads the same file whichever worker runs.
    config.evm_to_nimiq.refuse_removed_keys()?;

    // Prepare database path
    let database_path = PathBuf::from(
        config
            .database_path
            .as_deref()
            .unwrap_or("./bridge-monitor-db"),
    );

    // Prepare API configuration
    let api_port = config.api_port.unwrap_or(8080);
    let api_bind_address = config
        .api_bind_address
        .clone()
        .unwrap_or_else(|| "0.0.0.0".to_string());
    // The API enforces basic auth only with both, so either alone would leave it open.
    if config.api_username.is_some() != config.api_password.is_some() {
        return Err(anyhow::anyhow!(
            "api_username and api_password must be set together, or neither"
        ));
    }
    let api_config = api::ApiConfig {
        username: config.api_username.clone(),
        password: config.api_password.clone(),
        cors_origins: config.api_cors_origins.clone(),
    };

    let reconciled_deep_reorgs = config
        .evm_to_nimiq
        .reconciled_deep_reorgs
        .iter()
        .map(|hash| {
            hex::decode(hash.trim_start_matches("0x"))
                .ok()
                .and_then(|bytes| <[u8; 32]>::try_from(bytes).ok())
                .ok_or_else(|| {
                    anyhow::anyhow!(
                        "evm_to_nimiq.reconciled_deep_reorgs takes 32-byte hex hashes, not {hash}"
                    )
                })
        })
        .collect::<Result<_>>()?;

    let evm_to_nimiq = if evm_to_nimiq_enabled {
        Some(EvmToNimiqConfig::from_config(&config)?)
    } else {
        None
    };

    let nimiq_to_evm = if nimiq_to_evm_enabled {
        Some(NimiqToEvmConfig::from_config(&config)?)
    } else {
        None
    };
    // Refuses a configuration that enables neither worker.
    let info = api::info::InfoConfig::new(&config, evm_to_nimiq.as_ref(), nimiq_to_evm.as_ref())?;

    // Build and return MonitorConfig
    Ok(MonitorConfig {
        database_path,
        api_port,
        api_bind_address,
        api_config,
        reconciled_deep_reorgs,
        evm_to_nimiq,
        nimiq_to_evm,
        info,
    })
}

/// Wait for SIGINT (Ctrl-C) or SIGTERM before returning.
#[cfg(unix)]
async fn wait_for_shutdown_signal() {
    use tokio::signal::unix::{signal, SignalKind};
    let mut sigterm = signal(SignalKind::terminate()).expect("Failed to install SIGTERM handler");
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {
            info!("Received SIGINT, shutting down gracefully...");
        }
        _ = sigterm.recv() => {
            info!("Received SIGTERM, shutting down gracefully...");
        }
    }
}

#[cfg(not(unix))]
async fn wait_for_shutdown_signal() {
    tokio::signal::ctrl_c().await.ok();
    info!("Received Ctrl-C, shutting down gracefully...");
}

pub async fn monitor_bridge_events(config: MonitorConfig) -> Result<()> {
    // Ensure database directory exists (create_dir_all is idempotent - won't error if it already exists)
    std::fs::create_dir_all(&config.database_path)
        .context("Failed to create database directory")?;
    // Open database (MdbxDatabase::new will open existing database or create new one)
    let db_config = nimiq_database::mdbx::DatabaseConfig::default();
    let db = MdbxDatabase::new(&config.database_path, db_config)?;
    // Create tables if they don't exist (create_regular_table is idempotent)
    create_record_tables(&db);
    db.create_regular_table(&MerkleRootTable);
    db.create_regular_table(&EvmBlockCursorTable);
    db.create_regular_table(&EvmFinalityAnchorTable);
    db.create_regular_table(&NimiqRelayProgressTable);
    db.create_regular_table(&NimiqHeaderSubmissionTable);
    db.create_regular_table(&BurnRelayTargetTable);
    db.create_regular_table(&DeepReorgAlarmTable);
    db.create_regular_table(&EvmFinalityProgressTable);
    evm_to_nimiq::clear_reconciled_alarms(&db, &config.reconciled_deep_reorgs);
    let indexed = evm_to_nimiq::index_stored_records(&db);
    if indexed > 0 {
        info!(
            indexed,
            "Indexed records stored before the leaf and transaction tables"
        );
    }

    // Both workers' EVM node.
    let evm = Arc::new(evm_rpc::provider(&config.info.evm_rpc_url)?);
    let info = {
        let (config, evm) = (&config, &evm);
        retry_until_halt(
            "Failed to read the configured EVM contracts",
            config.info.interval,
            || async move {
                validate_startup_contracts(config, evm).await?;
                api::info::BridgeInfo::read(&config.info, Arc::clone(evm)).await
            },
        )
        .await?
    };
    info!(info = %info.to_json(), "GET /info serves this bridge");
    let (served, serving) = watch::channel(Ok(info.clone()));
    let wiring_watch = tokio::spawn(api::info::watch_wiring(
        config.info.clone(),
        evm,
        info,
        served,
    ));

    // The API reads only the database and the bridge's contracts, so it serves whichever workers
    // run.
    info!(
        port = config.api_port,
        bind_address = %config.api_bind_address,
        "API server listening"
    );
    let api_server_handle = api::start_api_server(
        &config.api_bind_address,
        config.api_port,
        Arc::new(ApiState::new(db.clone())),
        serving,
        Arc::new(config.api_config.clone()),
    )
    .await?;

    let mut worker_handles = Vec::new();

    if let Some(e2n_cfg) = config.evm_to_nimiq.clone() {
        let app_state = Arc::new(AppState {
            db: db.clone(),
            evm_rpc_url: e2n_cfg.evm_rpc_url.clone(),
            nimiq_rpc_url: e2n_cfg.nimiq_rpc_url.clone(),
            nimiq_oracle_private_key: e2n_cfg.nimiq_oracle_private_key.clone(),
            nimiq_oracle_address: e2n_cfg.nimiq_oracle_address.clone(),
            network_id: e2n_cfg.network_id,
            oracle_transaction_retry_count: e2n_cfg.oracle_transaction_retry_count,
            oracle_transaction_wait: e2n_cfg.oracle_transaction_wait,
            records: Default::default(),
            reconciled_deep_reorgs: config.reconciled_deep_reorgs.clone(),
        });
        worker_handles.push(tokio::task::spawn(async move {
            evm_to_nimiq::run_evm_to_nimiq_worker(app_state, e2n_cfg)
                .await
                .context("The EVM->Nimiq worker stopped")
        }));
    }

    if let Some(n2e_cfg) = config.nimiq_to_evm.clone() {
        let db_for_n2e = db.clone();
        worker_handles.push(tokio::task::spawn(async move {
            nimiq_to_evm::run_nimiq_to_evm_worker(db_for_n2e, n2e_cfg)
                .await
                .context("The Nimiq->EVM worker stopped")
        }));
    }

    let outcome = supervise(&mut worker_handles, wait_for_shutdown_signal()).await;

    // Stop the API server gracefully before aborting workers.
    api_server_handle.stop(true).await;
    wiring_watch.abort();

    // Abort workers so the process exits promptly even if they are in a long retry or RPC wait.
    for handle in worker_handles {
        handle.abort();
    }

    // The caller logs the error the process exits with.
    if outcome.is_ok() {
        info!("Shutdown requested. Exiting.");
    }
    outcome
}

/// Runs until `shutdown` completes or a worker stops. Workers retry whatever retrying can fix, so
/// one that stops has met something that needs a human: the process exits with it, its error the
/// outcome. The workers still running are left for the caller to abort.
async fn supervise(
    workers: &mut [JoinHandle<Result<()>>],
    shutdown: impl Future<Output = ()>,
) -> Result<()> {
    if workers.is_empty() {
        shutdown.await;
        return Ok(());
    }
    tokio::select! {
        _ = shutdown => Ok(()),
        (stopped, _, _) = futures::future::select_all(workers.iter_mut()) => match stopped {
            Ok(Ok(())) => Err(anyhow::anyhow!("A relay worker returned")),
            Ok(Err(error)) => Err(error),
            Err(error) => Err(anyhow::Error::new(error).context("A relay worker panicked")),
        },
    }
}

/// Halts on a configured EVM address that holds no contract.
async fn validate_startup_contracts(config: &MonitorConfig, evm: &Provider<Http>) -> Result<()> {
    let bridge = config
        .info
        .evm_bridge
        .map(|bridge| ("evm_bridge_address", bridge));
    for (label, address) in config.info.worker_oracles.iter().copied().chain(bridge) {
        ensure_evm_contract_exists(evm, &config.info.evm_rpc_url, address, label).await?;
    }
    Ok(())
}

async fn ensure_evm_contract_exists(
    provider: &Provider<Http>,
    evm_rpc_url: &str,
    address: EthAddress,
    label: &str,
) -> Result<()> {
    let code = provider
        .get_code(address, None)
        .await
        .with_context(|| format!("Failed to fetch contract code for {}", label))?;

    if code.as_ref().is_empty() {
        return Err(
            Halt::NoContract(format!("{label}={address:?}, evm_rpc_url={evm_rpc_url}")).into(),
        );
    }

    info!(label, address = %address, "Validated EVM contract code exists");
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::future::pending;

    use super::*;

    /// A worker that runs until it is aborted.
    fn running() -> JoinHandle<Result<()>> {
        tokio::spawn(pending())
    }

    fn a_bug() -> Result<()> {
        panic!("a bug")
    }

    #[tokio::test]
    async fn a_halted_worker_stops_the_process_while_the_other_runs() {
        let mut workers = vec![
            running(),
            tokio::spawn(async { Err(Halt::Pruned(64).into()) }),
        ];

        let outcome = supervise(&mut workers, pending()).await;
        assert!(Halt::caused(&outcome.unwrap_err()));
        assert!(!workers[0].is_finished());
    }

    #[tokio::test]
    async fn a_worker_that_returns_or_panics_stops_the_process_too() {
        let mut workers = vec![running(), tokio::spawn(async { Ok(()) })];
        let outcome = supervise(&mut workers, pending()).await;
        assert!(format!("{:#}", outcome.unwrap_err()).contains("returned"));

        let mut workers = vec![running(), tokio::spawn(async { a_bug() })];
        let outcome = supervise(&mut workers, pending()).await;
        assert!(format!("{:#}", outcome.unwrap_err()).contains("panicked"));
    }

    #[tokio::test]
    async fn a_shutdown_signal_stops_the_process_cleanly() {
        let mut workers = vec![running(), running()];
        assert!(supervise(&mut workers, async {}).await.is_ok());
        assert!(supervise(&mut [], async {}).await.is_ok());
    }
}
