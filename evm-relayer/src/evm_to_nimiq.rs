use std::{
    collections::BTreeSet,
    sync::{Arc, PoisonError},
};

use anyhow::{bail, Context, Result};
use ethers::{abi::RawLog, contract::LogMeta, prelude::*, types::Address as EthAddress};
use nimiq_database::{
    mdbx::MdbxDatabase,
    traits::{Database, ReadCursor, ReadTransaction, WriteTransaction},
};
use nimiq_hash::Blake2bHash;
use nimiq_keys::{Address, KeyPair, PrivateKey};
use nimiq_primitives::{coin::Coin, networks::NetworkId, policy::upgrades};
use nimiq_rpc_client::{BlockchainInterface, Client, ConsensusInterface};
use nimiq_serde::Serialize;
use nimiq_transaction::{
    account::{
        htlc_contract::AnyHash,
        oracle_contract::{IncomingOracleTransactionData, OracleContractVerifier},
        AccountTransactionVerification,
    },
    SignatureProof, Transaction,
};
use nimiq_utils::Sensitive;
use serde::{de::IgnoredAny, Deserialize as SerdeDeserialize, Serialize as SerdeSerialize};
use tokio::time::{sleep, timeout, Duration, Instant};
use tracing::{debug, error, info, warn};
use url::Url;

use crate::{
    contracts::{
        encode_record, forwarded_filter, record_leaf, ring_write, DataForwardedFilter, RecordTree,
        MAX_BLOCK_RANGE,
    },
    deserialize_sensitive_string,
    evm_rpc::{self, EvmChain},
    halt::{retry_until_halt, Halt},
    nimiq_rpc::{self, within_rpc_timeout, ChainGeometry, NodeError},
    AppState, BurnRelayTarget, BurnRelayTargetTable, Config, DeepReorgAlarm, DeepReorgAlarmTable,
    EvmBlockCursorTable, EvmFinalityAnchorTable, EvmFinalityProgress, EvmFinalityProgressTable,
    FinalityAnchor, ForwardedRecord, ForwardedRecordTable, MerkleRootTable, PublishedRoot,
    RecordLeaf, RecordLeafTable, RecordPosition, TransactionRecord, TransactionRecordTable,
};

#[derive(Debug, Clone, SerdeSerialize, SerdeDeserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct EvmToNimiqSettings {
    /// Enable EVM->Nimiq relay worker (default: true)
    pub enabled: Option<bool>,
    /// Private key for Nimiq oracle updates.
    #[serde(deserialize_with = "deserialize_sensitive_string", default)]
    pub nimiq_oracle_private_key: Option<Sensitive<String>>,
    /// EVM oracle whose `DataForwarded` logs are committed. Falls back to
    /// `nimiq_to_evm.evm_oracle_address`.
    pub evm_oracle_address: Option<String>,
    /// Nimiq network identifier
    pub network: Option<NetworkId>,
    /// Optional start block
    pub start_block: Option<u64>,
    /// Poll interval seconds
    pub polling_interval: Option<u64>,
    /// Resubmissions allowed for an oracle update that is not yet included; see the top-level
    /// `oracle_transaction_retry_count`.
    pub oracle_transaction_retry_count: Option<u32>,
    /// Seconds an oracle update is given per allowed attempt; see the top-level
    /// `oracle_transaction_wait_secs`.
    pub oracle_transaction_wait_secs: Option<u64>,
    /// Refused: a record is final once the EVM node tags its block finalized, on every chain the
    /// relayer runs on, and no depth replaces that.
    #[serde(default, skip_serializing)]
    pub confirmation_blocks: Option<IgnoredAny>,
    /// Refused, as `confirmation_blocks`: the finalized tag is no longer a choice.
    #[serde(default, skip_serializing)]
    pub finality: Option<IgnoredAny>,
    /// The `current_hash` of every deep-reorg alarm, as `/relay-status` lists them, that an
    /// operator has reconciled against the chain with that block: their alarms are cleared at
    /// start and not raised again.
    #[serde(default)]
    pub reconciled_deep_reorgs: Vec<String>,
}

impl EvmToNimiqSettings {
    /// Refuses a setting that is no longer read, rather than let a configuration seem to set what
    /// it no longer does.
    pub(crate) fn refuse_removed_keys(&self) -> Result<()> {
        for (key, set) in [
            ("confirmation_blocks", self.confirmation_blocks.is_some()),
            ("finality", self.finality.is_some()),
        ] {
            if set {
                bail!(
                    "evm_to_nimiq.{key} is no longer read: on every chain the relayer runs \
                     on, a record is committed once the EVM node tags its block finalized. \
                     Remove the key."
                );
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone)]
pub struct EvmToNimiqConfig {
    pub(crate) evm_rpc_url: String,
    pub(crate) evm_oracle_address: EthAddress,
    pub(crate) nimiq_rpc_url: Url,
    pub(crate) nimiq_oracle_address: Address,
    pub(crate) nimiq_oracle_private_key: Sensitive<PrivateKey>,
    pub(crate) network_id: NetworkId,
    pub(crate) oracle_transaction_retry_count: u32,
    pub(crate) oracle_transaction_wait: Duration,
    pub(crate) start_block: Option<u64>,
    pub(crate) polling_interval: Duration,
}

impl EvmToNimiqConfig {
    /// Parse and validate the EVM->Nimiq worker's settings from the shared configuration.
    pub(crate) fn from_config(config: &Config) -> Result<Self> {
        let e2n = &config.evm_to_nimiq;
        let evm_oracle_address = e2n
            .evm_oracle_address
            .clone()
            .or_else(|| config.nimiq_to_evm.evm_oracle_address.clone())
            .ok_or_else(|| {
                anyhow::anyhow!(
                    "evm_to_nimiq.evm_oracle_address (or nimiq_to_evm.evm_oracle_address) is \
                     required when evm_to_nimiq is enabled"
                )
            })?
            .parse::<EthAddress>()
            .context(
                "Invalid EVM oracle address: must be a valid Ethereum address (40 hex characters)",
            )?;

        let network_id = config
            .network
            .or(e2n.network)
            .ok_or_else(|| anyhow::anyhow!("network is required when evm_to_nimiq is enabled"))?;

        let nimiq_rpc_url = config
            .nimiq_rpc_url
            .clone()
            .ok_or_else(|| {
                anyhow::anyhow!("nimiq_rpc_url is required when evm_to_nimiq is enabled")
            })?
            .parse::<Url>()
            .context("Invalid Nimiq RPC URL format")?;

        let nimiq_oracle_private_key = config
            .nimiq_oracle_private_key
            .clone()
            .or_else(|| e2n.nimiq_oracle_private_key.clone())
            .ok_or_else(|| {
                anyhow::anyhow!("nimiq_oracle_private_key is required when evm_to_nimiq is enabled")
            })?;
        let private_key_bytes = hex::decode(nimiq_oracle_private_key.trim_start_matches("0x"))
            .context("Invalid private key format")?;
        let private_key = PrivateKey::from_bytes(&private_key_bytes)
            .context("Failed to deserialize private key")?;

        let nimiq_oracle_address = config.nimiq_oracle_address.clone().ok_or_else(|| {
            anyhow::anyhow!("nimiq_oracle_address is required when evm_to_nimiq is enabled")
        })?;

        Ok(EvmToNimiqConfig {
            evm_rpc_url: config.evm_rpc_url.clone().ok_or_else(|| {
                anyhow::anyhow!("evm_rpc_url is required when evm_to_nimiq is enabled")
            })?,
            evm_oracle_address,
            nimiq_rpc_url,
            nimiq_oracle_address,
            nimiq_oracle_private_key: Sensitive(private_key),
            network_id,
            oracle_transaction_retry_count: config
                .oracle_transaction_retry_count
                .or(e2n.oracle_transaction_retry_count)
                .unwrap_or(1),
            oracle_transaction_wait: oracle_transaction_wait(config)?,
            start_block: config.start_block.or(e2n.start_block),
            polling_interval: Duration::from_secs(
                config
                    .polling_interval
                    .or(e2n.polling_interval)
                    .unwrap_or(12),
            ),
        })
    }
}

/// Where the resume block for EVM monitoring came from, for startup logging.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ResumeSource {
    /// Resumed from the persisted on-disk cursor (survives restarts).
    PersistedCursor,
    /// Seeded from the configured `start_block` (fresh database).
    StartBlock,
    /// Fell back to the current chain tip (no cursor, no start_block).
    ChainTip,
}

/// Decide which EVM block to resume monitoring from.
///
/// A persisted cursor always wins: it records the last block we fully processed,
/// so resuming at `cursor + 1` preserves the "relay exactly once" invariant
/// across restarts and never skips a burn that landed during downtime.
/// `start_block` only seeds a fresh database (no cursor yet). When neither is
/// available the caller must fall back to the chain tip, signalled by `None`.
fn resume_block(
    persisted_cursor: Option<u64>,
    start_block: Option<u64>,
) -> Option<(u64, ResumeSource)> {
    match (persisted_cursor, start_block) {
        (Some(cursor), _) => Some((cursor.saturating_add(1), ResumeSource::PersistedCursor)),
        (None, Some(start)) => Some((start, ResumeSource::StartBlock)),
        (None, None) => None,
    }
}

/// Read the last fully-processed EVM block recorded on disk, if any.
fn read_block_cursor(state: &AppState) -> Option<u64> {
    let txn = state.db.read_transaction();
    txn.get(&EvmBlockCursorTable, &())
}

/// Persist the last fully-processed EVM block so monitoring resumes here after a
/// restart instead of jumping to the chain tip and dropping the downtime gap.
fn persist_block_cursor(state: &AppState, last_processed_block: u64) {
    let mut txn = state.db.write_transaction();
    txn.put(&EvmBlockCursorTable, &(), &last_processed_block);
    txn.commit();
}

/// Runs the EVM->Nimiq worker. It returns only on a `Halt`: it retries everything else.
pub(crate) async fn run_evm_to_nimiq_worker(
    app_state: Arc<AppState>,
    config: EvmToNimiqConfig,
) -> Result<()> {
    let chain = retry_until_halt(
        "The EVM->Nimiq worker could not start",
        config.polling_interval,
        || check_start(&app_state, &config),
    )
    .await?;
    info!(
        evm_chain = chain.name,
        evm_oracle_address = ?config.evm_oracle_address,
        nimiq_oracle_address = %app_state.nimiq_oracle_address,
        "EVM->Nimiq worker started"
    );

    let persisted_cursor = read_block_cursor(&app_state);
    let (mut current_block, resume_source) =
        match resume_block(persisted_cursor, config.start_block) {
            Some(resolved) => resolved,
            None => (
                loop {
                    match get_latest_block_number(&config.evm_rpc_url).await {
                        Ok(tip) => break tip,
                        Err(error) => {
                            warn!(
                                error = format!("{error:#}"),
                                "Failed to read the EVM chain tip to start from; retrying"
                            );
                            sleep(config.polling_interval).await;
                        }
                    }
                },
                ResumeSource::ChainTip,
            ),
        };

    match resume_source {
        ResumeSource::PersistedCursor => {
            // Best-effort gap detection: how far behind the tip are we after a
            // restart? A large gap means records were forwarded during downtime and
            // are about to be backfilled (rather than silently skipped).
            let blocks_behind_tip = get_latest_block_number(&config.evm_rpc_url)
                .await
                .ok()
                .map(|tip| tip.saturating_sub(current_block))
                .unwrap_or(0);
            info!(
                resume_block = current_block,
                blocks_behind_tip = blocks_behind_tip,
                "Resuming EVM->Nimiq monitoring from persisted cursor"
            );
            if blocks_behind_tip > MAX_BLOCK_RANGE {
                warn!(
                    resume_block = current_block,
                    blocks_behind_tip = blocks_behind_tip,
                    "Monitor restarted far behind the chain tip; backfilling records forwarded during downtime"
                );
            }
        }
        ResumeSource::StartBlock => {
            info!(
                resume_block = current_block,
                "Starting EVM->Nimiq monitoring from configured start_block (no persisted cursor yet)"
            );
        }
        ResumeSource::ChainTip => {
            warn!(
                resume_block = current_block,
                "No persisted cursor and no start_block configured; starting from the chain tip. Records before this block will NOT be relayed — set start_block to backfill."
            );
        }
    }
    let nimiq_oracle = NimiqOracle(&app_state);
    loop {
        match process_blocks(
            &app_state,
            &nimiq_oracle,
            config.evm_oracle_address,
            chain,
            &mut current_block,
        )
        .await
        {
            Ok(()) => sleep(config.polling_interval).await,
            Err(e) => {
                // An oracle handed to another owner fails every update the key signs.
                if let Ok(owner) = nimiq_oracle_owner(&app_state).await {
                    if owner != signer_address(&app_state) {
                        error!(error = format!("{e:#}"), "The cycle failed");
                        return Err(Halt::NotNimiqOracleOwner(format!(
                            "ownership moved to {owner} while the worker ran"
                        ))
                        .into());
                    }
                }
                error!(error = format!("{e:#}"), "Error processing EVM blocks");
                sleep(Duration::from_secs(5)).await;
            }
        }
    }
}

/// Checks, before anything is scanned or written, that the configured key owns the Nimiq oracle,
/// that the EVM node is on a chain the bridge runs on and tags a block finalized, and that the
/// database's records and roots belong to this worker's oracles. Returns the EVM chain.
async fn check_start(state: &AppState, config: &EvmToNimiqConfig) -> Result<&'static EvmChain> {
    let owner = nimiq_oracle_owner(state).await?;
    let key = signer_address(state);
    if owner != key {
        return Err(
            Halt::NotNimiqOracleOwner(format!("{owner} owns it, the key is {key}'s")).into(),
        );
    }
    let chain = evm_chain(&evm_rpc::provider(&config.evm_rpc_url)?).await?;
    let target = BurnRelayTarget {
        evm_chain_id: chain.id,
        evm_oracle: config.evm_oracle_address.0,
        nimiq_network_id: state.network_id,
        nimiq_oracle: state.nimiq_oracle_address.clone(),
    };
    claim_database(&state.db, &config.evm_rpc_url, &target).await?;
    Ok(chain)
}

/// The chain the EVM node is on, if the bridge runs on it, once the node tags a block finalized:
/// nothing could be committed before.
async fn evm_chain(provider: &Provider<Http>) -> Result<&'static EvmChain> {
    let id = provider
        .get_chainid()
        .await
        .context("Failed to fetch the EVM chain id")?
        .as_u64();
    let chain = EvmChain::with_id(id).ok_or(Halt::UnknownEvmChain(id))?;
    let tip = provider
        .get_block_number()
        .await
        .context("Failed to get block number")?
        .as_u64();
    evm_rpc::final_block(provider, tip).await?;
    Ok(chain)
}

/// The address the configured key signs for.
fn signer_address(state: &AppState) -> Address {
    let key_pair: KeyPair = state.nimiq_oracle_private_key.0.clone().into();
    Address::from(&key_pair)
}

/// The Nimiq oracle's owner. An address that holds no oracle is a `Halt`. A node without consensus
/// may not have seen the oracle created or handed over yet, so it is not asked.
async fn nimiq_oracle_owner(state: &AppState) -> Result<Address> {
    let mut client = nimiq_rpc::connect(&state.nimiq_rpc_url)
        .await
        .context("Failed to connect to Nimiq RPC to read the oracle's owner")?;
    let owner = async {
        if !nimiq_rpc::consensus_established(&client).await? {
            bail!("The Nimiq node has not established consensus");
        }
        nimiq_rpc::oracle_owner(&client, &state.nimiq_oracle_address).await
    }
    .await;
    client.close().await;
    owner?.ok_or_else(|| {
        Halt::NotANimiqOracle(format!(
            "{} is not an oracle account",
            state.nimiq_oracle_address
        ))
        .into()
    })
}

/// Checks that the database's records and roots were written for `target`, and records `target`
/// in a database that names none yet.
///
/// A database written before the target was recorded is taken over only if its newest record is
/// a `DataForwarded` log of `target`'s EVM oracle on the chain at `evm_rpc_url`, as stored. Its
/// Nimiq side is not checked: the key's ownership of the Nimiq oracle stands for it.
async fn claim_database(
    db: &MdbxDatabase,
    evm_rpc_url: &str,
    target: &BurnRelayTarget,
) -> Result<()> {
    let (written, newest) = {
        let txn = db.read_transaction();
        match txn.get(&BurnRelayTargetTable, &()) {
            Some(recorded) if recorded == *target => return Ok(()),
            Some(recorded) => {
                return Err(Halt::ForeignDatabase(format!(
                    "its burn records are of the {recorded}, this worker's of the {target}"
                ))
                .into())
            }
            None => (
                txn.get(&EvmBlockCursorTable, &()).is_some(),
                txn.cursor(&ForwardedRecordTable).last(),
            ),
        }
    };
    if let Some((position, record)) = newest {
        let provider = evm_rpc::provider(evm_rpc_url)?;
        if !forwarded_by(
            &provider,
            EthAddress::from(target.evm_oracle),
            position,
            &record,
        )
        .await?
        {
            return Err(Halt::ForeignDatabase(format!(
                "its newest burn record, log {} of block {}, is not a DataForwarded log of EVM \
                 oracle {:?} on chain {}",
                position.log_index,
                position.block_number,
                EthAddress::from(target.evm_oracle),
                target.evm_chain_id
            ))
            .into());
        }
        warn!(
            %target,
            "The database does not record whose burn records it holds; its newest is a \
             DataForwarded log of this worker's EVM oracle, so they are taken as this worker's"
        );
    } else if written {
        warn!(
            %target,
            "The database does not record whose progress it holds, and holds no burn records; \
             its progress is taken as this worker's"
        );
    }
    let mut txn = db.write_transaction();
    txn.put(&BurnRelayTargetTable, &(), target);
    txn.commit();
    Ok(())
}

/// Whether `record`, stored at `position`, is a `DataForwarded` log of `oracle` on the chain
/// `provider` reads: the logs of its block, read as the worker stored them, hold it at that
/// position. A node whose head is below that block may still be syncing, so that is an error to
/// retry, not an answer.
async fn forwarded_by(
    provider: &Provider<Http>,
    oracle: EthAddress,
    position: RecordPosition,
    record: &ForwardedRecord,
) -> Result<bool> {
    let block = position.block_number;
    let head = provider
        .get_block_number()
        .await
        .context("Failed to read the EVM chain's head")?
        .as_u64();
    if head < block {
        bail!(
            "The EVM node's head {head} is below block {block}, which holds the database's newest \
             burn record; it may still be syncing"
        );
    }
    let (logs, _) = evm_rpc::get_logs(provider, &forwarded_filter(oracle), block, block)
        .await
        .with_context(|| format!("Failed to query DataForwarded in block {block}"))?;
    Ok(forwarded_records(logs)?.contains(&(position, record.clone())))
}

/// Clears the deep-reorg alarms an operator has reconciled: those whose current hash is in
/// `reconciled`.
pub(crate) fn clear_reconciled_alarms(db: &MdbxDatabase, reconciled: &BTreeSet<[u8; 32]>) {
    let cleared: Vec<u64> = db
        .read_transaction()
        .cursor(&DeepReorgAlarmTable)
        .into_iter_start()
        .filter(|(_, alarm)| reconciled.contains(&alarm.current_hash))
        .map(|(block, _)| block)
        .collect();
    if cleared.is_empty() {
        return;
    }
    let mut txn = db.write_transaction();
    for block in &cleared {
        txn.remove(&DeepReorgAlarmTable, block);
        info!(block, "Cleared the deep-reorg alarm an operator reconciled");
    }
    txn.commit();
}

async fn get_latest_block_number(rpc_url: &str) -> Result<u64> {
    let provider = evm_rpc::provider(rpc_url)?;
    let block_number = provider
        .get_block_number()
        .await
        .context("Failed to get block number")?;
    Ok(block_number.as_u64())
}

/// Result of re-checking the block the monitor last processed.
///
/// A burn is only relayed once the EVM node tags its block finalized, so no reorg the chain's
/// finality allows can remove a burn whose root was already published. A reorg of a finalized
/// block, a failure of that finality, defeats the protection entirely — it can erase a burn that
/// Nimiq has already released funds against, and no amount of waiting recovers the released NIM.
/// That case is outside the bridge's security model.
///
/// It is, however, detectable: the block we last processed either still has the hash we saw, or
/// history was rewritten under us. Detection converts a silent loss into an alarm.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum FinalityCheck {
    /// Nothing recorded yet (fresh database), so there is nothing to compare against.
    NoAnchor,
    /// The anchor block still has the hash we recorded: nothing we treated as final was rewritten.
    Intact { block: u64 },
    /// The node no longer serves the anchor block. Usually an RPC switching to a node that has not
    /// caught up or has pruned; suspicious, but not proof of a rewrite.
    AnchorMissing { block: u64 },
    /// The anchor block's hash changed. History the monitor already treated as final — and may
    /// already have published a Merkle root for — was rewritten.
    FinalityViolation {
        block: u64,
        expected: [u8; 32],
        observed: [u8; 32],
    },
}

/// Compares the recorded anchor against the hash the node currently reports for that block.
pub(crate) fn check_finality_anchor(
    anchor: Option<&FinalityAnchor>,
    observed: Option<[u8; 32]>,
) -> FinalityCheck {
    let Some(anchor) = anchor else {
        return FinalityCheck::NoAnchor;
    };
    match observed {
        None => FinalityCheck::AnchorMissing {
            block: anchor.block_number,
        },
        Some(observed) if observed == anchor.block_hash => FinalityCheck::Intact {
            block: anchor.block_number,
        },
        Some(observed) => FinalityCheck::FinalityViolation {
            block: anchor.block_number,
            expected: anchor.block_hash,
            observed,
        },
    }
}

fn read_finality_anchor(state: &AppState) -> Option<FinalityAnchor> {
    let txn = state.db.read_transaction();
    txn.get(&EvmFinalityAnchorTable, &())
}

fn persist_finality_anchor(state: &AppState, block_number: u64, block_hash: [u8; 32]) {
    let mut txn = state.db.write_transaction();
    txn.put(
        &EvmFinalityAnchorTable,
        &(),
        &FinalityAnchor {
            block_number,
            block_hash,
        },
    );
    txn.commit();
}

/// Fetches a block's hash, or `None` if the node does not have that block.
async fn get_block_hash(rpc_url: &str, block_number: u64) -> Result<Option<[u8; 32]>> {
    let provider = evm_rpc::provider(rpc_url)?;
    let block = provider
        .get_block(block_number)
        .await
        .context("Failed to get block")?;
    Ok(block.and_then(|block| block.hash).map(|hash| hash.0))
}

/// Re-checks the last processed block and alarms if finalized history was rewritten. Never fails
/// the cycle: a violation is unrecoverable by the monitor and an RPC hiccup must not stall
/// relaying, so both are reported and the caller continues. The alarm is kept in the database, for
/// `/relay-status`, unless an operator has reconciled the block.
async fn check_for_deep_reorg(state: &AppState) -> FinalityCheck {
    let anchor = read_finality_anchor(state);
    let Some(anchor) = anchor else {
        return FinalityCheck::NoAnchor;
    };

    let observed = match get_block_hash(&state.evm_rpc_url, anchor.block_number).await {
        Ok(observed) => observed,
        Err(error) => {
            warn!(
                block = anchor.block_number,
                %error,
                "Could not re-check the last processed block; deep-reorg detection is blind this cycle"
            );
            return FinalityCheck::AnchorMissing {
                block: anchor.block_number,
            };
        }
    };

    let check = check_finality_anchor(Some(&anchor), observed);
    match &check {
        FinalityCheck::FinalityViolation {
            block,
            expected,
            observed,
        } if state.reconciled_deep_reorgs.contains(observed) => warn!(
            block = block,
            expected = %hex::encode(expected),
            observed = %hex::encode(observed),
            "A reorg of a finalized block rewrote a block, as an operator has reconciled"
        ),
        FinalityCheck::FinalityViolation {
            block,
            expected,
            observed,
        } => {
            let mut txn = state.db.write_transaction();
            txn.put(
                &DeepReorgAlarmTable,
                block,
                &DeepReorgAlarm {
                    processed_hash: *expected,
                    current_hash: *observed,
                },
            );
            txn.commit();
            error!(
                block = block,
                expected = %hex::encode(expected),
                observed = %hex::encode(observed),
                "ALARM: a reorg of a finalized block rewrote a block this monitor already \
                 processed. Burns relayed from that block, or from any block back to the \
                 reorg's fork point, may no longer exist on the source chain, and NIM may already \
                 have been released against them. This is \
                 outside the bridge's security model and cannot be repaired by the monitor: \
                 reconcile released NIM against the current canonical chain before relaying more. \
                 /relay-status reports the alarm until evm_to_nimiq.reconciled_deep_reorgs \
                 lists its current hash."
            );
        }
        FinalityCheck::AnchorMissing { block } => warn!(
            block = block,
            "The last processed block is not served by the EVM node; deep-reorg detection could \
             not be completed this cycle"
        ),
        FinalityCheck::Intact { block } => debug!(
            block = block,
            "Last processed block unchanged; no reorg of a finalized block"
        ),
        FinalityCheck::NoAnchor => {}
    }
    check
}

/// Compute the inclusive end block to scan this iteration, or `None` if no block from
/// `current_block` on is final yet.
///
/// Only blocks at or below `final_block`, the newest final block, are returned, so a
/// reorg that finality rules out cannot remove a burn after its Merkle root has already
/// been committed to the Nimiq oracle. The range is capped at `max_chunk` blocks per call
/// to keep RPC log queries bounded.
fn compute_end_block(current_block: u64, final_block: u64, max_chunk: u64) -> Option<u64> {
    if current_block > final_block {
        return None;
    }
    let last_in_chunk = current_block.saturating_add(max_chunk.saturating_sub(1));
    Some(last_in_chunk.min(final_block))
}

/// Records how far the EVM chain is final, for `/relay-status`, and warns while its finality
/// stalls: nothing past the final block is relayed meanwhile.
fn record_finality(
    state: &AppState,
    chain: &EvmChain,
    latest_block: u64,
    final_block: u64,
) -> EvmFinalityProgress {
    let read_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |since| since.as_secs());
    let lag = latest_block.saturating_sub(final_block);
    let progress = EvmFinalityProgress {
        read_at,
        latest_block,
        final_block,
        stalled: lag > chain.stalled_finality_lag,
    };
    if progress.stalled {
        warn!(
            evm_chain = chain.name,
            latest_block,
            final_block,
            lag,
            "The EVM node's finalized block trails the tip by more than {} blocks: finality has \
             stalled, and burns after the finalized block wait until it resumes",
            chain.stalled_finality_lag
        );
    }
    let mut txn = state.db.write_transaction();
    txn.put(&EvmFinalityProgressTable, &(), &progress);
    txn.commit();
    progress
}

async fn process_blocks<O: OracleWriter>(
    state: &AppState,
    nimiq_oracle: &O,
    oracle_address: EthAddress,
    chain: &EvmChain,
    current_block: &mut u64,
) -> Result<()> {
    // Before scanning anything new, re-check that the history we already treated as final is
    // still there. A violation is unrecoverable here, so it alarms and the cycle continues; the
    // operator has to reconcile.
    check_for_deep_reorg(state).await;

    let provider = evm_rpc::provider(&state.evm_rpc_url)?;
    let latest_block = provider
        .get_block_number()
        .await
        .context("Failed to get block number")?
        .as_u64();
    let final_block = evm_rpc::final_block(&provider, latest_block).await?;
    let lag = record_finality(state, chain, latest_block, final_block).lag();

    // Only process final blocks. Committing a record at the chain tip is unsafe: a
    // later reorg could remove the burn after its Merkle root was already published to
    // the Nimiq oracle, letting Nimiq release funds against a destruction event that no
    // longer exists.
    let Some(end_block) = compute_end_block(*current_block, final_block, MAX_BLOCK_RANGE) else {
        debug!(
            next_block = *current_block,
            final_block, latest_block, lag, "No new final block"
        );
        return Ok(());
    };
    info!(
        start_block = *current_block,
        end_block, final_block, latest_block, lag, "Processing final blocks"
    );

    // A provider caps `eth_getLogs`, so a range may be served in part: only the blocks actually
    // scanned count as processed. A block the provider refuses is read from its receipts; if that
    // fails too, the error leaves the cursor where it is, so the worker retries the block after a
    // backoff rather than skip its records. Blocks near the tip are read with their headers, so a
    // backend that has not imported one yet fails, rather than answer that it holds no logs.
    let (logs, end_block, read_hash) = evm_rpc::get_final_logs(
        &provider,
        &forwarded_filter(oracle_address),
        *current_block,
        end_block,
        latest_block,
    )
    .await
    .with_context(|| {
        format!(
            "Failed to query DataForwarded from block {}",
            *current_block
        )
    })?;
    // The next cycle checks the chain against the hash the range ends with as its logs were read,
    // not as it is once their root is final: a reorg that rewrites the range while the records are
    // stored and the oracle updated is then a deep reorg there. A block read with its header has
    // it; one read in a range is read now. Nothing is written yet, so a block the node cannot serve
    // is retried.
    let end_hash = match read_hash {
        Some(hash) => hash.0,
        None => get_block_hash(&state.evm_rpc_url, end_block)
            .await
            .with_context(|| format!("Failed to read the hash of block {end_block}"))?
            .ok_or_else(|| {
                anyhow::anyhow!(
                    "The EVM node does not serve block {end_block}, whose logs it served"
                )
            })?,
    };

    if logs.is_empty() {
        info!(
            start_block = *current_block,
            end_block, "No forwarded records in range; monitor is healthy and waiting"
        );
    } else {
        // None are new on a post-crash re-run of the range.
        let records = forwarded_records(logs)?;
        let stored = store_records(&state.db, &records)?;
        info!(
            start_block = *current_block,
            end_block,
            records = records.len(),
            stored,
            "Stored forwarded records"
        );
        update_merkle_tree_and_oracle(state, nimiq_oracle, stored > 0).await?;
    }

    *current_block = end_block + 1;
    // Record progress so a restart resumes here instead of jumping to the tip
    // and losing any records forwarded during downtime. Persisted only after the
    // range's records are stored and any oracle update above succeeded, so a
    // mid-cycle failure returns early and the range is safely retried.
    persist_block_cursor(state, end_block);
    // Anchor the newly processed frontier so the next cycle can tell whether anything finalized
    // was rewritten.
    persist_finality_anchor(state, end_block, end_hash);
    Ok(())
}

/// The records `DataForwarded` logs commit, at the positions they were logged.
fn forwarded_records(logs: Vec<Log>) -> Result<Vec<(RecordPosition, ForwardedRecord)>> {
    logs.into_iter()
        .map(|log| {
            let meta = LogMeta::from(&log);
            let event = <DataForwardedFilter as EthEvent>::decode_log(&RawLog::from(log))
                .with_context(|| {
                    format!("Failed to decode a log in block {}", meta.block_number)
                })?;
            Ok(forwarded_record(&event, &meta))
        })
        .collect()
}

/// The record a `DataForwarded` log commits, at the position it was logged.
fn forwarded_record(
    event: &DataForwardedFilter,
    meta: &LogMeta,
) -> (RecordPosition, ForwardedRecord) {
    let position = RecordPosition {
        block_number: meta.block_number.as_u64(),
        log_index: meta.log_index.as_u64(),
    };
    let record = ForwardedRecord {
        tx_hash: meta.transaction_hash.0,
        record: encode_record(event),
    };
    (position, record)
}

/// Creates the tables of forwarded records, their leaves and their transactions.
pub fn create_record_tables(db: &MdbxDatabase) {
    db.create_regular_table(&ForwardedRecordTable);
    db.create_regular_table(&RecordLeafTable);
    db.create_regular_table(&TransactionRecordTable);
}

/// The newest indexed record: the index the next one takes, and the newest's position.
fn newest_indexed<'db>(txn: &impl ReadTransaction<'db>) -> (u64, Option<RecordPosition>) {
    let mut cursor = txn.cursor(&RecordLeafTable);
    cursor.last().map_or((0, None), |(index, leaf)| {
        (index + 1, Some(leaf.position()))
    })
}

/// Records a record's leaf at its index in the tree, and the record under its transaction.
fn index_record(
    txn: &mut <MdbxDatabase as Database>::WriteTransaction<'_>,
    index: u64,
    position: RecordPosition,
    tx_hash: [u8; 32],
    leaf: Blake2bHash,
) {
    let stored = RecordLeaf {
        block_number: position.block_number,
        log_index: position.log_index,
        leaf,
    };
    txn.put(&RecordLeafTable, &index, &stored);
    txn.put(
        &TransactionRecordTable,
        &TransactionRecord { tx_hash, index },
        &(),
    );
}

/// Stores forwarded records, from any source, in one write: a crash keeps a range's records
/// whole or not at all, so every root covers whole blocks. Returns how many were new; a record
/// already stored from the same log is skipped.
pub fn store_records(
    db: &MdbxDatabase,
    records: &[(RecordPosition, ForwardedRecord)],
) -> Result<usize> {
    let mut records: Vec<_> = records.iter().collect();
    records.sort_by_key(|(position, _)| *position);

    let mut txn = db.write_transaction();
    let (mut next, mut newest) = newest_indexed(&txn);
    let mut stored = 0;
    for (position, record) in records {
        if let Some(existing) = txn.get(&ForwardedRecordTable, position) {
            if existing.tx_hash == record.tx_hash {
                continue;
            }
            // Only a reorg of a finalized block moves another log here.
            bail!(
                "block {} log {} was stored from transaction 0x{}, but the chain now has 0x{}: \
                 finalized history was rewritten",
                position.block_number,
                position.log_index,
                hex::encode(existing.tx_hash),
                hex::encode(record.tx_hash)
            );
        }
        // Ranges are scanned in order, so likewise only such a reorg adds a log before the newest.
        if newest.is_some_and(|newest| *position < newest) {
            bail!(
                "block {} log {} lies before the newest stored record: finalized history was \
                 rewritten",
                position.block_number,
                position.log_index
            );
        }
        txn.put(&ForwardedRecordTable, position, record);
        index_record(
            &mut txn,
            next,
            *position,
            record.tx_hash,
            record_leaf(&record.record),
        );
        debug!(
            transaction_hash = %hex::encode(record.tx_hash),
            block_number = position.block_number,
            log_index = position.log_index,
            length = record.record.len(),
            "Stored forwarded record"
        );
        (next, newest, stored) = (next + 1, Some(*position), stored + 1);
    }
    txn.commit();
    Ok(stored)
}

/// Indexes the records stored before their leaves and transactions were. Returns how many.
pub(crate) fn index_stored_records(db: &MdbxDatabase) -> u64 {
    let mut txn = db.write_transaction();
    let (mut next, newest) = newest_indexed(&txn);
    let unindexed: Vec<_> = {
        let cursor = ReadTransaction::cursor(&txn, &ForwardedRecordTable);
        let records = match newest {
            Some(newest) => cursor.into_iter_from(&newest),
            None => cursor.into_iter_start(),
        };
        records
            .filter(|(position, _)| Some(*position) != newest)
            .map(|(position, stored)| (position, stored.tx_hash, record_leaf(&stored.record)))
            .collect()
    };
    let count = unindexed.len() as u64;
    for (position, tx_hash, leaf) in unindexed {
        index_record(&mut txn, next, position, tx_hash, leaf);
        next += 1;
    }
    txn.commit();
    count
}

/// Appends the stored leaves `tree` does not hold yet.
pub fn sync_record_tree(db: &MdbxDatabase, tree: &mut RecordTree) {
    let txn = db.read_transaction();
    let cursor = txn.cursor(&RecordLeafTable);
    let from = tree.len() as u64;
    // Asked for a key past the last, mdbx starts at the last.
    let stored = cursor
        .into_iter_from(&from)
        .skip_while(|(index, _)| *index < from);
    for (index, stored) in stored {
        assert_eq!(index, tree.len() as u64, "record leaves are not contiguous");
        tree.push(stored.leaf);
    }
}

/// How long a post-crash re-run waits for a pre-crash oracle update that may
/// still be in flight before submitting its own. Never reached in steady state
/// (only when a block range contained no newly stored records).
const ORACLE_RECOVERY_WAIT: Duration = Duration::from_secs(60);
const ORACLE_RECOVERY_POLL: Duration = Duration::from_secs(2);

/// True if the slot value `cur` is `root` written over `before`, the slot's previous value.
fn root_is_chained(before: &Blake2bHash, cur: &Blake2bHash, root: &Blake2bHash) -> bool {
    ring_write(before, root) == *cur
}

/// The Nimiq oracle's ring buffer, as read from the chain: its size and newest index. Its slots
/// are read one at a time with [`OracleWriter::slot`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct OracleRing {
    /// The number of slots, `n`.
    pub hash_count: u64,
    /// The newest written index, or `None` before the first write.
    pub latest_index: Option<u64>,
}

impl OracleRing {
    /// The index the next write receives.
    fn next_index(&self) -> u64 {
        self.latest_index.map_or(0, |latest| latest + 1)
    }

    /// The slot that `index` is written to, `index mod n`.
    fn slot_of(&self, index: u64) -> u16 {
        (index % self.hash_count) as u16
    }
}

/// The Nimiq oracle, as the burn relay reads and writes it.
///
/// A trait so a crash can be injected at unit level: dropping the relay's future while a publish
/// is in flight loses exactly what a killed process loses, and keeps what the database keeps.
pub(crate) trait OracleWriter {
    /// The ring buffer's size and newest index, as the node reports them.
    async fn ring(&self) -> Result<OracleRing>;
    /// The current value of `slot`, zero before its first use.
    async fn slot(&self, slot: u16) -> Result<Blake2bHash>;
    /// Signs and submits the update writing `root`; returns once a macro block has finalized it.
    async fn publish(&self, root: &Blake2bHash) -> Result<()>;
    /// Returns once a macro block has finalized the chain's current head, so what `ring` showed
    /// before the call can no longer be reverted.
    async fn await_head_finality(&self) -> Result<()>;
    /// How long a post-crash re-run waits for an update the previous process may have left in
    /// flight, and how often it looks.
    fn recovery_window(&self) -> (Duration, Duration) {
        (ORACLE_RECOVERY_WAIT, ORACLE_RECOVERY_POLL)
    }
}

/// The oracle on the node at `nimiq_rpc_url`, written with the configured owner key.
struct NimiqOracle<'a>(&'a AppState);

impl OracleWriter for NimiqOracle<'_> {
    async fn ring(&self) -> Result<OracleRing> {
        let state = self.0;
        let mut client = nimiq_rpc::connect(&state.nimiq_rpc_url)
            .await
            .context("Failed to connect to Nimiq RPC to read oracle state")?;
        let header = nimiq_rpc::oracle_header(&client, &state.nimiq_oracle_address).await;
        client.close().await;
        let (hash_count, latest_index) = header?;
        if hash_count == 0 {
            bail!("the Nimiq oracle has no slots");
        }
        Ok(OracleRing {
            hash_count: hash_count.into(),
            latest_index,
        })
    }

    async fn slot(&self, slot: u16) -> Result<Blake2bHash> {
        let state = self.0;
        let mut client = nimiq_rpc::connect(&state.nimiq_rpc_url)
            .await
            .context("Failed to connect to Nimiq RPC to read an oracle slot")?;
        let value = nimiq_rpc::oracle_slots(&client, &state.nimiq_oracle_address, slot, 1).await;
        client.close().await;
        match value?.as_slice() {
            [value] => blake2b_slot(value),
            other => bail!(
                "the node returned {} values for one oracle slot",
                other.len()
            ),
        }
    }

    async fn publish(&self, root: &Blake2bHash) -> Result<()> {
        let state = self.0;
        let key_pair: KeyPair = state.nimiq_oracle_private_key.0.clone().into();
        let tx = create_oracle_transaction(
            state.nimiq_oracle_address.clone(),
            &key_pair,
            oracle_update(root.clone()),
            state.network_id,
            &state.nimiq_rpc_url,
        )
        .await?;
        // Whether the oracle applied the update shows in the ring, which the caller reads next.
        submit_transaction_to_nimiq(
            &state.nimiq_rpc_url,
            &tx,
            state.oracle_transaction_retry_count,
            state.oracle_transaction_wait,
        )
        .await
        .map(|_executed| ())
    }

    async fn await_head_finality(&self) -> Result<()> {
        let mut client = nimiq_rpc::connect(&self.0.nimiq_rpc_url)
            .await
            .context("Failed to connect to Nimiq RPC to await finality")?;
        let waited = timeout(MACRO_BLOCK_WAIT, async {
            let geometry = nimiq_rpc::chain_geometry(&client).await?;
            let finalizing = geometry.macro_after(client.head_block_number().await?);
            while client.head_block_number().await? < finalizing {
                sleep(CHECK_EVERY).await;
            }
            anyhow::Ok(())
        })
        .await;
        client.close().await;
        waited.map_err(|_| anyhow::anyhow!("no macro block within {MACRO_BLOCK_WAIT:?}"))?
    }
}

fn blake2b_slot(hash: &AnyHash) -> Result<Blake2bHash> {
    let AnyHash::Blake2b(_) = hash else {
        bail!("the Nimiq oracle does not hold Blake2b hashes");
    };
    Ok(Blake2bHash::from(<[u8; 32]>::try_from(hash.as_bytes())?))
}

/// The newest root a macro block finalized, with its oracle index.
pub(crate) fn newest_published_root(db: &MdbxDatabase) -> Option<(u64, PublishedRoot)> {
    let txn = db.read_transaction();
    let mut cursor = txn.cursor(&MerkleRootTable);
    cursor.last()
}

fn record_published_root(state: &AppState, index: u64, published: &PublishedRoot) {
    let mut txn = state.db.write_transaction();
    txn.put(&MerkleRootTable, &index, published);
    txn.commit();
}

/// What slot `index mod n` held before the write at `index`: zero on the slot's first use,
/// otherwise what the write `n` indices earlier left, if this relayer recorded it.
fn slot_before(state: &AppState, index: u64, hash_count: u64) -> Option<Blake2bHash> {
    let Some(previous) = index.checked_sub(hash_count) else {
        return Some(Blake2bHash::default());
    };
    let txn = state.db.read_transaction();
    let previous = txn.get(&MerkleRootTable, &previous)?;
    Some(ring_write(&previous.overwritten, &previous.root))
}

/// The oracle index whose write is `root`, with the slot value it overwrote.
///
/// Only the newest write needs checking: this relayer is the only writer, so a finalized but
/// unrecorded root can only be the newest. Also `None` when the slot's previous value is unknown.
async fn find_chained_root<O: OracleWriter>(
    state: &AppState,
    nimiq_oracle: &O,
    root: &Blake2bHash,
) -> Result<Option<(u64, Blake2bHash)>> {
    let ring = nimiq_oracle.ring().await?;
    let Some(latest) = ring.latest_index else {
        return Ok(None);
    };
    let Some(before) = slot_before(state, latest, ring.hash_count) else {
        return Ok(None);
    };
    let current = nimiq_oracle.slot(ring.slot_of(latest)).await?;
    Ok(root_is_chained(&before, &current, root).then_some((latest, before)))
}

/// [`find_chained_root`] once a macro block has finalized what it saw: the ring is read at the
/// head, micro blocks included, and an update in a micro block can still be reverted.
async fn find_finalized_root<O: OracleWriter>(
    state: &AppState,
    nimiq_oracle: &O,
    root: &Blake2bHash,
) -> Result<Option<(u64, Blake2bHash)>> {
    let Some(found) = find_chained_root(state, nimiq_oracle, root).await? else {
        return Ok(None);
    };
    nimiq_oracle.await_head_finality().await?;
    let again = find_chained_root(state, nimiq_oracle, root).await?;
    if again.as_ref() != Some(&found) {
        warn!(merkle_root = %root, oracle_index = found.0, "Oracle update was reverted before a macro block finalized it");
        return Ok(None);
    }
    Ok(again)
}

async fn update_merkle_tree_and_oracle<O: OracleWriter>(
    state: &AppState,
    nimiq_oracle: &O,
    fresh_records: bool,
) -> Result<()> {
    let (merkle_root, record_count) = {
        let mut tree = state.records.lock().unwrap_or_else(PoisonError::into_inner);
        sync_record_tree(&state.db, &mut tree);
        let record_count = tree.len();
        (tree.root(record_count), record_count as u64)
    };
    let Some(merkle_root) = merkle_root else {
        warn!(record_count = 0, "No records to build Merkle tree from");
        return Ok(());
    };
    info!(merkle_root = %merkle_root, record_count, "Computed Merkle root");

    // A root is recorded only after a macro block finalized its update, so a match means this
    // tree state was fully relayed already.
    if newest_published_root(&state.db).is_some_and(|(_, newest)| newest.root == merkle_root) {
        info!(merkle_root = %merkle_root, "Merkle root unchanged, skipping Oracle update");
        return Ok(());
    }

    if !fresh_records {
        // Post-crash re-run: the previous run may have submitted this root and
        // died before recording it — possibly with the transaction still in
        // the mempool. Submitting again would write the same root twice, so
        // wait for an in-flight update to land before concluding it never
        // happened.
        let (recovery_wait, recovery_poll) = nimiq_oracle.recovery_window();
        let deadline = Instant::now() + recovery_wait;
        loop {
            match find_finalized_root(state, nimiq_oracle, &merkle_root).await {
                Ok(Some((index, overwritten))) => {
                    info!(merkle_root = %merkle_root, oracle_index = index, "Oracle already holds this root (recovered from a crash before it was recorded)");
                    let published = PublishedRoot {
                        root: merkle_root,
                        record_count,
                        overwritten,
                    };
                    record_published_root(state, index, &published);
                    return Ok(());
                }
                Ok(None) => {}
                Err(e) => warn!(error = %e, "Failed to check the oracle during crash recovery"),
            }
            if Instant::now() >= deadline {
                break;
            }
            sleep(recovery_poll).await;
        }
        info!(merkle_root = %merkle_root, "No in-flight oracle update landed; submitting");
    }

    let ring = nimiq_oracle
        .ring()
        .await
        .context("Failed to read the Nimiq oracle")?;
    let index = ring.next_index();
    let overwritten = nimiq_oracle
        .slot(ring.slot_of(index))
        .await
        .context("Failed to read the Nimiq oracle slot to be written")?;
    nimiq_oracle.publish(&merkle_root).await?;

    // Record the root only at the index the finalized update actually wrote it to.
    let ring = nimiq_oracle
        .ring()
        .await
        .context("Failed to read the Nimiq oracle after the update")?;
    let written = nimiq_oracle
        .slot(ring.slot_of(index))
        .await
        .context("Failed to read the Nimiq oracle slot after the update")?;
    if ring.latest_index.is_none_or(|latest| latest < index)
        || !root_is_chained(&overwritten, &written, &merkle_root)
    {
        bail!("the finalized oracle update did not write root {merkle_root} at index {index}");
    }
    info!(merkle_root = %merkle_root, oracle_index = index, record_count, "Published Merkle root");
    let published = PublishedRoot {
        root: merkle_root,
        record_count,
        overwritten,
    };
    record_published_root(state, index, &published);
    Ok(())
}

/// The oracle operation that writes `root`, before it is signed.
fn oracle_update(root: Blake2bHash) -> IncomingOracleTransactionData {
    IncomingOracleTransactionData::Update {
        hashes: vec![AnyHash::from(root)],
        proof: SignatureProof::default(),
    }
}

async fn create_oracle_transaction(
    oracle_address: Address,
    key_pair: &KeyPair,
    operation: IncomingOracleTransactionData,
    network_id: NetworkId,
    nimiq_rpc_url: &Url,
) -> Result<Transaction> {
    let validity_start_height = get_nimiq_block_height(nimiq_rpc_url)
        .await
        .context("Failed to get current Nimiq block height - required for transaction validity")?;

    create_oracle_transaction_with_height(
        oracle_address,
        key_pair,
        operation,
        network_id,
        validity_start_height,
    )
}

/// The signed transaction that performs `operation` on the oracle at `oracle_address`, as
/// `key_pair`, the owner.
fn create_oracle_transaction_with_height(
    oracle_address: Address,
    key_pair: &KeyPair,
    operation: IncomingOracleTransactionData,
    network_id: NetworkId,
    validity_start_height: u32,
) -> Result<Transaction> {
    let sender_address = Address::from(key_pair);
    let mut tx = Transaction::new_signaling(
        sender_address,
        nimiq_primitives::account::AccountType::Basic,
        oracle_address,
        nimiq_primitives::account::AccountType::Oracle,
        Coin::ZERO,
        operation.serialize_to_vec(),
        validity_start_height,
        network_id,
    );

    // Signature embedded in the operation (recipient_data).
    let oracle_signature = key_pair.sign(&tx.serialize_content());
    let oracle_signature_proof = SignatureProof::from_ed25519(key_pair.public, oracle_signature);
    tx.recipient_data = IncomingOracleTransactionData::set_signature_on_data(
        &tx.recipient_data,
        oracle_signature_proof,
    )
    .context("Failed to set signature on data")?;
    // Basic sender transactions must also include a valid tx.proof over finalized tx content.
    let sender_signature = key_pair.sign(&tx.serialize_content());
    let sender_signature_proof = SignatureProof::from_ed25519(key_pair.public, sender_signature);
    tx.proof = sender_signature_proof.serialize_to_vec();

    // Oracle contracts only exist from v3 on, so verify against that version.
    OracleContractVerifier::verify_incoming_transaction(&tx, upgrades::v3::BRIDGE_ORACLE_CONTRACTS)
        .context("Failed to verify Oracle transaction")?;
    Ok(tx)
}

async fn get_nimiq_block_height(rpc_url: &Url) -> Result<u32> {
    let client = nimiq_rpc::connect(rpc_url)
        .await
        .context("Failed to connect to Nimiq RPC")?;
    let block_number = client
        .blockchain
        .get_block_number()
        .await
        .context("Failed to get block number")?;
    Ok(block_number.data)
}

// ---------------------------------------------------------------------------------------------
// Oracle-update submission: submit, then wait for finality, surviving a lost node connection
// ---------------------------------------------------------------------------------------------

/// What the node answered when asked about a submitted transaction.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TxStatus {
    /// Not in any block the node knows of: in the mempool, dropped, or reverted out of one.
    Pending,
    Included {
        block_number: u32,
        executed: bool,
    },
}

/// One connection to the Nimiq node, as the submission loop uses it.
trait NodeConnection {
    async fn send_raw_transaction(&mut self, tx_hex: &str) -> Result<Blake2bHash, NodeError>;
    async fn transaction_status(&mut self, tx_hash: &Blake2bHash) -> Result<TxStatus, NodeError>;
    async fn head_block_number(&mut self) -> Result<u32, NodeError>;
    async fn close(&mut self);
}

/// Opens connections to the Nimiq node; the loop reconnects through it when one is lost.
trait NodeConnector {
    type Connection: NodeConnection;
    async fn connect(&self) -> Result<Self::Connection>;
}

const CHECK_EVERY: Duration = Duration::from_secs(2);
const RESUBMIT_EVERY: Duration = Duration::from_secs(30);
const LOG_WAIT_EVERY: Duration = Duration::from_secs(15);
/// How long a submission is given per allowed attempt, unless `oracle_transaction_wait_secs` says
/// otherwise, before the cycle fails loudly and the range is retried; the next cycle's
/// crash-recovery gate then checks whether it landed anyway.
pub const DEFAULT_ORACLE_TRANSACTION_WAIT: Duration = Duration::from_secs(600);
/// The shortest wait per allowed attempt `oracle_transaction_wait_secs` may set: two resubmission
/// intervals. An attempt's resubmission falls due one interval in and goes out at the next check,
/// so a shorter wait can reach its deadline first and resubmit fewer times than allowed; it would
/// also bring forward the re-run that signs a new update while the first may still land.
const MIN_ORACLE_TRANSACTION_WAIT_SECS: u64 = 2 * RESUBMIT_EVERY.as_secs();
/// The longest wait per allowed attempt `oracle_transaction_wait_secs` may set: a day, which keeps
/// the deadline, the wait times the allowed attempts, far from overflowing.
const MAX_ORACLE_TRANSACTION_WAIT_SECS: u64 = 86_400;
/// How long the relayer waits for a macro block to finalize the chain's head.
const MACRO_BLOCK_WAIT: Duration = Duration::from_secs(600);

/// The wait per allowed attempt that `oracle_transaction_wait_secs` sets, at the top level or in
/// `evm_to_nimiq`, or [`DEFAULT_ORACLE_TRANSACTION_WAIT`].
pub fn oracle_transaction_wait(config: &Config) -> Result<Duration> {
    match config
        .oracle_transaction_wait_secs
        .or(config.evm_to_nimiq.oracle_transaction_wait_secs)
    {
        Some(secs @ MIN_ORACLE_TRANSACTION_WAIT_SECS..=MAX_ORACLE_TRANSACTION_WAIT_SECS) => {
            Ok(Duration::from_secs(secs))
        }
        Some(_) => bail!(
            "oracle_transaction_wait_secs must be between {MIN_ORACLE_TRANSACTION_WAIT_SECS} and \
             {MAX_ORACLE_TRANSACTION_WAIT_SECS}"
        ),
        None => Ok(DEFAULT_ORACLE_TRANSACTION_WAIT),
    }
}

/// Submits `tx` and waits until a macro block has finalized it; returns whether it executed.
async fn submit_transaction_to_nimiq(
    rpc_url: &Url,
    tx: &Transaction,
    retry_count: u32,
    wait_per_attempt: Duration,
) -> Result<bool> {
    let tx_hex = hex::encode(tx.serialize_to_vec());
    let connector = WsConnector { rpc_url };

    let mut connection = connector
        .connect()
        .await
        .context("Failed to connect to Nimiq RPC")?;
    // Finality is judged against the chain's own geometry, not the compile-time policy statics.
    let geometry = nimiq_rpc::chain_geometry(&connection)
        .await
        .context("Failed to fetch the Nimiq chain geometry")?;
    let tx_hash = connection
        .send_raw_transaction(&tx_hex)
        .await
        .context("Failed to submit transaction")?;
    info!(tx_hash = %tx_hash, retry_count, "Transaction submitted, waiting for confirmation");

    let executed = await_finality(
        &connector,
        connection,
        &tx_hash,
        &tx_hex,
        retry_count,
        wait_per_attempt,
        geometry,
    )
    .await?;
    if executed {
        info!(tx_hash = %tx_hash, "Transaction finalized by a macro block");
    } else {
        warn!(tx_hash = %tx_hash, "Transaction finalized by a macro block, but it failed");
    }
    Ok(executed)
}

/// Waits until the submitted transaction sits in a block that a macro block has finalized.
///
/// Inclusion in a micro block is not enough: a skip-block fork can revert it, and a root recorded
/// as relayed on the strength of a reverted block would never be submitted again. So the wait
/// ends only when the chain's head has passed the macro block that finalizes the including
/// block, and starts over if the block is reverted before that.
///
/// While the transaction is not included, it is resubmitted — the same bytes, so the same hash;
/// the node de-duplicates and no second root can come of it — every `RESUBMIT_EVERY`, at most
/// `retry_count` times. A lost connection is reconnected and the wait continues; it is never
/// mistaken for a transaction that is merely not visible yet. The whole wait is bounded by
/// `wait_per_attempt` per allowed attempt, after which the cycle fails loudly.
///
/// Returns whether the transaction executed: one that failed is included and finalized too, its
/// fee taken and its operation refused.
async fn await_finality<C: NodeConnector>(
    connector: &C,
    mut connection: C::Connection,
    tx_hash: &Blake2bHash,
    tx_hex: &str,
    retry_count: u32,
    wait_per_attempt: Duration,
    geometry: ChainGeometry,
) -> Result<bool> {
    let max_wait = wait_per_attempt * retry_count.max(1);
    let deadline = Instant::now() + max_wait;
    let mut included_in: Option<u32> = None;
    let mut resubmissions = 0u32;
    let mut resubmit_due = Instant::now() + RESUBMIT_EVERY;
    let mut last_wait_log = Instant::now();

    loop {
        if Instant::now() >= deadline {
            connection.close().await;
            return Err(anyhow::anyhow!(
                "Timed out after {:?} waiting for transaction {} to be finalized (included in block: {:?}, resubmissions: {})",
                max_wait,
                tx_hash,
                included_in,
                resubmissions
            ));
        }

        let status = match connection.transaction_status(tx_hash).await {
            Ok(status) => status,
            Err(NodeError::Declined(reason)) => {
                warn!(%tx_hash, %reason, "Node declined the transaction lookup; treating it as not included yet");
                TxStatus::Pending
            }
            Err(NodeError::ConnectionLost(reason)) => {
                warn!(
                    %tx_hash,
                    %reason,
                    "Lost the Nimiq RPC connection while awaiting the transaction; reconnecting"
                );
                connection.close().await;
                connection = reconnect(connector, deadline).await?;
                continue;
            }
        };

        match status {
            TxStatus::Included {
                block_number,
                executed,
            } => {
                if included_in != Some(block_number) {
                    if !executed {
                        warn!(
                            %tx_hash,
                            block_number,
                            "Transaction was included in a block but failed execution"
                        );
                    }
                    info!(
                        %tx_hash,
                        block_number,
                        finalizing_macro = geometry.macro_after(block_number),
                        "Transaction included in a block; awaiting the macro block that finalizes it"
                    );
                    included_in = Some(block_number);
                }
                let head = match connection.head_block_number().await {
                    Ok(head) => head,
                    Err(NodeError::Declined(reason)) => {
                        warn!(%reason, "Node declined the block-height lookup");
                        sleep(CHECK_EVERY).await;
                        continue;
                    }
                    Err(NodeError::ConnectionLost(reason)) => {
                        warn!(
                            %tx_hash,
                            %reason,
                            "Lost the Nimiq RPC connection while awaiting finality; reconnecting"
                        );
                        connection.close().await;
                        connection = reconnect(connector, deadline).await?;
                        continue;
                    }
                };
                if head >= geometry.macro_after(block_number) {
                    connection.close().await;
                    return Ok(executed);
                }
                if last_wait_log.elapsed() >= LOG_WAIT_EVERY {
                    info!(%tx_hash, block_number, head, "Awaiting finality");
                    last_wait_log = Instant::now();
                }
            }
            TxStatus::Pending => {
                if let Some(block_number) = included_in.take() {
                    warn!(
                        %tx_hash,
                        block_number,
                        "Transaction's block was reverted before it was finalized; waiting for it to be included again"
                    );
                    // A reverted transaction may be back in the mempool or gone; resubmit now
                    // rather than after the usual interval.
                    resubmit_due = Instant::now();
                }
                if last_wait_log.elapsed() >= LOG_WAIT_EVERY {
                    info!(%tx_hash, "Transaction not in a block yet; still waiting");
                    last_wait_log = Instant::now();
                }
                if resubmissions < retry_count && Instant::now() >= resubmit_due {
                    warn!(
                        %tx_hash,
                        resubmissions,
                        max_resubmissions = retry_count,
                        "Transaction still not included; resubmitting the same raw transaction"
                    );
                    match connection.send_raw_transaction(tx_hex).await {
                        Ok(hash) => info!(%hash, "Transaction resubmitted"),
                        Err(NodeError::Declined(reason)) => info!(
                            %tx_hash,
                            %reason,
                            "Node declined the resubmission (it has the transaction already, or it expired)"
                        ),
                        Err(NodeError::ConnectionLost(reason)) => {
                            warn!(%tx_hash, %reason, "Lost the Nimiq RPC connection while resubmitting; reconnecting");
                            connection.close().await;
                            connection = reconnect(connector, deadline).await?;
                            continue;
                        }
                    }
                    resubmissions += 1;
                    resubmit_due = Instant::now() + RESUBMIT_EVERY;
                }
            }
        }

        sleep(CHECK_EVERY).await;
    }
}

/// Reconnects until `deadline`, pausing between attempts: a node that is down for a while is the
/// normal case here, and giving up at the first refusal would only hand the same wait to the next
/// cycle.
async fn reconnect<C: NodeConnector>(connector: &C, deadline: Instant) -> Result<C::Connection> {
    loop {
        match connector.connect().await {
            Ok(connection) => {
                info!("Reconnected to the Nimiq RPC");
                return Ok(connection);
            }
            Err(error) => {
                if Instant::now() >= deadline {
                    return Err(error.context(
                        "Could not reconnect to the Nimiq RPC before the confirmation deadline",
                    ));
                }
                warn!(%error, "Reconnecting to the Nimiq RPC failed; retrying");
                sleep(CHECK_EVERY).await;
            }
        }
    }
}

/// The real node: one websocket connection per `connect`.
struct WsConnector<'a> {
    rpc_url: &'a Url,
}

impl NodeConnector for WsConnector<'_> {
    type Connection = Client;

    async fn connect(&self) -> Result<Client> {
        nimiq_rpc::connect(self.rpc_url).await
    }
}

impl NodeConnection for Client {
    async fn send_raw_transaction(&mut self, tx_hex: &str) -> Result<Blake2bHash, NodeError> {
        within_rpc_timeout(self.consensus.send_raw_transaction(tx_hex.to_string()))
            .await
            .map(|response| response.data)
    }

    async fn transaction_status(&mut self, tx_hash: &Blake2bHash) -> Result<TxStatus, NodeError> {
        match within_rpc_timeout(self.blockchain.get_transaction_by_hash(tx_hash.clone())).await {
            Ok(response) => Ok(match response.data.transaction.block_number {
                Some(block_number) => TxStatus::Included {
                    block_number,
                    executed: response.data.execution_result,
                },
                None => TxStatus::Pending,
            }),
            // The node only knows included transactions by hash, so "not found" is what a
            // pending transaction looks like.
            Err(NodeError::Declined(_)) => Ok(TxStatus::Pending),
            Err(lost) => Err(lost),
        }
    }

    async fn head_block_number(&mut self) -> Result<u32, NodeError> {
        within_rpc_timeout(self.blockchain.get_block_number())
            .await
            .map(|response| response.data)
    }

    async fn close(&mut self) {
        Client::close(self).await;
    }
}

/// Attest an arbitrary root on the Nimiq oracle, signed by `key_pair` (which
/// must be the oracle owner). This is the exact primitive the honest relayer
/// uses in `NimiqOracle::publish`; exposing it lets a test stand in
/// as a *compromised owner* attesting a fabricated root (Y-14), the one thing
/// no chain-level check can prevent. Not used by the relayer binary itself.
pub async fn attest_oracle_root(
    nimiq_rpc_url: &Url,
    oracle_address: Address,
    key_pair: &KeyPair,
    root: Blake2bHash,
    network_id: NetworkId,
    retry_count: u32,
    wait_per_attempt: Duration,
) -> Result<()> {
    perform_oracle_operation(
        nimiq_rpc_url,
        oracle_address,
        key_pair,
        oracle_update(root),
        network_id,
        retry_count,
        wait_per_attempt,
    )
    .await
}

/// Hand the Nimiq oracle to `new_owner`, signed by `key_pair` (which must be the oracle owner):
/// the other thing an owner can do. It lets a test take the oracle from under a running relayer.
/// Not used by the relayer binary itself.
pub async fn hand_over_oracle(
    nimiq_rpc_url: &Url,
    oracle_address: Address,
    key_pair: &KeyPair,
    new_owner: Address,
    network_id: NetworkId,
    retry_count: u32,
    wait_per_attempt: Duration,
) -> Result<()> {
    let operation = IncomingOracleTransactionData::ChangeOwner {
        new_owner: new_owner.clone(),
        proof: SignatureProof::default(),
    };
    perform_oracle_operation(
        nimiq_rpc_url,
        oracle_address.clone(),
        key_pair,
        operation,
        network_id,
        retry_count,
        wait_per_attempt,
    )
    .await?;

    let mut client = nimiq_rpc::connect(nimiq_rpc_url)
        .await
        .context("Failed to connect to Nimiq RPC to read the oracle's owner")?;
    let owner = nimiq_rpc::oracle_owner(&client, &oracle_address).await;
    client.close().await;
    match owner? {
        Some(owner) if owner == new_owner => Ok(()),
        Some(owner) => bail!("The oracle went final with {owner} as its owner, not {new_owner}"),
        None => bail!("{oracle_address} is not an oracle account"),
    }
}

/// Signs `operation` on the oracle as `key_pair`, submits it and waits until a macro block has
/// finalized it. Fails if the oracle refused it, as it does one the key's owner did not sign.
async fn perform_oracle_operation(
    nimiq_rpc_url: &Url,
    oracle_address: Address,
    key_pair: &KeyPair,
    operation: IncomingOracleTransactionData,
    network_id: NetworkId,
    retry_count: u32,
    wait_per_attempt: Duration,
) -> Result<()> {
    let tx = create_oracle_transaction(
        oracle_address,
        key_pair,
        operation,
        network_id,
        nimiq_rpc_url,
    )
    .await?;
    if !submit_transaction_to_nimiq(nimiq_rpc_url, &tx, retry_count, wait_per_attempt).await? {
        bail!("The transaction is final but failed: the oracle refused it");
    }
    Ok(())
}

#[cfg(test)]
mod relay_unit_tests {
    use nimiq_hash::{Blake2bHasher, Hasher};
    use nimiq_primitives::account::AccountType;
    use nimiq_serde::Deserialize;
    use nimiq_utils::key_rng::SecureGenerate;

    use super::*;
    use crate::contracts::vectors;

    /// Every write in the vectors turns its slot from `before` into `after`, across rotations.
    #[test]
    fn root_is_chained_follows_the_ring_rule() {
        let vectors = vectors::load();
        for update in vectors["oracle"]["updates"].as_array().unwrap() {
            for write in update["writes"].as_array().unwrap() {
                let (before, value, after) = (
                    vectors::hash(&write["before"]),
                    vectors::hash(&write["value"]),
                    vectors::hash(&write["after"]),
                );
                assert_eq!(ring_write(&before, &value), after);
                assert!(root_is_chained(&before, &after, &value));
                assert!(!root_is_chained(&after, &after, &value));
                assert!(!root_is_chained(&before, &after, &before));
            }
        }
    }

    /// Like the contract's `AnyHash::digest`, which `MerklePath` folds the same way.
    #[test]
    fn ring_write_is_the_contracts_digest() {
        let before = Blake2bHasher::default().digest(b"before");
        let root = Blake2bHasher::default().digest(b"root");
        let digest = AnyHash::from(before.clone()).digest(&AnyHash::from(root.clone()));
        assert_eq!(AnyHash::from(ring_write(&before, &root)), digest);
    }

    #[test]
    fn test_oracle_transaction_serialization_and_verification() {
        let key_pair = KeyPair::generate_default_csprng();
        let oracle_address = Address::from([7u8; 20]);
        let root = Blake2bHasher::default().digest(b"oracle-update-test");
        let change_owner = IncomingOracleTransactionData::ChangeOwner {
            new_owner: Address::from([8u8; 20]),
            proof: SignatureProof::default(),
        };

        for operation in [oracle_update(root), change_owner] {
            let tx = create_oracle_transaction_with_height(
                oracle_address.clone(),
                &key_pair,
                operation,
                NetworkId::UnitAlbatross,
                42,
            )
            .expect("oracle tx should be created");

            assert_eq!(tx.sender, Address::from(&key_pair));
            assert_eq!(tx.sender_type, AccountType::Basic);
            assert_eq!(tx.recipient, oracle_address);
            assert_eq!(tx.recipient_type, AccountType::Oracle);
            assert!(!tx.proof.is_empty(), "Basic sender must include tx proof");

            let serialized = tx.serialize_to_vec();
            let decoded = Transaction::deserialize_from_vec(&serialized)
                .expect("serialized tx should decode");

            let version = upgrades::v3::BRIDGE_ORACLE_CONTRACTS;
            assert!(
                AccountType::verify_outgoing_transaction(&decoded, version).is_ok(),
                "Outgoing verification must pass for Basic sender"
            );
            assert!(
                AccountType::verify_incoming_transaction(&decoded, version).is_ok(),
                "Incoming verification must pass for Oracle recipient"
            );
        }
    }

    #[test]
    fn the_removed_finality_keys_are_refused() {
        for removed in ["confirmation_blocks = 128", "finality = \"finalized\""] {
            let settings: EvmToNimiqSettings = toml::from_str(removed).unwrap();
            let error = settings.refuse_removed_keys().unwrap_err().to_string();
            let key = removed.split(' ').next().unwrap();
            assert!(
                error.contains(&format!("evm_to_nimiq.{key} is no longer read")),
                "{error}"
            );
        }
        let settings: EvmToNimiqSettings = toml::from_str("polling_interval = 1").unwrap();
        settings.refuse_removed_keys().unwrap();
    }

    #[test]
    fn compute_end_block_waits_until_a_block_is_final() {
        // Cursor sits one block past the newest final block (4872): keep waiting.
        assert_eq!(compute_end_block(4873, 4872, MAX_BLOCK_RANGE), None);
    }

    #[test]
    fn compute_end_block_clamps_to_the_final_block_and_chunk_size() {
        // Final block 4872.
        // Backfill far from the tip is capped by the chunk size.
        assert_eq!(compute_end_block(0, 4872, MAX_BLOCK_RANGE), Some(999));
        // Near the final block, the range is clamped to it, never the raw chain tip.
        assert_eq!(compute_end_block(4800, 4872, MAX_BLOCK_RANGE), Some(4872));
        // Exactly at the final block: process just that single block.
        assert_eq!(compute_end_block(4872, 4872, MAX_BLOCK_RANGE), Some(4872));
    }

    #[test]
    fn resume_block_prefers_persisted_cursor_over_start_block() {
        // Persisted cursor always wins, even when start_block is configured, and
        // resumes one block past the last fully-processed block.
        assert_eq!(
            resume_block(Some(5_000), Some(1_000)),
            Some((5_001, ResumeSource::PersistedCursor))
        );
        assert_eq!(
            resume_block(Some(5_000), None),
            Some((5_001, ResumeSource::PersistedCursor))
        );
    }

    #[test]
    fn resume_block_falls_back_to_start_block_then_chain_tip() {
        // Fresh database with a configured start_block seeds from it.
        assert_eq!(
            resume_block(None, Some(1_000)),
            Some((1_000, ResumeSource::StartBlock))
        );
        // Neither persisted cursor nor start_block: caller must use the chain tip.
        assert_eq!(resume_block(None, None), None);
    }

    #[test]
    fn resume_block_saturates_at_u64_max() {
        // A maxed-out cursor must not panic on overflow.
        assert_eq!(
            resume_block(Some(u64::MAX), None),
            Some((u64::MAX, ResumeSource::PersistedCursor))
        );
    }
}

/// The oracle-update submission loop (D-06, D-07), driven with scripted node connections under a
/// paused clock: what happens when the node's connection dies mid-wait, when the transaction
/// stays pending, when its block is reverted, and when the node declines a resubmission.
#[cfg(test)]
mod submission_tests {
    use std::{
        collections::VecDeque,
        sync::{Arc, Mutex},
    };

    use super::*;

    const GENESIS: u32 = 200;
    const TX_HEX: &str = "cafe";

    fn geometry() -> ChainGeometry {
        ChainGeometry {
            genesis_block_number: GENESIS,
            blocks_per_batch: 32,
            blocks_per_epoch: 128,
        }
    }

    fn tx_hash() -> Blake2bHash {
        Blake2bHash::from([0x42u8; 32])
    }

    /// What a scripted connection answers to one transaction lookup.
    #[derive(Clone, Copy)]
    enum Lookup {
        Pending,
        Included(u32),
        /// Included, and failed.
        Failed(u32),
        Lost,
    }

    #[derive(Default)]
    struct Recorder {
        sent: Mutex<Vec<String>>,
        heads_served: Mutex<u32>,
        closed: Mutex<u32>,
        connects: Mutex<u32>,
    }

    /// A connection that answers lookups from a script (repeating the last entry once exhausted),
    /// serves head heights from another, and records what was sent through it.
    struct FakeConnection {
        lookups: VecDeque<Lookup>,
        heads: VecDeque<u32>,
        /// Whether resubmissions are declined by the node instead of accepted.
        declines_resubmissions: bool,
        recorder: Arc<Recorder>,
    }

    impl FakeConnection {
        fn new(lookups: &[Lookup], heads: &[u32], recorder: &Arc<Recorder>) -> Self {
            Self {
                lookups: lookups.iter().copied().collect(),
                heads: heads.iter().copied().collect(),
                declines_resubmissions: false,
                recorder: Arc::clone(recorder),
            }
        }

        fn next_or_last<T: Copy>(queue: &mut VecDeque<T>) -> Option<T> {
            if queue.len() > 1 {
                queue.pop_front()
            } else {
                queue.front().copied()
            }
        }
    }

    impl NodeConnection for FakeConnection {
        async fn send_raw_transaction(&mut self, tx_hex: &str) -> Result<Blake2bHash, NodeError> {
            self.recorder.sent.lock().unwrap().push(tx_hex.to_string());
            if self.declines_resubmissions {
                return Err(NodeError::Declined("transaction already known".to_string()));
            }
            Ok(tx_hash())
        }

        async fn transaction_status(
            &mut self,
            _tx_hash: &Blake2bHash,
        ) -> Result<TxStatus, NodeError> {
            match Self::next_or_last(&mut self.lookups).expect("a scripted lookup") {
                Lookup::Pending => Ok(TxStatus::Pending),
                Lookup::Included(block_number) => Ok(TxStatus::Included {
                    block_number,
                    executed: true,
                }),
                Lookup::Failed(block_number) => Ok(TxStatus::Included {
                    block_number,
                    executed: false,
                }),
                Lookup::Lost => Err(NodeError::ConnectionLost("socket closed".to_string())),
            }
        }

        async fn head_block_number(&mut self) -> Result<u32, NodeError> {
            *self.recorder.heads_served.lock().unwrap() += 1;
            Ok(Self::next_or_last(&mut self.heads).expect("a scripted head height"))
        }

        async fn close(&mut self) {
            *self.recorder.closed.lock().unwrap() += 1;
        }
    }

    /// Hands out scripted connections in order; `None` entries are refused dials. Once the
    /// script is exhausted every dial is refused.
    struct FakeConnector {
        script: Mutex<VecDeque<Option<FakeConnection>>>,
        recorder: Arc<Recorder>,
    }

    impl FakeConnector {
        fn new(script: Vec<Option<FakeConnection>>, recorder: &Arc<Recorder>) -> Self {
            Self {
                script: Mutex::new(script.into_iter().collect()),
                recorder: Arc::clone(recorder),
            }
        }
    }

    impl NodeConnector for FakeConnector {
        type Connection = FakeConnection;

        async fn connect(&self) -> Result<FakeConnection> {
            *self.recorder.connects.lock().unwrap() += 1;
            match self.script.lock().unwrap().pop_front().flatten() {
                Some(connection) => Ok(connection),
                None => Err(anyhow::anyhow!("connection refused")),
            }
        }
    }

    async fn run(
        connector: &FakeConnector,
        first: FakeConnection,
        retry_count: u32,
    ) -> Result<bool> {
        await_finality(
            connector,
            first,
            &tx_hash(),
            TX_HEX,
            retry_count,
            DEFAULT_ORACLE_TRANSACTION_WAIT,
            geometry(),
        )
        .await
    }

    /// A transaction that never gets included is resubmitted — the same bytes each time — at
    /// most `retry_count` times, and the wait then fails loudly instead of hanging.
    #[tokio::test(start_paused = true)]
    async fn a_pending_transaction_is_resubmitted_at_most_retry_count_times_with_the_same_bytes() {
        let recorder = Arc::new(Recorder::default());
        let connector = FakeConnector::new(vec![], &recorder);
        let first = FakeConnection::new(&[Lookup::Pending], &[], &recorder);

        let started = Instant::now();
        let error = run(&connector, first, 2)
            .await
            .expect_err("a transaction that never lands must fail the wait");

        assert!(error.to_string().contains("Timed out"), "{error}");
        assert_eq!(*recorder.sent.lock().unwrap(), vec![TX_HEX, TX_HEX]);
        assert_eq!(
            started.elapsed(),
            DEFAULT_ORACLE_TRANSACTION_WAIT * 2,
            "one wait budget per allowed attempt"
        );
        assert_eq!(
            *recorder.connects.lock().unwrap(),
            0,
            "no reason to reconnect"
        );
    }

    /// A transaction that failed is final too: the wait ends at its finality and says it failed.
    #[tokio::test(start_paused = true)]
    async fn the_wait_reports_whether_the_finalized_transaction_executed() {
        for (lookup, executed) in [(Lookup::Included(250), true), (Lookup::Failed(250), false)] {
            let recorder = Arc::new(Recorder::default());
            let connector = FakeConnector::new(vec![], &recorder);
            let first = FakeConnection::new(&[lookup], &[264], &recorder);

            assert_eq!(run(&connector, first, 1).await.unwrap(), executed);
        }
    }

    /// The connection dies while the transaction is pending. That is not "not visible yet": the
    /// loop must reconnect — retrying while the node is down — and then carry on to finality.
    #[tokio::test(start_paused = true)]
    async fn a_lost_connection_while_awaiting_inclusion_is_reconnected_and_the_wait_continues() {
        let recorder = Arc::new(Recorder::default());
        let first = FakeConnection::new(&[Lookup::Pending, Lookup::Lost], &[], &recorder);
        let recovered = FakeConnection::new(&[Lookup::Included(250)], &[264], &recorder);
        // Two refused dials while the node is down, then it is back.
        let connector = FakeConnector::new(vec![None, None, Some(recovered)], &recorder);

        run(&connector, first, 1)
            .await
            .expect("the wait must recover");

        assert_eq!(
            *recorder.connects.lock().unwrap(),
            3,
            "two refusals, then success"
        );
        assert!(
            recorder.sent.lock().unwrap().is_empty(),
            "nothing needed resubmitting"
        );
        assert_eq!(
            *recorder.closed.lock().unwrap(),
            2,
            "the dead connection and the final one"
        );
    }

    /// Inclusion in a micro block is not the end of the wait: the loop holds until the head has
    /// passed the macro block that finalizes it — and does not resubmit while it holds, however
    /// long that takes.
    #[tokio::test(start_paused = true)]
    async fn inclusion_in_a_micro_block_is_not_finality() {
        let recorder = Arc::new(Recorder::default());
        let connector = FakeConnector::new(vec![], &recorder);
        // Included at 250, which macro 264 finalizes; the head crawls there over 20 polls
        // (40 s, past the resubmission interval).
        let mut heads: Vec<u32> = (250..270).map(|_| 255).collect();
        heads.push(264);
        let first = FakeConnection::new(&[Lookup::Included(250)], &heads, &recorder);

        run(&connector, first, 3).await.expect("finality arrives");

        assert_eq!(
            *recorder.heads_served.lock().unwrap(),
            21,
            "waited for the finalizing macro"
        );
        assert!(
            recorder.sent.lock().unwrap().is_empty(),
            "an included transaction is not resubmitted"
        );
    }

    /// The including block is reverted before its macro block. The loop notices, resubmits at
    /// once rather than after the usual interval, and waits out the new inclusion's finality.
    #[tokio::test(start_paused = true)]
    async fn a_block_reverted_before_finality_is_waited_out_and_the_transaction_resubmitted() {
        let recorder = Arc::new(Recorder::default());
        let connector = FakeConnector::new(vec![], &recorder);
        let first = FakeConnection::new(
            &[
                Lookup::Included(250),
                Lookup::Pending,
                Lookup::Pending,
                Lookup::Pending,
                Lookup::Included(300),
            ],
            &[250, 300, 328],
            &recorder,
        );

        let started = Instant::now();
        run(&connector, first, 1)
            .await
            .expect("the second inclusion is finalized");

        assert_eq!(
            *recorder.sent.lock().unwrap(),
            vec![TX_HEX],
            "resubmitted once, right after the revert"
        );
        assert!(
            started.elapsed() < RESUBMIT_EVERY,
            "the revert did not wait for the resubmission interval"
        );
    }

    /// A node that declines the resubmission (it already has the transaction) answered; that is
    /// no reason to reconnect, but the attempt still counts toward the cap.
    #[tokio::test(start_paused = true)]
    async fn a_declined_resubmission_is_an_answer_not_a_lost_connection() {
        let recorder = Arc::new(Recorder::default());
        let connector = FakeConnector::new(vec![], &recorder);
        let mut first = FakeConnection::new(&[Lookup::Pending], &[], &recorder);
        first.declines_resubmissions = true;

        let error = run(&connector, first, 2)
            .await
            .expect_err("still never included");

        assert!(error.to_string().contains("resubmissions: 2"), "{error}");
        assert_eq!(
            recorder.sent.lock().unwrap().len(),
            2,
            "attempts are capped even when declined"
        );
        assert_eq!(
            *recorder.connects.lock().unwrap(),
            0,
            "a declined submission is not a lost connection"
        );
    }

    /// The shortest wait `oracle_transaction_wait_secs` may set still resubmits as often as allowed
    /// before the deadline.
    #[tokio::test(start_paused = true)]
    async fn the_shortest_wait_resubmits_as_often_as_allowed() {
        let wait = Duration::from_secs(MIN_ORACLE_TRANSACTION_WAIT_SECS);
        for retry_count in 1..=3 {
            let recorder = Arc::new(Recorder::default());
            let connector = FakeConnector::new(vec![], &recorder);
            let first = FakeConnection::new(&[Lookup::Pending], &[], &recorder);

            let error = await_finality(
                &connector,
                first,
                &tx_hash(),
                TX_HEX,
                retry_count,
                wait,
                geometry(),
            )
            .await
            .expect_err("a transaction that never lands must fail the wait");

            assert!(
                error
                    .to_string()
                    .contains(&format!("resubmissions: {retry_count}")),
                "{error}"
            );
            assert_eq!(
                recorder.sent.lock().unwrap().len(),
                retry_count as usize,
                "every allowed resubmission went out"
            );
        }
    }

    /// `oracle_transaction_wait_secs` sets the wait per allowed attempt.
    #[tokio::test(start_paused = true)]
    async fn the_configured_wait_bounds_each_attempt() {
        let recorder = Arc::new(Recorder::default());
        let connector = FakeConnector::new(vec![], &recorder);
        let first = FakeConnection::new(&[Lookup::Pending], &[], &recorder);
        let wait = Duration::from_secs(46);

        let started = Instant::now();
        let error = await_finality(&connector, first, &tx_hash(), TX_HEX, 2, wait, geometry())
            .await
            .expect_err("a transaction that never lands must fail the wait");

        assert!(error.to_string().contains("Timed out"), "{error}");
        assert_eq!(started.elapsed(), wait * 2, "one wait per allowed attempt");
    }

    /// A node that stays down: reconnecting keeps trying until the deadline, then the wait fails
    /// loudly — no earlier, so a long outage is not turned into a failed cycle prematurely, and
    /// no later, so it cannot hang.
    #[tokio::test(start_paused = true)]
    async fn reconnecting_gives_up_at_the_deadline_not_before() {
        let recorder = Arc::new(Recorder::default());
        let connector = FakeConnector::new(vec![], &recorder);
        let first = FakeConnection::new(&[Lookup::Lost], &[], &recorder);

        let started = Instant::now();
        let error = run(&connector, first, 0)
            .await
            .expect_err("the node never came back");

        assert!(error.to_string().contains("Could not reconnect"), "{error}");
        assert!(
            started.elapsed() >= DEFAULT_ORACLE_TRANSACTION_WAIT,
            "kept trying until the deadline"
        );
        assert!(
            *recorder.connects.lock().unwrap() > 100,
            "retried throughout, not once"
        );
    }
}

/// The EVM->Nimiq scan cycle against a mock EVM node: ingestion of forwarded records, reorg
/// simulation (test-plan items D-01 and D-02), publishing under the ring rule, and crash injection
/// between publish and record (D-03).
///
/// `compute_end_block`'s arithmetic is covered above, but arithmetic alone does not show that a
/// reorg cannot get a burn relayed. These tests drive the real `process_blocks` against a mock EVM
/// JSON-RPC node whose chain can be rewritten between cycles, so the finality guarantee is
/// exercised end to end: a burn that a reorg removes before the node tags its block finalized must
/// never reach the record store, and the cursor must never run ahead of the finalized block.
#[cfg(test)]
mod scan_tests {
    use std::sync::{
        atomic::{AtomicU32, Ordering},
        Arc,
    };

    use ethers::abi::{encode, Token};
    use nimiq_database::{mdbx::MdbxDatabase, traits::Database};
    use nimiq_keys::KeyPair;
    use nimiq_utils::{key_rng::SecureGenerate, Sensitive};
    use tokio::sync::{Mutex, Notify};

    use super::*;
    use crate::{
        api::{
            proof::{get_merkle_proof_impl, get_merkle_root_impl},
            ApiState,
        },
        contracts::{record_root, vectors},
        sim_evm::{spawn_mock_node, tx_hash, SimChain, SimFinalized, SimLog, FINALIZED_DEPTH},
        EvmBlockCursorTable, ForwardedRecordTable, MerkleRootTable,
    };

    /// How far below the tip the mock node tags blocks finalized.
    const DEPTH: u64 = FINALIZED_DEPTH;
    const CHAIN: EvmChain = EvmChain {
        id: 80_002,
        name: "Test",
        stalled_finality_lag: 200,
    };
    const ORACLE: EthAddress = H160([0x0A; 20]);
    const BRIDGE: [u8; 20] = [0xB2; 20];

    // ---------------------------------------------------------------------------------------
    // A rewritable chain
    // ---------------------------------------------------------------------------------------

    /// The oracle's `DataForwarded` log carrying `record = source ++ data`.
    fn forwarded(log_index: u64, record: &[u8]) -> SimLog {
        let (source, data) = record.split_at(20);
        SimLog {
            address: ORACLE,
            topics: vec![
                DataForwardedFilter::signature(),
                H256::from(EthAddress::from_slice(source)),
            ],
            data: encode(&[Token::Bytes(data.to_vec())]),
            log_index,
        }
    }

    // ---------------------------------------------------------------------------------------
    // Fixture
    // ---------------------------------------------------------------------------------------

    fn test_state(evm_rpc_url: String) -> AppState {
        let temp_dir = tempfile::TempDir::new().unwrap();
        let db = MdbxDatabase::new(temp_dir.path(), Default::default()).unwrap();
        create_record_tables(&db);
        db.create_regular_table(&MerkleRootTable);
        db.create_regular_table(&EvmBlockCursorTable);
        db.create_regular_table(&EvmFinalityAnchorTable);
        db.create_regular_table(&BurnRelayTargetTable);
        db.create_regular_table(&DeepReorgAlarmTable);
        db.create_regular_table(&EvmFinalityProgressTable);
        std::mem::forget(temp_dir);

        AppState {
            db,
            evm_rpc_url,
            // Deliberately unreachable: every test here asserts that nothing is relayed, so any
            // attempt to publish a root should fail loudly rather than pass silently.
            nimiq_rpc_url: "http://127.0.0.1:1".parse().unwrap(),
            nimiq_oracle_private_key: Sensitive(KeyPair::generate_default_csprng().private),
            nimiq_oracle_address: Address::from([1u8; 20]),
            network_id: NetworkId::UnitAlbatross,
            oracle_transaction_retry_count: 0,
            oracle_transaction_wait: DEFAULT_ORACLE_TRANSACTION_WAIT,
            records: Default::default(),
            reconciled_deep_reorgs: BTreeSet::new(),
        }
    }

    fn stored_records(state: &AppState) -> Vec<(RecordPosition, ForwardedRecord)> {
        let txn = state.db.read_transaction();
        txn.cursor(&ForwardedRecordTable)
            .into_iter_start()
            .collect()
    }

    fn stored_leaves(state: &AppState) -> Vec<Blake2bHash> {
        let txn = state.db.read_transaction();
        txn.cursor(&RecordLeafTable)
            .into_iter_start()
            .map(|(_, stored)| stored.leaf)
            .collect()
    }

    /// Stores one log as a range of its own; true if it was new.
    fn store(state: &AppState, event: &DataForwardedFilter, meta: &LogMeta) -> Result<bool> {
        Ok(store_records(&state.db, &[forwarded_record(event, meta)])? == 1)
    }

    /// A burn as the bridge forwards it: source, target, nonce, amount, chain id, Nimiq bridge.
    fn burn(nonce: u64) -> SimLog {
        let mut record = [BRIDGE, [0xAA; 20]].concat();
        for word in [nonce, 100_000, 80002] {
            record.extend_from_slice(&[0u8; 24]);
            record.extend_from_slice(&word.to_be_bytes());
        }
        record.extend_from_slice(&[0x33; 20]);
        forwarded(0, &record)
    }

    fn meta(block: u64, log_index: u64, tx_hash: [u8; 32]) -> LogMeta {
        LogMeta {
            address: ORACLE,
            block_number: block.into(),
            block_hash: H256::zero(),
            transaction_hash: H256(tx_hash),
            transaction_index: 0.into(),
            log_index: log_index.into(),
        }
    }

    fn event(record: &[u8]) -> DataForwardedFilter {
        DataForwardedFilter {
            source: EthAddress::from_slice(&record[..20]),
            data: record[20..].to_vec().into(),
        }
    }

    // ---------------------------------------------------------------------------------------
    // Ingestion
    // ---------------------------------------------------------------------------------------

    /// The vectors' records, forwarded by the bridge and by other contracts, are all committed in
    /// block-then-log order, however the node orders its response, and the tree is the vectors'.
    /// Logs the oracle filter excludes are not.
    #[tokio::test]
    async fn records_from_any_source_are_committed_in_block_then_log_order() {
        let vectors = vectors::load();
        let records = vectors::records(&vectors);
        let chain = Arc::new(Mutex::new(SimChain::new(1_200)));
        {
            let mut chain = chain.lock().await;
            // Three records per block, served in descending log order.
            for (i, record) in records.iter().enumerate().rev() {
                let block = 900 + (i as u64 / 3) * 5;
                chain.add_log(block, forwarded((i as u64 % 3) * 2 + 1, record));
            }
            // A `DataForwarded` from another contract, and another event from the oracle.
            let mut impostor = forwarded(0, &records[0]);
            impostor.address = EthAddress::from([0xC3; 20]);
            chain.add_log(900, impostor);
            let mut other_event = forwarded(7, &records[0]);
            other_event.topics[0] = H256::from([0x5E; 32]);
            chain.add_log(905, other_event);
        }
        let state = test_state(spawn_mock_node(Arc::clone(&chain)).await);

        let mut cursor = 800;
        // Publishing fails against the unreachable Nimiq node, after the records are stored.
        assert!(
            process_blocks(&state, &NimiqOracle(&state), ORACLE, &CHAIN, &mut cursor)
                .await
                .is_err()
        );

        let stored = stored_records(&state);
        let committed: Vec<_> = stored.iter().map(|(_, r)| r.record.clone()).collect();
        assert_eq!(committed, records);
        assert!(stored.windows(2).all(|pair| pair[0].0 < pair[1].0));

        let tree = vectors["trees"].as_array().unwrap().last().unwrap();
        assert_eq!(tree["size"].as_u64(), Some(records.len() as u64));
        assert_eq!(
            record_root(&stored_leaves(&state)),
            Some(vectors::hash(&tree["root"]))
        );
    }

    /// Deduplication is by (tx hash, log index), not by content: a re-run stores nothing twice,
    /// and the same bytes forwarded twice are two records.
    #[test]
    fn records_are_deduplicated_by_their_log() {
        let state = test_state("http://127.0.0.1:1".to_string());
        let record = [BRIDGE.as_slice(), &[7u8; 136]].concat();

        assert!(store(&state, &event(&record), &meta(900, 0, tx_hash(900, 0))).unwrap());
        assert!(!store(&state, &event(&record), &meta(900, 0, tx_hash(900, 0))).unwrap());
        assert!(store(&state, &event(&record), &meta(900, 1, tx_hash(900, 0))).unwrap());
        assert!(store(&state, &event(&record), &meta(901, 0, tx_hash(901, 0))).unwrap());

        let leaves = stored_leaves(&state);
        assert_eq!(leaves, vec![record_leaf(&record); 3]);
    }

    /// Another log at a stored position means the chain rewrote history the monitor treated as
    /// final. The cycle fails rather than overwrite a committed record.
    #[test]
    fn a_different_log_at_a_stored_position_is_refused() {
        let state = test_state("http://127.0.0.1:1".to_string());
        let record = [BRIDGE.as_slice(), &[7u8; 136]].concat();

        store(&state, &event(&record), &meta(900, 0, tx_hash(900, 0))).unwrap();
        assert!(store(&state, &event(&record), &meta(900, 0, [0xEE; 32])).is_err());
        assert_eq!(stored_records(&state)[0].1.tx_hash, tx_hash(900, 0));
    }

    /// A new log before the newest stored one is rewritten history too, and a range that holds
    /// one stores none of its records: every root covers whole blocks.
    #[test]
    fn a_new_log_before_the_newest_refuses_its_whole_range() {
        let state = test_state("http://127.0.0.1:1".to_string());
        let record = [BRIDGE.as_slice(), &[7u8; 136]].concat();
        store(&state, &event(&record), &meta(900, 2, tx_hash(900, 2))).unwrap();

        let range = [
            forwarded_record(&event(&record), &meta(901, 0, tx_hash(901, 0))),
            forwarded_record(&event(&record), &meta(900, 1, tx_hash(900, 1))),
        ];
        let error = store_records(&state.db, &range).unwrap_err();
        assert!(error.to_string().contains("before the newest"), "{error}");
        assert_eq!(stored_records(&state).len(), 1);
        assert_eq!(stored_leaves(&state).len(), 1);
    }

    /// Records a relayer stored before the leaf and transaction tables existed are indexed once,
    /// in block-then-log order, and new ones follow them.
    #[test]
    fn records_stored_before_the_index_are_indexed_once() {
        let state = test_state("http://127.0.0.1:1".to_string());
        let records = vectors::records(&vectors::load());
        let mut txn = state.db.write_transaction();
        for (k, record) in records.iter().enumerate().rev() {
            let (position, stored) =
                forwarded_record(&event(record), &meta(900 + k as u64, 0, [k as u8; 32]));
            txn.put(&ForwardedRecordTable, &position, &stored);
        }
        txn.commit();

        assert_eq!(index_stored_records(&state.db), records.len() as u64);
        assert_eq!(index_stored_records(&state.db), 0);
        let leaves: Vec<_> = records.iter().map(|r| record_leaf(r)).collect();
        assert_eq!(stored_leaves(&state), leaves);

        let next = [BRIDGE.as_slice(), &[7u8; 136]].concat();
        assert!(store(&state, &event(&next), &meta(2_000, 0, [0xAB; 32])).unwrap());
        assert_eq!(stored_leaves(&state).last(), Some(&record_leaf(&next)));
        assert_eq!(stored_leaves(&state).len(), records.len() + 1);
    }

    /// A provider that caps `eth_getLogs` below the chunk size gets halved ranges until one is
    /// served, and only the blocks it served count as processed.
    #[tokio::test]
    async fn a_range_the_provider_refuses_is_halved_until_it_is_served() {
        let chain = Arc::new(Mutex::new(SimChain::new(1_200)));
        chain.lock().await.add_log(950, burn(1));
        chain.lock().await.max_log_range = Some(100);
        let state = test_state(spawn_mock_node(Arc::clone(&chain)).await);

        // 800..=1072 (273 blocks) is refused, then 800..=936 (137), then 800..=868 is served.
        let mut cursor = 800;
        process_blocks(&state, &NimiqOracle(&state), ORACLE, &CHAIN, &mut cursor)
            .await
            .expect("a narrower range is served");

        assert_eq!(cursor, 869);
        assert_eq!(read_block_cursor(&state), Some(868));
        assert!(
            stored_records(&state).is_empty(),
            "the record at 950 lies past the scanned range"
        );
    }

    /// F-01: a block holding more logs than the provider answers with is read from its receipts,
    /// all at once or a transaction at a time, and only the oracle's logs are taken from them.
    #[tokio::test]
    async fn a_block_with_more_logs_than_the_provider_serves_is_read_from_its_receipts() {
        for block_receipts in [true, false] {
            let chain = Arc::new(Mutex::new(SimChain::new(1_200)));
            {
                let mut chain = chain.lock().await;
                (chain.max_logs, chain.block_receipts) = (Some(2), block_receipts);
                for k in 0..3 {
                    chain.add_log(
                        900,
                        SimLog {
                            log_index: 2 * k,
                            ..burn(k + 1)
                        },
                    );
                }
                let elsewhere = SimLog {
                    address: EthAddress::repeat_byte(9),
                    log_index: 1,
                    ..burn(9)
                };
                chain.add_log(900, elsewhere);
                chain.add_log(950, burn(4));
            }
            let state = test_state(spawn_mock_node(Arc::clone(&chain)).await);
            let oracle = FakeOracle::new(4);

            let mut cursor = 800;
            while cursor <= 950 {
                process_blocks(&state, &oracle, ORACLE, &CHAIN, &mut cursor)
                    .await
                    .expect("every block is read");
            }

            let positions: Vec<_> = stored_records(&state)
                .iter()
                .map(|(at, _)| (at.block_number, at.log_index))
                .collect();
            assert_eq!(positions, [(900, 0), (900, 2), (900, 4), (950, 0)]);
        }
    }

    /// A full chunk is exactly `MAX_BLOCK_RANGE` blocks, so a provider capped there serves it.
    #[tokio::test]
    async fn a_full_chunk_fits_a_provider_capped_at_the_chunk_size() {
        let chain = Arc::new(Mutex::new(SimChain::new(5_000)));
        chain.lock().await.max_log_range = Some(MAX_BLOCK_RANGE);
        let state = test_state(spawn_mock_node(Arc::clone(&chain)).await);

        let mut cursor = 0;
        process_blocks(&state, &NimiqOracle(&state), ORACLE, &CHAIN, &mut cursor)
            .await
            .unwrap();

        assert_eq!(cursor, MAX_BLOCK_RANGE);
    }

    /// Blocks within `NEAR_TIP_BLOCKS` of the tip are read with their headers, and older ones in
    /// ranges, in the same cycle. A header whose bloom filter rules out the oracle's logs needs no
    /// log query, and the newest block's hash, read with its header, is anchored.
    #[tokio::test]
    async fn the_newest_blocks_are_read_with_their_headers_and_older_ones_in_ranges() {
        let chain = Arc::new(Mutex::new(SimChain::new(1_000)));
        {
            let mut chain = chain.lock().await;
            chain.add_log(850, burn(1));
            chain.add_log(950, burn(2));
            chain.finalized = SimFinalized::At(990);
        }
        let state = test_state(spawn_mock_node(Arc::clone(&chain)).await);

        let mut cursor = 800;
        process_blocks(&state, &FakeOracle::new(4), ORACLE, &CHAIN, &mut cursor)
            .await
            .unwrap();

        assert_eq!(cursor, 991);
        let positions: Vec<_> = stored_records(&state)
            .iter()
            .map(|(at, _)| at.block_number)
            .collect();
        assert_eq!(positions, [850, 950]);
        // 873 is the oldest block within `NEAR_TIP_BLOCKS` of the tip at 1000.
        let chain = chain.lock().await;
        assert_eq!(chain.log_queries, [(800, 872)]);
        assert_eq!(chain.hash_log_queries, [950]);
        let anchor = read_finality_anchor(&state).unwrap();
        assert_eq!(
            (anchor.block_number, Some(anchor.block_hash)),
            (990, chain.block_hash(990))
        );
    }

    /// A backend behind a load balancer that has not imported a final block yet answers a range
    /// query for it with no logs. Asked for the block's logs by its hash, or for its receipts, it
    /// fails instead: the scan ends before the block, and the burn in it is stored once the backend
    /// has it.
    #[tokio::test]
    async fn a_final_block_a_backend_has_not_imported_holds_the_scan() {
        let chain = Arc::new(Mutex::new(SimChain::new(1_000)));
        {
            let mut chain = chain.lock().await;
            chain.add_log(993, burn(1));
            chain.finalized = SimFinalized::At(995);
            chain.logs_head = Some(990);
        }
        let state = test_state(spawn_mock_node(Arc::clone(&chain)).await);
        let oracle = FakeOracle::new(4);

        let provider = evm_rpc::provider(&state.evm_rpc_url).unwrap();
        let (logs, _) = evm_rpc::get_logs(&provider, &forwarded_filter(ORACLE), 985, 995)
            .await
            .unwrap();
        assert!(
            logs.is_empty(),
            "asked by range, the backend answers no logs"
        );

        // The blocks before the burn's hold none of the oracle's logs, as their headers show.
        let mut cursor = 800;
        process_blocks(&state, &oracle, ORACLE, &CHAIN, &mut cursor)
            .await
            .expect("the blocks before the one the backend lacks are read");
        assert_eq!(cursor, 993, "the scan ends before the burn's block");
        assert_eq!(read_block_cursor(&state), Some(992));

        let error = process_blocks(&state, &oracle, ORACLE, &CHAIN, &mut cursor)
            .await
            .expect_err("the backend still lacks block 993");
        assert!(format!("{error:#}").contains("unknown block"), "{error:#}");
        assert_eq!(cursor, 993);
        assert_eq!(read_block_cursor(&state), Some(992));
        assert!(stored_records(&state).is_empty());

        chain.lock().await.logs_head = None;
        process_blocks(&state, &oracle, ORACLE, &CHAIN, &mut cursor)
            .await
            .expect("the backend has every final block now");
        assert_eq!(cursor, 996);
        let positions: Vec<_> = stored_records(&state)
            .iter()
            .map(|(at, _)| at.block_number)
            .collect();
        assert_eq!(positions, [993]);
    }

    /// The scan ends at the last block read in ranges when the first block near the tip cannot be
    /// read, and the anchor's hash is then read on its own.
    #[tokio::test]
    async fn the_scan_ends_with_the_ranges_when_the_first_block_near_the_tip_fails() {
        let chain = Arc::new(Mutex::new(SimChain::new(1_000)));
        {
            let mut chain = chain.lock().await;
            chain.add_log(873, burn(1));
            chain.finalized = SimFinalized::At(995);
            chain.logs_head = Some(872);
        }
        let state = test_state(spawn_mock_node(Arc::clone(&chain)).await);
        let provider = evm_rpc::provider(&state.evm_rpc_url).unwrap();

        let (logs, through, hash) =
            evm_rpc::get_final_logs(&provider, &forwarded_filter(ORACLE), 800, 995, 1_000)
                .await
                .unwrap();
        assert!(logs.is_empty());
        assert_eq!((through, hash), (872, None));

        let mut cursor = 800;
        process_blocks(&state, &FakeOracle::new(4), ORACLE, &CHAIN, &mut cursor)
            .await
            .unwrap();
        assert_eq!(cursor, 873);
        let anchor = read_finality_anchor(&state).unwrap();
        assert_eq!(
            (anchor.block_number, Some(anchor.block_hash)),
            (872, chain.lock().await.block_hash(872))
        );
    }

    /// Near the tip too, a block holding more logs than the provider answers with is read from its
    /// receipts, all at once or a transaction at a time.
    #[tokio::test]
    async fn a_crowded_block_near_the_tip_is_read_from_its_receipts() {
        for block_receipts in [true, false] {
            let chain = Arc::new(Mutex::new(SimChain::new(1_000)));
            {
                let mut chain = chain.lock().await;
                (chain.max_logs, chain.block_receipts) = (Some(2), block_receipts);
                for k in 0..3 {
                    chain.add_log(
                        990,
                        SimLog {
                            log_index: k,
                            ..burn(k + 1)
                        },
                    );
                }
                chain.finalized = SimFinalized::At(995);
            }
            let state = test_state(spawn_mock_node(Arc::clone(&chain)).await);

            let mut cursor = 985;
            process_blocks(&state, &FakeOracle::new(4), ORACLE, &CHAIN, &mut cursor)
                .await
                .expect("the crowded block is read from its receipts");

            assert_eq!(cursor, 996);
            let positions: Vec<_> = stored_records(&state)
                .iter()
                .map(|(at, _)| (at.block_number, at.log_index))
                .collect();
            assert_eq!(positions, [(990, 0), (990, 1), (990, 2)]);
        }
    }

    // ---------------------------------------------------------------------------------------
    // D-01
    // ---------------------------------------------------------------------------------------

    /// A burn past the finalized block is not scanned, and the cursor stops at the finalized block
    /// rather than at the tip.
    #[tokio::test]
    async fn unconfirmed_burn_is_not_scanned_and_cursor_stops_at_the_frontier() {
        let chain = Arc::new(Mutex::new(SimChain::new(1_000)));
        chain.lock().await.add_log(990, burn(1));
        let state = test_state(spawn_mock_node(Arc::clone(&chain)).await);

        let mut cursor = 800;
        process_blocks(&state, &NimiqOracle(&state), ORACLE, &CHAIN, &mut cursor)
            .await
            .expect("a cycle with no finalized burn must succeed");

        // The finalized block is 1000 - 128 = 872, so the burn at 990 is far out of reach.
        assert_eq!(cursor, 873, "cursor resumes one past the finalized block");
        assert!(
            read_block_cursor(&state).unwrap() <= 1_000 - DEPTH,
            "the persisted cursor must never pass the finalized block"
        );
        assert!(
            stored_records(&state).is_empty(),
            "a burn not yet finalized must not be stored, let alone relayed"
        );
    }

    /// The cursor stops at the block the node tags finalized, however far below the tip, and a burn past it is stored once a later cycle finds it finalized.
    #[tokio::test]
    async fn the_finalized_tag_is_the_frontier() {
        let chain = Arc::new(Mutex::new(SimChain::new(1_000)));
        {
            let mut chain = chain.lock().await;
            chain.add_log(950, burn(1));
            chain.finalized = SimFinalized::At(940);
        }
        let state = test_state(spawn_mock_node(Arc::clone(&chain)).await);
        let oracle = FakeOracle::new(4);

        let mut cursor = 800;
        process_blocks(&state, &oracle, ORACLE, &CHAIN, &mut cursor)
            .await
            .expect("a cycle up to the finalized block succeeds");
        assert_eq!(cursor, 941, "cursor resumes one past the finalized block");
        assert_eq!(read_block_cursor(&state), Some(940));
        assert!(
            stored_records(&state).is_empty(),
            "a burn past the finalized block is not stored"
        );

        chain.lock().await.finalized = SimFinalized::At(960);
        process_blocks(&state, &oracle, ORACLE, &CHAIN, &mut cursor)
            .await
            .expect("the burn's block is finalized now");
        assert_eq!(cursor, 961);
        let positions: Vec<_> = stored_records(&state)
            .iter()
            .map(|(at, _)| at.block_number)
            .collect();
        assert_eq!(positions, [950]);
    }

    /// A node that refuses the finalized tag fails the cycle, and the cursor stays where it was.
    #[tokio::test]
    async fn a_node_without_a_finalized_block_holds_the_cursor() {
        let chain = Arc::new(Mutex::new(SimChain::new(1_000)));
        {
            let mut chain = chain.lock().await;
            chain.add_log(900, burn(1));
            chain.finalized = SimFinalized::Refused;
        }
        let state = test_state(spawn_mock_node(Arc::clone(&chain)).await);

        let mut cursor = 800;
        let error = process_blocks(&state, &NimiqOracle(&state), ORACLE, &CHAIN, &mut cursor)
            .await
            .expect_err("no block is known to be final");
        assert!(
            format!("{error:#}").contains("finalized block not found"),
            "the node's own reason is kept: {error:#}"
        );
        assert_eq!(cursor, 800);
        assert_eq!(read_block_cursor(&state), None);
        assert!(stored_records(&state).is_empty());
    }

    /// The worker starts only on a chain the bridge runs on, and halts on any other, since waiting
    /// cannot change the chain. A node that tags no block finalized is retried instead.
    #[tokio::test]
    async fn the_worker_starts_on_a_known_chain_whose_node_tags_a_finalized_block() {
        let chain = Arc::new(Mutex::new(SimChain::new(1_000)));
        let provider = evm_rpc::provider(&spawn_mock_node(Arc::clone(&chain)).await).unwrap();
        assert_eq!(evm_chain(&provider).await.unwrap().name, "Polygon Amoy");

        chain.lock().await.finalized = SimFinalized::Refused;
        let error = evm_chain(&provider).await.unwrap_err();
        assert!(!Halt::caused(&error), "{error:#}");
        assert!(
            format!("{error:#}").contains("finalized block not found"),
            "{error:#}"
        );

        chain.lock().await.chain_id = 31_337;
        let error = evm_chain(&provider).await.unwrap_err();
        assert!(Halt::caused(&error), "{error:#}");
        assert!(
            error
                .to_string()
                .contains("on chain 31337, which the bridge does not run on"),
            "{error}"
        );
    }

    /// Every cycle records how far the chain is final for `/relay-status`, and a finalized block
    /// trailing the tip by more than the chain's finality does when it works counts as stalled.
    #[tokio::test]
    async fn a_stalled_finality_is_recorded() {
        let chain = Arc::new(Mutex::new(SimChain::new(1_000)));
        let state = test_state(spawn_mock_node(Arc::clone(&chain)).await);
        let oracle = FakeOracle::new(4);
        let progress = || {
            state
                .db
                .read_transaction()
                .get(&EvmFinalityProgressTable, &())
        };

        let mut cursor = 1_000;
        chain.lock().await.finalized = SimFinalized::At(1_000 - CHAIN.stalled_finality_lag);
        process_blocks(&state, &oracle, ORACLE, &CHAIN, &mut cursor)
            .await
            .unwrap();
        let read = progress().expect("the cycle records how far the chain is final");
        assert!(read.read_at > 0);
        assert_eq!(
            (read.latest_block, read.final_block, read.stalled),
            (1_000, 800, false)
        );

        chain.lock().await.finalized = SimFinalized::At(799);
        process_blocks(&state, &oracle, ORACLE, &CHAIN, &mut cursor)
            .await
            .unwrap();
        assert_eq!(progress().map(|progress| progress.stalled), Some(true));
        assert_eq!(cursor, 1_000, "nothing past the final block is scanned");

        chain.lock().await.finalized = SimFinalized::At(990);
        process_blocks(&state, &oracle, ORACLE, &CHAIN, &mut cursor)
            .await
            .unwrap();
        let read = progress().unwrap();
        assert_eq!(
            (read.latest_block, read.final_block, read.stalled),
            (1_000, 990, false)
        );
    }

    /// The case D-01 is about: a burn is removed by a reorg before its block is finalized. Because
    /// it was never at or below the finalized block, the monitor never saw it, and after the
    /// rewrite it is gone — so it is never relayed at any point.
    #[tokio::test]
    async fn burn_removed_by_a_reorg_before_confirmation_is_never_relayed() {
        let chain = Arc::new(Mutex::new(SimChain::new(1_000)));
        chain.lock().await.add_log(990, burn(1));
        let state = test_state(spawn_mock_node(Arc::clone(&chain)).await);

        // Cycle 1: the burn is 10 blocks deep, and the node finalizes 128 below the tip.
        let mut cursor = 800;
        process_blocks(&state, &NimiqOracle(&state), ORACLE, &CHAIN, &mut cursor)
            .await
            .unwrap();
        assert!(stored_records(&state).is_empty());
        assert!(read_block_cursor(&state).unwrap() < 990);

        // The reorg replaces everything from 985 up, dropping the burn.
        chain.lock().await.reorg_from(985, 1_000);

        // Cycle 2: the chain grows well past the point where the burn *would* have been finalized.
        chain.lock().await.tip = 1_200;
        process_blocks(&state, &NimiqOracle(&state), ORACLE, &CHAIN, &mut cursor)
            .await
            .expect("the rewritten range contains no burns, so nothing is relayed");

        assert!(
            read_block_cursor(&state).unwrap() >= 990,
            "the monitor has now scanned past the block the burn used to be in"
        );
        assert!(
            stored_records(&state).is_empty(),
            "a burn removed before it was finalized must never be relayed"
        );
    }

    /// Control: the same burn, left alone, *is* picked up once the node tags its block finalized.
    /// Without this the tests above would pass even if the monitor never scanned anything.
    ///
    /// Publishing the root then fails because the Nimiq endpoint is unreachable, which pins a
    /// second property worth having: a failed oracle update leaves the cursor where it was, so the
    /// range is retried rather than skipped.
    #[tokio::test]
    async fn confirmed_burn_is_scanned_and_a_failed_publish_does_not_advance_the_cursor() {
        let chain = Arc::new(Mutex::new(SimChain::new(1_200)));
        chain.lock().await.add_log(990, burn(1));
        let state = test_state(spawn_mock_node(Arc::clone(&chain)).await);

        // Safe frontier is 1072, so block 990 is inside the scanned range.
        let mut cursor = 800;
        let result =
            process_blocks(&state, &NimiqOracle(&state), ORACLE, &CHAIN, &mut cursor).await;

        assert!(
            result.is_err(),
            "publishing to an unreachable Nimiq node must fail rather than report success"
        );
        assert_eq!(
            stored_records(&state).len(),
            1,
            "a confirmed burn must be picked up"
        );
        assert_eq!(cursor, 800, "a failed cycle must not advance the cursor");
        assert!(
            read_block_cursor(&state).is_none(),
            "and must not persist progress either"
        );
    }

    // ---------------------------------------------------------------------------------------
    // D-02
    // ---------------------------------------------------------------------------------------

    #[test]
    fn finality_anchor_check_classifies_every_outcome() {
        let anchor = FinalityAnchor {
            block_number: 500,
            block_hash: [1u8; 32],
        };

        assert_eq!(check_finality_anchor(None, None), FinalityCheck::NoAnchor);
        assert_eq!(
            check_finality_anchor(Some(&anchor), Some([1u8; 32])),
            FinalityCheck::Intact { block: 500 }
        );
        assert_eq!(
            check_finality_anchor(Some(&anchor), None),
            FinalityCheck::AnchorMissing { block: 500 }
        );
        assert_eq!(
            check_finality_anchor(Some(&anchor), Some([2u8; 32])),
            FinalityCheck::FinalityViolation {
                block: 500,
                expected: [1u8; 32],
                observed: [2u8; 32],
            }
        );
    }

    /// D-02: a reorg of a finalized block rewrites a block the monitor already treated as final.
    /// Nothing can undo that — NIM may already have been released against a burn that no longer
    /// exists — so the requirement is that it is detected and alarmed rather than silently
    /// absorbed.
    #[tokio::test]
    async fn a_reorg_of_a_finalized_block_is_detected() {
        let chain = Arc::new(Mutex::new(SimChain::new(1_200)));
        let state = test_state(spawn_mock_node(Arc::clone(&chain)).await);

        // A clean cycle anchors the processed frontier (1200 - 128 = 1072).
        let mut cursor = 1_000;
        process_blocks(&state, &NimiqOracle(&state), ORACLE, &CHAIN, &mut cursor)
            .await
            .unwrap();
        let anchor = read_finality_anchor(&state).expect("a processed cycle must leave an anchor");
        assert_eq!(anchor.block_number, 1_072);
        assert!(
            matches!(
                check_for_deep_reorg(&state).await,
                FinalityCheck::Intact { .. }
            ),
            "an untouched chain must not raise a finality alarm"
        );

        // Now rewrite history *below* the frontier we already processed: 1072 - 1050 = 22 blocks
        // above the rewrite point, but the rewrite reaches 150 blocks below the tip, past the
        // finalized block 128 below it that the monitor relies on.
        chain.lock().await.reorg_from(1_050, 1_250);

        assert_eq!(
            check_for_deep_reorg(&state).await,
            FinalityCheck::FinalityViolation {
                block: 1_072,
                expected: anchor.block_hash,
                observed: chain.lock().await.block_hash(1_072).unwrap(),
            },
            "rewriting an already-processed block must be reported as a finality violation"
        );
    }

    /// An oracle whose update lands while a reorg of finalized blocks rewrites the source chain
    /// from `from` up.
    struct RewrittenWhilePublishing {
        oracle: FakeOracle,
        chain: Arc<Mutex<SimChain>>,
        from: u64,
    }

    impl OracleWriter for RewrittenWhilePublishing {
        async fn ring(&self) -> Result<OracleRing> {
            self.oracle.ring().await
        }

        async fn slot(&self, slot: u16) -> Result<Blake2bHash> {
            self.oracle.slot(slot).await
        }

        async fn publish(&self, root: &Blake2bHash) -> Result<()> {
            {
                let mut chain = self.chain.lock().await;
                let tip = chain.tip;
                chain.reorg_from(self.from, tip + 50);
            }
            self.oracle.publish(root).await
        }

        async fn await_head_finality(&self) -> Result<()> {
            self.oracle.await_head_finality().await
        }
    }

    /// A reorg that rewrites the scanned range while its root is published raises the alarm at the
    /// next cycle: the anchor holds the hash the range ended with as its logs were read, not the
    /// one it has once the update is final.
    #[tokio::test]
    async fn a_rewrite_while_the_root_is_published_raises_the_alarm() {
        let chain = Arc::new(Mutex::new(SimChain::new(1_200)));
        chain.lock().await.add_log(1_010, burn(1));
        let scanned = chain.lock().await.block_hash(1_072).unwrap();
        let state = test_state(spawn_mock_node(Arc::clone(&chain)).await);
        let oracle = RewrittenWhilePublishing {
            oracle: FakeOracle::new(4),
            chain: Arc::clone(&chain),
            from: 1_050,
        };

        let mut cursor = 1_000;
        process_blocks(&state, &oracle, ORACLE, &CHAIN, &mut cursor)
            .await
            .unwrap();
        assert_eq!(oracle.oracle.publishes(), 1);
        assert_eq!(
            read_finality_anchor(&state),
            Some(FinalityAnchor {
                block_number: 1_072,
                block_hash: scanned,
            })
        );

        let rewritten = chain.lock().await.block_hash(1_072).unwrap();
        assert_ne!(rewritten, scanned);
        process_blocks(&state, &oracle.oracle, ORACLE, &CHAIN, &mut cursor)
            .await
            .unwrap();
        assert_eq!(
            deep_reorg_alarms(&state),
            vec![(
                1_072,
                DeepReorgAlarm {
                    processed_hash: scanned,
                    current_hash: rewritten,
                }
            )]
        );
    }

    fn deep_reorg_alarms(state: &AppState) -> Vec<(u64, DeepReorgAlarm)> {
        let txn = state.db.read_transaction();
        txn.cursor(&DeepReorgAlarmTable).into_iter_start().collect()
    }

    /// The alarm outlives the cycle that raised it, in the database `/relay-status` reads, until
    /// an operator lists its current hash as reconciled. Another rewrite of the block raises it
    /// again.
    #[tokio::test]
    async fn a_deep_reorg_alarm_stays_raised_until_it_is_reconciled() {
        let chain = Arc::new(Mutex::new(SimChain::new(1_200)));
        let mut state = test_state(spawn_mock_node(Arc::clone(&chain)).await);
        let mut cursor = 1_000;
        process_blocks(&state, &NimiqOracle(&state), ORACLE, &CHAIN, &mut cursor)
            .await
            .unwrap();
        let anchor = read_finality_anchor(&state).unwrap();
        assert!(deep_reorg_alarms(&state).is_empty());

        chain.lock().await.reorg_from(1_050, 1_250);
        let alarm = DeepReorgAlarm {
            processed_hash: anchor.block_hash,
            current_hash: chain.lock().await.block_hash(1_072).unwrap(),
        };
        for _ in 0..2 {
            check_for_deep_reorg(&state).await;
            assert_eq!(deep_reorg_alarms(&state), vec![(1_072, alarm.clone())]);
        }

        // Reconciling another rewrite leaves it raised.
        state.reconciled_deep_reorgs = [[7; 32]].into();
        clear_reconciled_alarms(&state.db, &state.reconciled_deep_reorgs);
        assert_eq!(deep_reorg_alarms(&state).len(), 1);

        // Its own hash clears it, and the same rewrite does not raise it again.
        state.reconciled_deep_reorgs = [alarm.current_hash].into();
        clear_reconciled_alarms(&state.db, &state.reconciled_deep_reorgs);
        assert!(deep_reorg_alarms(&state).is_empty());
        assert!(matches!(
            check_for_deep_reorg(&state).await,
            FinalityCheck::FinalityViolation { block: 1_072, .. }
        ));
        assert!(deep_reorg_alarms(&state).is_empty());

        // Rewritten once more, the block alarms again.
        chain.lock().await.reorg_from(1_060, 1_250);
        check_for_deep_reorg(&state).await;
        let current_hash = chain.lock().await.block_hash(1_072).unwrap();
        assert_ne!(current_hash, alarm.current_hash);
        assert_eq!(
            deep_reorg_alarms(&state),
            vec![(
                1_072,
                DeepReorgAlarm {
                    current_hash,
                    ..alarm
                }
            )]
        );
    }

    fn burn_target() -> BurnRelayTarget {
        BurnRelayTarget {
            evm_chain_id: 137,
            evm_oracle: ORACLE.0,
            nimiq_network_id: NetworkId::UnitAlbatross,
            nimiq_oracle: Address::from([1u8; 20]),
        }
    }

    fn is_foreign(result: Result<()>) -> bool {
        matches!(
            result.map_err(|error| error.downcast::<Halt>()),
            Err(Ok(Halt::ForeignDatabase(_)))
        )
    }

    #[tokio::test]
    async fn a_database_of_another_chain_or_oracle_halts_the_worker() {
        let state = test_state(String::new());
        claim_database(&state.db, "", &burn_target()).await.unwrap();
        claim_database(&state.db, "", &burn_target()).await.unwrap();

        for other in [
            BurnRelayTarget {
                evm_chain_id: 80_002,
                ..burn_target()
            },
            BurnRelayTarget {
                evm_oracle: [9; 20],
                ..burn_target()
            },
            BurnRelayTarget {
                nimiq_network_id: NetworkId::TestAlbatross,
                ..burn_target()
            },
            BurnRelayTarget {
                nimiq_oracle: Address::from([2u8; 20]),
                ..burn_target()
            },
        ] {
            assert!(is_foreign(claim_database(&state.db, "", &other).await));
        }
    }

    /// A database that records no target and holds no records says nothing either way: its
    /// progress is taken over.
    #[tokio::test]
    async fn a_database_that_records_no_target_and_no_records_is_claimed() {
        let state = test_state(String::new());
        persist_block_cursor(&state, 1_234);

        claim_database(&state.db, "", &burn_target()).await.unwrap();
        assert_eq!(
            state.db.read_transaction().get(&BurnRelayTargetTable, &()),
            Some(burn_target())
        );
    }

    /// A database that records no target but holds records is taken over only if its newest
    /// record is a `DataForwarded` log of the worker's EVM oracle on the chain it reads. A node
    /// that has not reached that record's block yet is retried, not taken for another chain.
    #[tokio::test]
    async fn an_unclaimed_database_with_records_is_claimed_only_by_their_oracle() {
        let chain = Arc::new(Mutex::new(SimChain::new(1_200)));
        chain.lock().await.add_log(1_010, burn(1));
        chain.lock().await.add_log(1_020, burn(2));
        let url = spawn_mock_node(Arc::clone(&chain)).await;
        let provider = evm_rpc::provider(&url).unwrap();
        let (logs, _) = evm_rpc::get_logs(&provider, &forwarded_filter(ORACLE), 1_000, 1_072)
            .await
            .unwrap();
        let unclaimed = || {
            let state = test_state(url.clone());
            store_records(&state.db, &forwarded_records(logs.clone()).unwrap()).unwrap();
            state
        };

        // Another EVM oracle's worker would add its records to these.
        let other = BurnRelayTarget {
            evm_oracle: [9; 20],
            ..burn_target()
        };
        let state = unclaimed();
        assert!(is_foreign(claim_database(&state.db, &url, &other).await));
        assert_eq!(
            state.db.read_transaction().get(&BurnRelayTargetTable, &()),
            None
        );

        // Their own oracle's worker takes them over.
        let state = unclaimed();
        claim_database(&state.db, &url, &burn_target())
            .await
            .unwrap();
        assert_eq!(
            state.db.read_transaction().get(&BurnRelayTargetTable, &()),
            Some(burn_target())
        );

        // A node still below the newest record's block cannot tell.
        chain.lock().await.tip = 1_015;
        let state = unclaimed();
        let error = claim_database(&state.db, &url, &burn_target())
            .await
            .expect_err("a node behind the records cannot vouch for them");
        assert!(!Halt::caused(&error), "{error:#}");
        assert_eq!(
            state.db.read_transaction().get(&BurnRelayTargetTable, &()),
            None
        );

        // On a chain that no longer has the newest record, nobody takes them over.
        chain.lock().await.reorg_from(1_015, 1_250);
        let state = unclaimed();
        assert!(is_foreign(
            claim_database(&state.db, &url, &burn_target()).await
        ));
    }

    /// A node that cannot serve the anchor block is reported as blind, not as a violation: an RPC
    /// pointed at a lagging or pruned node must not be mistaken for a rewrite.
    #[tokio::test]
    async fn a_node_that_lost_the_anchor_block_is_not_reported_as_a_violation() {
        let chain = Arc::new(Mutex::new(SimChain::new(1_200)));
        let state = test_state(spawn_mock_node(Arc::clone(&chain)).await);

        let mut cursor = 1_000;
        process_blocks(&state, &NimiqOracle(&state), ORACLE, &CHAIN, &mut cursor)
            .await
            .unwrap();

        // The node falls back to a much shorter chain and no longer has block 1072 at all.
        chain.lock().await.tip = 500;

        assert_eq!(
            check_for_deep_reorg(&state).await,
            FinalityCheck::AnchorMissing { block: 1_072 }
        );
    }

    // ---------------------------------------------------------------------------------------
    // Publishing under the ring rule, and D-03 crash injection
    // ---------------------------------------------------------------------------------------

    /// How the fake oracle answers a publish.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum Publish {
        /// The update is written and the call returns: the steady state.
        Lands,
        /// The call returns but nothing was written, as for an update that failed execution.
        LandsUnapplied,
        /// The call never returns and the update never reaches the chain: the process dies
        /// before its submission gets out.
        DiesBeforeLanding,
        /// The update is written but the call never returns: the process dies while waiting for
        /// the macro block that finalizes it.
        DiesAfterLanding,
        /// As `DiesAfterLanding`, but the update's micro block is reverted before a macro block
        /// finalizes it, and the transaction is dropped.
        DiesInRevertedBlock,
    }

    /// An oracle that follows the ring rule. A submission the process died on can be left in
    /// flight and made to land on a later read, as one still in the mempool would.
    /// A ring buffer with its slots.
    #[derive(Clone)]
    struct FakeRing {
        ring: OracleRing,
        /// Slot `i mod n`, in storage order; empty before the first write.
        slots: Vec<Blake2bHash>,
    }

    impl FakeRing {
        /// The current value of the slot `index` is written to, zero before its first use.
        fn slot(&self, index: u64) -> Blake2bHash {
            let slot = usize::from(self.ring.slot_of(index));
            self.slots.get(slot).cloned().unwrap_or_default()
        }
    }

    struct FakeOracle {
        ring: Mutex<FakeRing>,
        written: Mutex<Vec<Blake2bHash>>,
        publish: Mutex<Publish>,
        in_flight: Mutex<Option<Blake2bHash>>,
        lands_on_read: AtomicU32,
        /// The ring and write count to restore at the next macro block, reverting a write.
        reverts_at_finality: Mutex<Option<(FakeRing, usize)>>,
        finality_waits: AtomicU32,
        publishes: AtomicU32,
        reads: AtomicU32,
        /// Fires when a publish the process is to die on has done its part.
        dying: Notify,
    }

    impl FakeOracle {
        fn new(hash_count: u64) -> Self {
            Self {
                ring: Mutex::new(FakeRing {
                    ring: OracleRing {
                        hash_count,
                        latest_index: None,
                    },
                    slots: Vec::new(),
                }),
                written: Mutex::new(Vec::new()),
                publish: Mutex::new(Publish::Lands),
                in_flight: Mutex::new(None),
                lands_on_read: AtomicU32::new(0),
                reverts_at_finality: Mutex::new(None),
                finality_waits: AtomicU32::new(0),
                publishes: AtomicU32::new(0),
                reads: AtomicU32::new(0),
                dying: Notify::new(),
            }
        }

        async fn write(&self, root: &Blake2bHash) {
            let mut fake = self.ring.lock().await;
            if fake.slots.is_empty() {
                fake.slots = vec![Blake2bHash::default(); fake.ring.hash_count as usize];
            }
            let index = fake.ring.next_index();
            let slot = fake.ring.slot_of(index) as usize;
            fake.slots[slot] = ring_write(&fake.slots[slot], root);
            fake.ring.latest_index = Some(index);
            self.written.lock().await.push(root.clone());
        }

        async fn set_publish(&self, publish: Publish) {
            *self.publish.lock().await = publish;
        }

        async fn written(&self) -> Vec<Blake2bHash> {
            self.written.lock().await.clone()
        }

        fn publishes(&self) -> u32 {
            self.publishes.load(Ordering::SeqCst)
        }

        /// Lets the submission the process died on land on the given read.
        fn land_in_flight_update_on_read(&self, read: u32) {
            self.lands_on_read.store(read, Ordering::SeqCst);
        }
    }

    impl OracleWriter for FakeOracle {
        async fn ring(&self) -> Result<OracleRing> {
            let read = self.reads.fetch_add(1, Ordering::SeqCst) + 1;
            let lands_on = self.lands_on_read.load(Ordering::SeqCst);
            if lands_on != 0 && read >= lands_on {
                let in_flight = self.in_flight.lock().await.take();
                if let Some(root) = in_flight {
                    self.write(&root).await;
                }
            }
            Ok(self.ring.lock().await.ring.clone())
        }

        async fn slot(&self, slot: u16) -> Result<Blake2bHash> {
            let fake = self.ring.lock().await;
            Ok(fake
                .slots
                .get(usize::from(slot))
                .cloned()
                .unwrap_or_default())
        }

        async fn publish(&self, root: &Blake2bHash) -> Result<()> {
            self.publishes.fetch_add(1, Ordering::SeqCst);
            let publish = *self.publish.lock().await;
            match publish {
                Publish::Lands => self.write(root).await,
                Publish::LandsUnapplied => {}
                Publish::DiesBeforeLanding => {
                    *self.in_flight.lock().await = Some(root.clone());
                    self.dying.notify_one();
                    std::future::pending().await
                }
                Publish::DiesAfterLanding => {
                    self.write(root).await;
                    self.dying.notify_one();
                    std::future::pending().await
                }
                Publish::DiesInRevertedBlock => {
                    let before = self.ring.lock().await.clone();
                    let written = self.written.lock().await.len();
                    *self.reverts_at_finality.lock().await = Some((before, written));
                    self.write(root).await;
                    self.dying.notify_one();
                    std::future::pending().await
                }
            }
            Ok(())
        }

        async fn await_head_finality(&self) -> Result<()> {
            self.finality_waits.fetch_add(1, Ordering::SeqCst);
            let revert = self.reverts_at_finality.lock().await.take();
            if let Some((ring, written)) = revert {
                *self.ring.lock().await = ring;
                self.written.lock().await.truncate(written);
            }
            Ok(())
        }

        /// Seconds of patience become milliseconds so the tests run in real time.
        fn recovery_window(&self) -> (Duration, Duration) {
            (Duration::from_millis(200), Duration::from_millis(10))
        }
    }

    fn published(root: &Blake2bHash, record_count: u64, overwritten: Blake2bHash) -> PublishedRoot {
        PublishedRoot {
            root: root.clone(),
            record_count,
            overwritten,
        }
    }

    fn published_roots(state: &AppState) -> Vec<(u64, PublishedRoot)> {
        let txn = state.db.read_transaction();
        txn.cursor(&MerkleRootTable).into_iter_start().collect()
    }

    /// The root over the first `count` stored records.
    fn root_of(state: &AppState, count: usize) -> Blake2bHash {
        record_root(&stored_leaves(state)[..count]).unwrap()
    }

    /// Every proof served for `tx_hash` folds its leaf into the current value of its slot.
    async fn assert_proofs_end_in_their_slot(
        state: &AppState,
        oracle: &FakeOracle,
        tx_hash: [u8; 32],
    ) {
        let ring = oracle.ring.lock().await.clone();
        let api = ApiState::new(state.db.clone());
        let proofs = get_merkle_proof_impl(&api, tx_hash, 0).expect("the record is published");
        assert!(!proofs.is_empty());
        for proof in proofs {
            let (hashes, left) = proof
                .merkle_path
                .iter()
                .map(|node| (node.hash.clone(), node.left))
                .unzip();
            let path = nimiq_utils::merkle::MerklePath::from_sibling_hashes(hashes, left);
            assert_eq!(
                path.compute_root_from_hash(proof.record.leaf.clone()),
                ring.slot(proof.oracle_index)
            );
        }
    }

    /// Each cycle with a new record writes its root at the next index, and records the value the
    /// write overwrote: zero on a slot's first use, then what the slot's previous write left.
    #[tokio::test]
    async fn published_roots_record_their_index_and_the_value_they_overwrote() {
        let chain = Arc::new(Mutex::new(SimChain::new(1_050)));
        for block in [900, 1_000, 1_100] {
            chain.lock().await.add_log(block, burn(block));
        }
        let state = test_state(spawn_mock_node(Arc::clone(&chain)).await);
        let oracle = FakeOracle::new(2);

        let mut cursor = 800;
        for tip in [1_050, 1_150, 1_250] {
            chain.lock().await.tip = tip;
            process_blocks(&state, &oracle, ORACLE, &CHAIN, &mut cursor)
                .await
                .unwrap();
        }

        let roots: Vec<_> = (1..=3).map(|count| root_of(&state, count)).collect();
        assert_eq!(oracle.written().await, roots);
        let zero = Blake2bHash::default();
        assert_eq!(
            published_roots(&state),
            vec![
                (0, published(&roots[0], 1, zero.clone())),
                (1, published(&roots[1], 2, zero.clone())),
                (2, published(&roots[2], 3, ring_write(&zero, &roots[0]))),
            ]
        );

        // Proofs are against the newest root, through the slot index 0 wrote first.
        for block in [900, 1_000, 1_100] {
            assert_proofs_end_in_their_slot(&state, &oracle, tx_hash(block, 0)).await;
        }
        let root = get_merkle_root_impl(&ApiState::new(state.db.clone())).unwrap();
        assert_eq!(root.merkle_root, Some(roots[2].clone()));
        assert_eq!((root.record_count, root.oracle_index), (3, Some(2)));

        // Nothing new: nothing is published again.
        chain.lock().await.tip = 1_350;
        process_blocks(&state, &oracle, ORACLE, &CHAIN, &mut cursor)
            .await
            .unwrap();
        assert_eq!(oracle.publishes(), 3);
    }

    /// An update that returns without having been applied, such as one that failed execution, is
    /// not recorded, and the range is retried.
    #[tokio::test]
    async fn an_update_the_oracle_did_not_apply_is_not_recorded() {
        let chain = Arc::new(Mutex::new(SimChain::new(1_200)));
        chain.lock().await.add_log(900, burn(1));
        let state = test_state(spawn_mock_node(Arc::clone(&chain)).await);
        let oracle = FakeOracle::new(4);
        oracle.set_publish(Publish::LandsUnapplied).await;

        let mut cursor = 800;
        let error = process_blocks(&state, &oracle, ORACLE, &CHAIN, &mut cursor)
            .await
            .expect_err("the root was not written");

        assert!(error.to_string().contains("did not write root"), "{error}");
        assert!(published_roots(&state).is_empty());
        assert_eq!(cursor, 800);
        assert!(read_block_cursor(&state).is_none());
    }

    /// What a killed process leaves behind. On a single-slot oracle, cycle 1 publishes the burn at
    /// 900 at index 0. In cycle 2 the burn at 990 is stored and the process dies with its update,
    /// index 1 in the same slot, in flight: the relay's future is dropped, which is all a SIGKILL
    /// does to it. Returns the surviving database and the oracle, set to land again.
    async fn crash_mid_cycle(publish: Publish) -> (Arc<Mutex<SimChain>>, AppState, FakeOracle) {
        let chain = Arc::new(Mutex::new(SimChain::new(1_050)));
        chain.lock().await.add_log(900, burn(1));
        chain.lock().await.add_log(990, burn(2));
        let state = test_state(spawn_mock_node(Arc::clone(&chain)).await);
        let oracle = FakeOracle::new(1);

        // Cycle 1: the frontier is 922, so only the burn at 900 is confirmed.
        let mut cursor = 800;
        process_blocks(&state, &oracle, ORACLE, &CHAIN, &mut cursor)
            .await
            .unwrap();
        assert_eq!(read_block_cursor(&state), Some(922));
        assert_eq!(published_roots(&state).len(), 1);

        // Cycle 2: the frontier is 1072, the burn at 990 is stored, the update is in flight: crash.
        chain.lock().await.tip = 1_200;
        oracle.set_publish(publish).await;
        let mut cycle = Box::pin(process_blocks(&state, &oracle, ORACLE, &CHAIN, &mut cursor));
        tokio::select! {
            _ = &mut cycle => panic!("the cycle must still be in flight when the process dies"),
            _ = oracle.dying.notified() => {}
        }
        drop(cycle);
        assert_eq!(oracle.publishes(), 2, "the update was submitted");
        assert_eq!(
            stored_records(&state).len(),
            2,
            "the burn was stored before the update"
        );
        assert_eq!(
            read_block_cursor(&state),
            Some(922),
            "the cursor waits for the update"
        );
        assert_eq!(
            published_roots(&state).len(),
            1,
            "the root waits for the update"
        );

        oracle.set_publish(Publish::Lands).await;
        (chain, state, oracle)
    }

    /// What the worker does on start-up: the block after the persisted cursor.
    fn restart_cursor(state: &AppState) -> u64 {
        let (resume, source) = resume_block(read_block_cursor(state), Some(800)).unwrap();
        assert_eq!(source, ResumeSource::PersistedCursor);
        resume
    }

    /// After the restart: both roots written once, the second at index 1 over the value index 0
    /// left in the shared slot, the cursor past the range, and the new burn provable.
    async fn assert_relayed_once(state: &AppState, oracle: &FakeOracle) {
        let roots = [root_of(state, 1), root_of(state, 2)];
        assert_eq!(
            oracle.written().await,
            roots,
            "each root is written exactly once"
        );
        let zero = Blake2bHash::default();
        assert_eq!(
            published_roots(state),
            vec![
                (0, published(&roots[0], 1, zero.clone())),
                (1, published(&roots[1], 2, ring_write(&zero, &roots[0]))),
            ]
        );
        assert_eq!(
            stored_records(state).len(),
            2,
            "re-scanning stores nothing twice"
        );
        assert_eq!(read_block_cursor(state), Some(1_072));
        assert_proofs_end_in_their_slot(state, oracle, tx_hash(990, 0)).await;
    }

    /// D-03: the process dies after storing the burn and before its update reaches the node. The
    /// restart resumes at `cursor + 1`, recognises the burn it already stored, publishes the root
    /// once, and only then records it and moves the cursor.
    #[tokio::test]
    async fn a_crash_after_storing_the_burn_resumes_at_the_cursor_and_relays_it_once() {
        let (_chain, state, oracle) = crash_mid_cycle(Publish::DiesBeforeLanding).await;

        let mut cursor = restart_cursor(&state);
        assert_eq!(
            cursor, 923,
            "resume at the start of the range that was in flight"
        );
        process_blocks(&state, &oracle, ORACLE, &CHAIN, &mut cursor)
            .await
            .expect("re-running the range must succeed");

        assert_eq!(
            oracle.publishes(),
            3,
            "one submission died with the process"
        );
        assert_relayed_once(&state, &oracle).await;
    }

    /// A restart between publish and record: the update landed but the process died awaiting its
    /// finality. The restart finds the root in the oracle under the ring rule and records it,
    /// without writing it a second time.
    #[tokio::test]
    async fn a_restart_between_publish_and_record_does_not_write_the_root_twice() {
        let (_chain, state, oracle) = crash_mid_cycle(Publish::DiesAfterLanding).await;

        let mut cursor = restart_cursor(&state);
        process_blocks(&state, &oracle, ORACLE, &CHAIN, &mut cursor)
            .await
            .expect("re-running the range must succeed");

        assert_eq!(oracle.publishes(), 2, "the restart does not submit again");
        assert_relayed_once(&state, &oracle).await;
    }

    /// The update landed in a micro block that is reverted, and dropped, before a macro block
    /// finalizes it. The restart sees the root at the head but records it only once final; by
    /// then it is gone, so the restart writes it again.
    #[tokio::test]
    async fn a_root_whose_block_is_reverted_before_finality_is_written_again() {
        let (_chain, state, oracle) = crash_mid_cycle(Publish::DiesInRevertedBlock).await;
        assert_eq!(oracle.written().await.len(), 2, "the head shows the update");

        let mut cursor = restart_cursor(&state);
        process_blocks(&state, &oracle, ORACLE, &CHAIN, &mut cursor)
            .await
            .expect("re-running the range must succeed");

        assert!(oracle.finality_waits.load(Ordering::SeqCst) >= 1);
        assert_eq!(
            oracle.publishes(),
            3,
            "the reverted update is submitted again"
        );
        assert_relayed_once(&state, &oracle).await;
    }

    /// The update was still in the mempool at the crash and lands while the restart re-runs the
    /// range. The restart waits for it rather than submit a second copy.
    #[tokio::test]
    async fn an_update_still_in_flight_at_the_crash_is_waited_for_not_resubmitted() {
        let (_chain, state, oracle) = crash_mid_cycle(Publish::DiesBeforeLanding).await;
        let reads = oracle.reads.load(Ordering::SeqCst);
        oracle.land_in_flight_update_on_read(reads + 3);

        let mut cursor = restart_cursor(&state);
        process_blocks(&state, &oracle, ORACLE, &CHAIN, &mut cursor)
            .await
            .expect("re-running the range must succeed");

        assert_eq!(oracle.publishes(), 2, "the in-flight update was waited for");
        assert_relayed_once(&state, &oracle).await;
    }
}
