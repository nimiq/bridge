//! `oracle-verifier` — independent detection for the bridge's oracle trust assumption.
//!
//! Both oracle owners are trusted by design: nothing on either chain stops one from attesting a
//! fabricated root. On the Nimiq side that lets an attacker drain at most the bridge's locked
//! balance; on the EVM side it mints unbacked wNIM without bound. Neither is preventable without a
//! protocol change — but both are *detectable*, because every attested value is recomputable from
//! public chain data.
//!
//! This binary is that detector. It talks only to a Nimiq node and an EVM node — never to the
//! relayer, its database, or its proof API. It re-derives every root ever written to the Nimiq
//! oracle, checks every header the EVM oracle stores against the Nimiq chain, and reports
//! everything it cannot explain. It also checks that every protocol version the EVM oracle knows
//! has a lock parser, and core-rs's header format where the verifier knows its layout, that every
//! lock can still be minted, and
//! invariant I1: every mint pays the lock its leaf names, and wrapped supply never exceeds the NIM
//! the bridge actually holds. Every change of the deployment's configuration or owners alarms
//! until someone has reviewed it (`oracle_verifier.reviewed_evm_configuration_block` and
//! `reviewed_nimiq_configuration_block`). The Nimiq node must be a history node with
//! `index_history`: only the oracle's `Update` and `ChangeOwner` transactions show what was
//! written and who owns it, and a full node drops the transactions of epochs older than its
//! `max_epochs_stored`.
//!
//! Every Nimiq node keeps only the election blocks of epochs older than its `max_epochs_stored`,
//! so a stored checkpoint header of an older epoch is checked only against a node that kept it,
//! and the rest are counted as unchecked: run the verifier every few hours. Locks are proven
//! against their epoch's election block, which every node keeps.
//!
//! It is read-only, holds no keys, and exits non-zero when anything needs a human: 1 when a check
//! found something, 2 when a check could not complete. It can be driven by cron or a supervisor as
//! easily as by `oracle_verifier.watch_interval`. Watching, it never exits: it serves what its
//! rounds found as Prometheus metrics if `oracle_verifier.metrics_port` is set.
//!
//! It is configured by the same file as the relay workers, since it watches the same deployment:
//!
//! ```text
//! oracle-verifier --config config.toml
//! ```

use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    path::PathBuf,
    process::ExitCode,
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};

use anyhow::{anyhow, bail, Context, Result};
use clap::{crate_version, Arg, Command};
use ethers::prelude::*;
use evm_relayer::{
    contracts::{
        lock_leaf, BridgeWiring, EvmBridgeContract, EvmOracleContract, HeaderFormat,
        OwnableContract,
    },
    evm_rpc, load_config,
    nimiq_rpc::{self, BridgeLock, ChainGeometry},
    parse_oracle_verifier_config,
    verifier::{
        check_supply_invariant, is_reviewed, known_versions, lock_parser_gaps, lock_proof_height,
        nonzero, oracle_owner_changes, oracle_writes, reaches_oracle_creation, serve_metrics,
        verify_evm_ring, verify_header_formats, verify_lock_liveness, verify_mint_backing,
        verify_nimiq_oracle, verify_stored_hashes, Check, CheckResult, EntryVerdict, EvmDefect,
        EvmLogScan, EvmLogs, EvmOracleSnapshot, FormatFinding, HeldEntry, LockLeaf, LockVerdict,
        Metrics, MintFinding, NimiqBlocks, NimiqOracleSnapshot, NimiqOwnerChange, ObservedLock,
        ObservedRecord, OracleVersion, ParserGap, PrefixRoots, StoredHeader, Supply, SupplyStatus,
        Warning, OLDEST_KNOWN_VERSION,
    },
    OracleVerifierConfig,
};
use futures::stream::{self, StreamExt, TryStreamExt};
use nimiq_hash::Blake2bHash;
use nimiq_keys::Address as NimiqAddress;
use nimiq_rpc_client::Client as NimiqClient;
use nimiq_transaction::account::htlc_contract::AnyHash;
use tokio::sync::watch;
use tracing::{debug, error, info, warn};

/// Requests kept in flight at once when reading one value per index, height or lock.
const CONCURRENT_READS: usize = 16;

/// Most blocks behind the EVM tip the verifier reads the contracts at: shallow enough that a full
/// node still holds its state.
const STATE_DEPTH: u64 = 64;

/// How far the two chains' clocks may disagree.
const CLOCK_SLACK_SECS: u64 = 30;

/// NIM's decimals. The Nimiq bridge's program reads a burn's amount as luna, so wNIM must have
/// them too.
const NIM_DECIMALS: u8 = 5;

/// What the verifier keeps between watch rounds. Macro blocks are final and a pruned block stays
/// pruned, so each lock's leaf is read once, and each height is looked up once (except a block not
/// found at or above the first checkpoint the node keeps, which is asked again). A block's logs are
/// read once, and a record-tree root is computed once per block, unless a reorg changes them.
#[derive(Default)]
struct Caches {
    /// The Nimiq block hash at each stored height looked up, or `None` below the first checkpoint
    /// the node keeps.
    blocks: NimiqBlocks,
    /// Each lock's history-tree leaf, by its transaction hash.
    leaves: HashMap<Blake2bHash, Blake2bHash>,
    /// The roots of the forwarded records of whole blocks.
    prefix_roots: PrefixRoots,
    /// Every log read, up to the block the round was pinned at.
    logs: EvmLogScan,
    /// Who controlled the deployment when the round before read it.
    control: Option<Control>,
}

/// How a check ended: what it found, and the error, if any, that kept it from evaluating
/// everything.
#[derive(Debug, Default)]
struct Outcome {
    /// How many things it found that need a human.
    findings: u64,
    /// How many things it evaluated but could not judge.
    unverified: u64,
    /// How many warnings it gave, of each kind it looks for.
    warnings: Vec<(Warning, u64)>,
    /// What kept it from evaluating everything.
    error: Option<anyhow::Error>,
}

impl Outcome {
    /// Nothing it evaluated needs a human.
    fn is_clean(&self) -> bool {
        self.findings == 0
    }
}

impl From<Result<Outcome>> for Outcome {
    fn from(result: Result<Outcome>) -> Self {
        result.unwrap_or_else(|error| Self {
            error: Some(error),
            ..Self::default()
        })
    }
}

/// What one round found.
#[derive(Default)]
struct Round {
    /// A check found something that needs a human.
    alarm: bool,
    /// A check could not complete.
    failed: bool,
    /// How each check that ran ended, for the metrics.
    checks: BTreeMap<Check, CheckResult>,
    /// How many warnings of each kind were given, where what they are judged by was read, for the
    /// metrics.
    warnings: BTreeMap<Warning, u64>,
    /// The supply, if it could be read, for the metrics.
    supply: Option<Supply>,
}

impl Round {
    /// Records how `check` ended.
    fn record(&mut self, check: Check, outcome: impl Into<Outcome>) {
        self.record_given(check, true, outcome);
    }

    /// Records how `check` ended, given whether it was `shown_all` it judges. One that was not may
    /// have missed what it alarmed on before, so to the metrics it is not complete.
    fn record_given(&mut self, check: Check, shown_all: bool, outcome: impl Into<Outcome>) {
        let outcome = outcome.into();
        self.alarm |= !outcome.is_clean();
        let result = CheckResult {
            findings: outcome.findings,
            unverified: outcome.unverified,
            complete: shown_all && outcome.error.is_none(),
        };
        self.checks.insert(check, result);
        self.warnings.extend(outcome.warnings);
        if let Some(error) = outcome.error {
            self.fail(check.name(), &error);
        }
    }

    /// Records the error that kept the check or the read named `step` from completing.
    fn fail(&mut self, step: &str, error: &anyhow::Error) {
        error!(
            check = step,
            error = format!("{error:#}"),
            "A check could not complete"
        );
        self.failed = true;
    }

    /// Records the error the step named `step` failed on, and gives back what it read.
    fn read<T>(&mut self, step: &str, result: Result<T>) -> Option<T> {
        result.map_err(|error| self.fail(step, &error)).ok()
    }

    /// The process's exit code: 1 when a check found something, otherwise 2 when one could not
    /// complete. An alarm outranks a check that could not complete; an unreachable node is an
    /// operational problem, not evidence of fraud.
    fn exit_code(&self) -> u8 {
        if self.alarm {
            1
        } else if self.failed {
            2
        } else {
            0
        }
    }
}

// =================================================================================================
// EVM
// =================================================================================================

/// The block the contracts are read at: at most `STATE_DEPTH` below `tip`, and no deeper than
/// `final_block`, the block the EVM node tags finalized. Blocks that deep are final to the relayer
/// already, and the shallower the block, the newer the headers and mints a round checks.
fn read_block(tip: u64, final_block: u64) -> u64 {
    tip.saturating_sub(STATE_DEPTH).max(final_block)
}

/// An EVM block a round reads at.
#[derive(Clone, Copy)]
struct Pinned {
    /// Its number.
    number: u64,
    /// Its hash, which every call made at it names, so a reorg cannot swap the block under them.
    hash: H256,
    /// Its timestamp, in seconds.
    timestamp: u64,
}

impl Pinned {
    /// The block, by hash, for the calls made at it.
    fn id(&self) -> BlockId {
        BlockId::Hash(self.hash)
    }
}

/// The EVM block `number`, or the tip for `BlockNumber::Latest`.
async fn evm_block(provider: &Provider<Http>, number: BlockNumber) -> Result<Pinned> {
    let block = provider
        .get_block(number)
        .await
        .with_context(|| format!("failed to read EVM block {number:?}"))?
        .ok_or_else(|| anyhow!("the EVM node has no block {number:?}"))?;
    Ok(Pinned {
        number: block
            .number
            .ok_or_else(|| anyhow!("the EVM node gives block {number:?} no number"))?
            .as_u64(),
        hash: block
            .hash
            .ok_or_else(|| anyhow!("the EVM node gives block {number:?} no hash"))?,
        timestamp: block.timestamp.as_u64(),
    })
}

/// Picks the block the round reads the contracts at (`read_block`), and gives it with the tip and
/// the finalized block it was picked from.
async fn pin_block(provider: &Provider<Http>) -> Result<(Pinned, u64, u64)> {
    let tip = evm_block(provider, BlockNumber::Latest).await?.number;
    let final_block = evm_rpc::final_block(provider, tip).await?;
    let number = read_block(tip, final_block);
    let pinned = evm_block(provider, BlockNumber::Number(number.into())).await?;
    Ok((pinned, tip, final_block))
}

/// How the bridge is wired, at the pinned block.
struct Wiring {
    /// The EVM chain's id, which a lock's payload must name.
    chain_id: u64,
    /// The bridge's oracle, Nimiq bridge and Nimiq network.
    bridge: BridgeWiring,
    /// The decimals of the bridge's wNIM.
    decimals: u8,
    /// The protocol versions the oracle knows, with its header format and the bridge's lock parser
    /// for each.
    versions: Vec<OracleVersion>,
}

/// Who owns a two-step-owned contract.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Owners {
    /// The contract's owner, or `None` once the bridge's owner renounced it.
    owner: Option<Address>,
    /// The account the owner nominated, which can take the contract over at any time, if any.
    nominee: Option<Address>,
}

/// Who controls the deployment at the pinned block: each EVM contract's owners, and the lock
/// parser of each protocol version the oracle knows.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Control {
    /// The bridge's owners.
    bridge: Owners,
    /// The EVM oracle's owners.
    oracle: Owners,
    /// Each protocol version the oracle knows, with the bridge's lock parser for it, if any.
    lock_parsers: Vec<(u16, Option<Address>)>,
}

impl Wiring {
    /// Who controls the deployment, given the owners of the bridge and of the EVM oracle.
    fn control(&self, (bridge, oracle): (Owners, Owners)) -> Control {
        Control {
            bridge,
            oracle,
            lock_parsers: self
                .versions
                .iter()
                .map(|version| (version.version, version.lock_parser))
                .collect(),
        }
    }
}

/// A two-step-owned contract's owners at block `at`.
async fn owners(
    provider: &Arc<Provider<Http>>,
    contract: Address,
    name: &str,
    at: BlockId,
) -> Result<Owners> {
    let ownable = OwnableContract::new(contract, Arc::clone(provider));
    let owner = ownable
        .owner()
        .block(at)
        .call()
        .await
        .with_context(|| format!("failed to read the {name}'s owner"))?;
    let pending = ownable
        .pending_owner()
        .block(at)
        .call()
        .await
        .with_context(|| format!("failed to read the {name}'s pending owner"))?;
    Ok(Owners {
        owner: nonzero(owner),
        nominee: nonzero(pending),
    })
}

/// The owners of the bridge and of the EVM oracle, by the pinned block's hash. They are read apart
/// from the wiring, which the checks need, since only the report of who controls the deployment
/// uses them.
async fn read_owners(
    provider: &Arc<Provider<Http>>,
    config: &OracleVerifierConfig,
    at: BlockId,
) -> Result<(Owners, Owners)> {
    Ok((
        owners(provider, config.evm_bridge_address, "bridge", at).await?,
        owners(provider, config.evm_oracle_address, "EVM oracle", at).await?,
    ))
}

/// Reads the wiring by the pinned block's hash, before any log is scanned: a node that is not an
/// archive keeps the state of recent blocks only.
async fn read_wiring(
    provider: &Arc<Provider<Http>>,
    config: &OracleVerifierConfig,
    at: BlockId,
) -> Result<Wiring> {
    let chain_id = provider
        .get_chainid()
        .await
        .context("failed to read the EVM chain id")?
        .as_u64();
    let oracle = EvmOracleContract::new(config.evm_oracle_address, Arc::clone(provider));
    let bridge = EvmBridgeContract::new(config.evm_bridge_address, Arc::clone(provider));
    let wiring = BridgeWiring::read(&bridge, at).await?;
    let decimals = bridge
        .decimals()
        .block(at)
        .call()
        .await
        .context("failed to read the decimals of the bridge's wNIM")?;
    let versions = fetch_oracle_versions(&oracle, &bridge, at).await?;
    Ok(Wiring {
        chain_id,
        bridge: wiring,
        decimals,
        versions,
    })
}

/// The EVM oracle at the pinned block: the slots it holds, and the chain it stores headers of.
struct OracleState {
    /// Its shape and the slots it holds.
    snapshot: EvmOracleSnapshot,
    /// The chain it checks headers against.
    chain: OracleChain,
}

/// The Nimiq chain an EVM oracle stores headers of, and how far apart.
#[derive(Debug, Clone, Copy)]
struct OracleChain {
    network_id: u8,
    blocks_per_epoch: u32,
    header_interval: u32,
}

/// Reads the oracle's shape, the chain it checks headers against and every slot it holds, at block
/// `at`.
async fn fetch_oracle_state(
    provider: &Arc<Provider<Http>>,
    config: &OracleVerifierConfig,
    at: BlockId,
) -> Result<OracleState> {
    let oracle = EvmOracleContract::new(config.evm_oracle_address, Arc::clone(provider));
    let anchor_height = oracle
        .anchor_height()
        .block(at)
        .call()
        .await
        .context("failed to read the EVM oracle's anchorHeight")?;
    let header_interval = oracle
        .header_interval()
        .block(at)
        .call()
        .await
        .context("failed to read the EVM oracle's headerInterval")?;
    let network_id = oracle
        .network_id()
        .block(at)
        .call()
        .await
        .context("failed to read the EVM oracle's networkId")?;
    let blocks_per_epoch = oracle
        .blocks_per_epoch()
        .block(at)
        .call()
        .await
        .context("failed to read the EVM oracle's blocksPerEpoch")?;
    let next_index = oracle
        .next_index()
        .block(at)
        .call()
        .await
        .context("failed to read the EVM oracle's nextIndex")?
        .as_u64();
    let window_size = oracle
        .window_size()
        .block(at)
        .call()
        .await
        .context("failed to read the EVM oracle's windowSize")?
        .as_u64();

    let oracle = &oracle;
    let held = stream::iter(next_index.saturating_sub(window_size)..next_index)
        .map(|index| async move {
            let (height, value) = oracle
                .get_entry(U256::from(index))
                .block(at)
                .call()
                .await
                .with_context(|| format!("failed to read EVM oracle entry {index}"))?;
            anyhow::Ok(HeldEntry {
                index,
                height,
                value: Blake2bHash::from(value),
            })
        })
        .buffered(CONCURRENT_READS)
        .try_collect()
        .await?;

    Ok(OracleState {
        snapshot: EvmOracleSnapshot {
            anchor_height,
            header_interval,
            next_index,
            window_size,
            held,
        },
        chain: OracleChain {
            network_id,
            blocks_per_epoch,
            header_interval,
        },
    })
}

/// The oracle's header format for `version`, or `None` if it has none: its view reverts then.
async fn header_format(
    oracle: &EvmOracleContract<Provider<Http>>,
    version: u16,
    at: BlockId,
) -> Result<Option<HeaderFormat>> {
    match oracle.header_format(version).block(at).call().await {
        Ok(format) => Ok(Some(format.into())),
        Err(error) if error.is_revert() => Ok(None),
        Err(error) => Err(error).with_context(|| {
            format!("failed to read the EVM oracle's header format for version {version}")
        }),
    }
}

/// Every protocol version the oracle has a header format for, with that format, and whether the
/// bridge can read its locks.
///
/// The oracle has the format of every version from the anchor's to its latest, since it stores no
/// header without one, and may have the next version's, set ahead of its activation.
async fn fetch_oracle_versions(
    oracle: &EvmOracleContract<Provider<Http>>,
    bridge: &EvmBridgeContract<Provider<Http>>,
    at: BlockId,
) -> Result<Vec<OracleVersion>> {
    let latest = oracle
        .latest_version()
        .block(at)
        .call()
        .await
        .context("failed to read the EVM oracle's latestVersion")?;
    let mut formats = HashMap::new();
    let mut version = Some(latest);
    while let Some(known) = version {
        let Some(format) = header_format(oracle, known, at).await? else {
            break;
        };
        formats.insert(known, format);
        version = known.checked_sub(1);
    }
    let Some(&anchor_version) = formats.keys().min() else {
        bail!("the EVM oracle has no header format for its latest version {latest}");
    };
    let next = match latest.checked_add(1) {
        Some(next) => header_format(oracle, next, at)
            .await?
            .map(|format| (next, format)),
        None => None,
    };
    let has_next_format = next.is_some();
    formats.extend(next);

    let mut versions = Vec::new();
    for (version, active) in known_versions(anchor_version, latest, has_next_format) {
        let parser = bridge
            .lock_parsers(version)
            .block(at)
            .call()
            .await
            .with_context(|| format!("failed to read the bridge's lock parser for {version}"))?;
        versions.push(OracleVersion {
            version,
            active,
            format: formats
                .remove(&version)
                .expect("the format of every known version was read"),
            lock_parser: nonzero(parser),
        });
    }
    Ok(versions)
}

// =================================================================================================
// Nimiq
// =================================================================================================

/// The Nimiq oracle, as the node shows it.
struct NimiqOracle {
    /// Its slots and the index of the newest write.
    snapshot: NimiqOracleSnapshot,
    /// Every value written to it, oldest first, from its `Update` transactions.
    written: Vec<AnyHash>,
    /// Every change of its owner, oldest first, from its `ChangeOwner` transactions.
    owner_changes: Vec<NimiqOwnerChange>,
    /// The history goes back to the oracle's creation, so no older change of its owner is missing.
    reaches_creation: bool,
}

/// The Nimiq oracle's slots, and what its history shows. The history is read after the slots, so
/// it holds at least every write they reflect.
async fn read_nimiq_oracle(nimiq: &NimiqClient, oracle: &NimiqAddress) -> Result<NimiqOracle> {
    let snapshot = nimiq_rpc::oracle_snapshot(nimiq, oracle).await?;
    let mut history = nimiq_rpc::account_history(nimiq, oracle, Some)
        .await
        .with_context(|| {
            format!("failed to read the history of the Nimiq oracle {oracle}; the node needs index_history")
        })?;
    // The node lists the newest first.
    history.reverse();
    let unreadable = "unreadable Nimiq oracle transaction";
    Ok(NimiqOracle {
        snapshot,
        written: oracle_writes(oracle, &history).context(unreadable)?,
        owner_changes: oracle_owner_changes(oracle, &history).context(unreadable)?,
        reaches_creation: reaches_oracle_creation(oracle, &history),
    })
}

/// Fails unless the Nimiq node has consensus: until it does, its head is not the chain's.
async fn require_consensus(nimiq: &NimiqClient) -> Result<()> {
    if !nimiq_rpc::consensus_established(nimiq).await? {
        bail!("the Nimiq node has no consensus");
    }
    Ok(())
}

/// The Nimiq node's newest final block, the last macro block at or before its head, if the node
/// has consensus.
async fn final_block(nimiq: &NimiqClient) -> Result<u32> {
    require_consensus(nimiq).await?;
    let geometry = nimiq_rpc::chain_geometry(nimiq).await?;
    Ok(geometry.macro_at_or_before(nimiq_rpc::head_height(nimiq).await?))
}

/// Whether a Nimiq node whose head carries `head_millis` is current with the EVM block whose
/// timestamp is `evm_secs`. Every header the oracle stored by that block was produced before it,
/// so a node whose head is at least as recent holds all of them.
fn node_is_current(head_millis: u64, evm_secs: u64) -> bool {
    head_millis / 1_000 + CLOCK_SLACK_SECS >= evm_secs
}

/// The Nimiq node's head height, if the node has consensus and is current with EVM block `evm`: a
/// node behind would make honest headers and balances look fabricated.
async fn current_head(nimiq: &NimiqClient, evm: &Pinned) -> Result<u32> {
    require_consensus(nimiq).await?;
    let (head, head_millis) = nimiq_rpc::head_block(nimiq).await?;
    if !node_is_current(head_millis, evm.timestamp) {
        bail!(
            "the Nimiq node's head {head} is older than EVM block {}: the node is behind",
            evm.number
        );
    }
    Ok(head)
}

/// The Nimiq node, as far as finding the checkpoints it pruned takes.
trait BlockLookup {
    /// Whether the node holds the block at `height`.
    async fn holds(&self, height: u32) -> Result<bool>;
}

impl BlockLookup for NimiqClient {
    async fn holds(&self, height: u32) -> Result<bool> {
        Ok(nimiq_rpc::block_hash(self, height).await?.is_some())
    }
}

/// The first checkpoint height, from `from` up to `newest`, whose block the node holds, or one
/// past `newest` if it holds none. A node holds the checkpoints from some height on, where it
/// started or where its pruning stops, so a binary search over the batches, stepping over election
/// blocks, finds it.
async fn first_kept_checkpoint(
    nimiq: &impl BlockLookup,
    geometry: &ChainGeometry,
    from: u32,
    newest: u32,
) -> Result<u32> {
    // The batch's macro block, or the next batch's where that one is an election block.
    let checkpoint = |batch: u32| {
        let height = geometry.macro_block_of(batch);
        if geometry.is_election_block(height) {
            geometry.macro_block_of(batch + 1)
        } else {
            height
        }
    };
    let mut low = geometry.batch_at(from);
    let mut high = geometry.batch_at(geometry.macro_at_or_before(newest));
    if geometry.is_election_block(geometry.macro_block_of(high)) {
        high = high.saturating_sub(1);
    }
    if low > high || !nimiq.holds(checkpoint(high)).await? {
        return Ok(newest + 1);
    }
    while low < high {
        let middle = low + (high - low) / 2;
        if nimiq.holds(checkpoint(middle)).await? {
            high = middle;
        } else {
            low = middle + 1;
        }
    }
    Ok(checkpoint(low))
}

/// The first kept checkpoint from the lowest of `heights` on, which their lookup is judged by.
/// Only checkpoints are pruned, so where every height is an election block, as with an oracle of
/// election blocks, there is nothing to search for: one past `newest`, as an election block the
/// node lacks it never had.
async fn first_kept_for(
    nimiq: &impl BlockLookup,
    geometry: &ChainGeometry,
    heights: &BTreeSet<u32>,
    newest: u32,
) -> Result<u32> {
    match heights.first() {
        Some(&lowest) if !heights.iter().all(|&h| geometry.is_election_block(h)) => {
            first_kept_checkpoint(nimiq, geometry, lowest, newest).await
        }
        _ => Ok(newest + 1),
    }
}

/// Whether the block at `height` is taken as pruned without asking the node: a checkpoint below
/// `first_kept`. Election blocks are never pruned.
fn presumed_pruned(geometry: &ChainGeometry, height: u32, first_kept: u32) -> bool {
    !geometry.is_election_block(height) && height < first_kept
}

/// Looks up the Nimiq block hash at every stored height up to `newest` that `known` lacks, keeping
/// what it found even when a lookup fails. The checkpoints the node has pruned are recorded as
/// pruned without asking.
///
/// A node answers "Block not found" alike for a pruned checkpoint and for a height it never had,
/// so only the heights it keeps tell them apart. Asking every height by number, with no search,
/// would give the same answers, but at one request per stored header each time the process
/// starts, about 525,000 per year of mainnet history; the search costs a few dozen. A block not
/// found at or above the first kept checkpoint is not kept, so the next round asks again.
async fn fetch_block_hashes(
    nimiq: &NimiqClient,
    geometry: &ChainGeometry,
    headers: &[StoredHeader],
    newest: u32,
    known: &mut NimiqBlocks,
) -> Result<()> {
    let unknown: BTreeSet<u32> = headers
        .iter()
        .map(|header| header.height)
        .filter(|height| *height <= newest && !known.contains_key(height))
        .collect();
    if unknown.is_empty() {
        return Ok(());
    }
    let first_kept = first_kept_for(nimiq, geometry, &unknown, newest).await?;

    let mut wanted = Vec::new();
    for height in unknown {
        if presumed_pruned(geometry, height, first_kept) {
            known.insert(height, None);
        } else {
            wanted.push(height);
        }
    }
    let fetched: Vec<_> = stream::iter(wanted)
        .map(|height| async move { (height, nimiq_rpc::block_hash(nimiq, height).await) })
        .buffer_unordered(CONCURRENT_READS)
        .collect()
        .await;
    let mut failure = None;
    for (height, result) in fetched {
        match result {
            Ok(Some(hash)) => {
                known.insert(height, Some(hash));
            }
            // An election block below the first kept checkpoint that the node lacks, it never had:
            // a node that synced from a later election skips them.
            Ok(None) if height < first_kept => {
                known.insert(height, None);
            }
            Ok(None) => {}
            Err(error) => {
                failure.get_or_insert(error);
            }
        }
    }
    failure.map_or(Ok(()), Err)
}

/// The bridge's locks as the node shows them.
struct ObservedLocks {
    /// Every lock whose proof could be read, with its leaf when the node can prove it.
    locks: Vec<ObservedLock>,
    /// The node's history goes back to the bridge's creation, so no older lock is missing.
    reaches_creation: bool,
    /// The first error a lock's proof met: the locks it met it on are left out.
    failure: Option<anyhow::Error>,
}

/// Every lock on the bridge account for the configured EVM bridge, with its history-tree leaf when
/// the node can prove it. Every leaf read is kept in `leaves`.
async fn observe_locks(
    nimiq: &NimiqClient,
    config: &OracleVerifierConfig,
    evm_chain_id: u64,
    leaves: &mut HashMap<Blake2bHash, Blake2bHash>,
) -> Result<ObservedLocks> {
    let geometry = nimiq_rpc::chain_geometry(nimiq).await?;
    let head = nimiq_rpc::head_height(nimiq).await?;
    let history = nimiq_rpc::bridge_locks(
        nimiq,
        &config.nimiq_bridge_address,
        evm_chain_id,
        &config.evm_bridge_address.0,
    )
    .await?;

    let observed: Vec<Result<(BridgeLock, LockLeaf)>> = stream::iter(history.locks)
        .map(|lock| {
            let known = leaves.get(&lock.hash).cloned();
            async move {
                let leaf = match (known, lock_proof_height(&geometry, lock.block_number, head)) {
                    (Some(leaf), _) => LockLeaf::Known(leaf),
                    (None, None) => LockLeaf::NotFinal,
                    (None, Some(at)) => {
                        match nimiq_rpc::historic_transaction(nimiq, &lock.hash, at).await? {
                            Some(historic) => LockLeaf::Known(lock_leaf(&historic)),
                            None => LockLeaf::Unavailable,
                        }
                    }
                };
                anyhow::Ok((lock, leaf))
            }
        })
        .buffered(CONCURRENT_READS)
        .collect()
        .await;

    let mut locks = Vec::with_capacity(observed.len());
    let mut failure = None;
    for result in observed {
        match result {
            Ok((lock, leaf)) => {
                if let LockLeaf::Known(known) = &leaf {
                    leaves.insert(lock.hash.clone(), known.clone());
                }
                locks.push(ObservedLock {
                    tx_hash: lock.hash.to_string(),
                    block_number: lock.block_number,
                    nonce: lock.nonce,
                    destination: lock.destination,
                    value_luna: lock.value_luna,
                    leaf,
                });
            }
            Err(error) => {
                failure.get_or_insert(error);
            }
        }
    }
    Ok(ObservedLocks {
        locks,
        reaches_creation: history.reaches_creation,
        failure,
    })
}

// =================================================================================================
// The checks
// =================================================================================================

/// Every root written to the Nimiq oracle, re-derived from the forwarded records. A finding at an
/// index in `reviewed` is reported but does not alarm.
fn check_nimiq_oracle(
    snapshot: &NimiqOracleSnapshot,
    written: &[AnyHash],
    records: &[ObservedRecord],
    roots: &mut PrefixRoots,
    reviewed: &BTreeSet<u64>,
) -> Result<Outcome> {
    info!(
        observed_records = records.len(),
        oracle_writes = snapshot.write_count(),
        "Re-deriving Nimiq oracle roots from EVM logs"
    );
    roots.update(records);

    // An incomplete history is the node's failure, not the oracle's: the check cannot complete.
    let report = verify_nimiq_oracle(snapshot, written, roots)?;
    if report.diverging_slots.is_empty() {
        info!("Nimiq oracle updates replay to its slots");
    } else {
        error!(
            slots = ?report.diverging_slots,
            "ALARM: the Nimiq oracle's updates do not replay to these slots, which commit to \
             values this observer never checked"
        );
    }
    let (mut shrunk, mut reviewed_findings) = (0, 0);
    for verdict in &report.verdicts {
        if verdict.is_alarm() && reviewed.contains(&verdict.index()) {
            warn!(?verdict, "Reviewed Nimiq oracle finding, not alarming");
            reviewed_findings += 1;
            continue;
        }
        match verdict {
            EntryVerdict::Verified {
                index,
                records_covered,
            } => info!(index, records_covered, "Nimiq oracle root reproduced"),
            EntryVerdict::Shrunk {
                index,
                records_covered,
                earlier,
            } => {
                warn!(
                    index,
                    records_covered,
                    earlier,
                    "This root covers fewer records than an earlier one: a second relayer with the \
                     same key wrote it, or a relayer lost records. Every record it covers is real, \
                     so it is no alarm, but a deployment runs one relayer."
                );
                shrunk += 1;
            }
            EntryVerdict::Unexplained { index } => error!(
                index,
                "ALARM: no run of whole blocks of the observed records reproduces this attested \
                 root. Either it was fabricated, this observer is missing records, or the relayer \
                 committed to an order other than the source chain's, or to part of a block."
            ),
        }
    }
    Ok(Outcome {
        findings: report.findings(reviewed) as u64,
        warnings: vec![
            (Warning::ShrunkRoot, shrunk),
            (Warning::ReviewedFinding, reviewed_findings),
        ],
        ..Outcome::default()
    })
}

/// Reads both sides of invariant I1: the wrapped supply and the NIM the bridge holds.
///
/// The supply is read at the EVM tip, and the bridge's balance right after, once the Nimiq node is
/// current with that block. A node behind it would miss locks already minted against it, and a
/// supply read at an older block would still count burns released since.
async fn read_supply(
    provider: &Arc<Provider<Http>>,
    nimiq: &NimiqClient,
    config: &OracleVerifierConfig,
) -> Result<Supply> {
    let at = evm_block(provider, BlockNumber::Latest).await?;
    let total_supply = EvmBridgeContract::new(config.evm_bridge_address, Arc::clone(provider))
        .total_supply()
        .block(at.id())
        .call()
        .await
        .context("failed to read wNIM totalSupply")?;
    current_head(nimiq, &at).await?;
    let bridge_balance_luna =
        nimiq_rpc::account_balance_luna(nimiq, &config.nimiq_bridge_address).await?;

    let wrapped_luna = u128::try_from(total_supply)
        .map_err(|_| anyhow!("wNIM totalSupply exceeds u128; that is itself an alarm"))?;
    Ok(Supply {
        wrapped_luna,
        bridge_balance_luna,
    })
}

/// Invariant I1: the wrapped supply is backed by the NIM the bridge holds.
fn check_supply(supply: Supply) -> Outcome {
    let bridge_balance = supply.bridge_balance_luna;
    let findings = match check_supply_invariant(supply.wrapped_luna, bridge_balance) {
        SupplyStatus::Backed {
            supply_luna,
            headroom_luna,
        } => {
            info!(
                supply_luna,
                bridge_balance, headroom_luna, "Wrapped supply is fully backed (I1 holds)"
            );
            0
        }
        status => {
            error!(
                ?status,
                bridge_balance, "ALARM: wrapped-supply invariant I1 violated"
            );
            1
        }
    };
    Outcome {
        findings,
        ..Outcome::default()
    }
}

/// The bridge mints against the verified oracle, the locks of the verified Nimiq bridge, and, when
/// the Nimiq node's network is known, of that network. Its wNIM has NIM's decimals.
fn check_bridge_wiring(
    config: &OracleVerifierConfig,
    wiring: &Wiring,
    node_network_id: Option<u8>,
) -> Outcome {
    let mut findings = 0;
    if wiring.bridge.oracle != config.evm_oracle_address {
        error!(
            bridge_oracle = %wiring.bridge.oracle,
            verified_oracle = %config.evm_oracle_address,
            "ALARM: the bridge mints against an oracle other than the one verified here"
        );
        findings += 1;
    }
    if wiring.bridge.nimiq_bridge != config.nimiq_bridge_address {
        error!(
            bridge_nimiq_bridge = %wiring.bridge.nimiq_bridge,
            verified_nimiq_bridge = %config.nimiq_bridge_address,
            "ALARM: the bridge mints the locks of a Nimiq bridge other than the one verified here"
        );
        findings += 1;
    }
    if let Some(node_network_id) = node_network_id {
        if wiring.bridge.nimiq_network_id != node_network_id {
            error!(
                bridge_network_id = wiring.bridge.nimiq_network_id,
                node_network_id,
                "ALARM: the bridge mints the locks of a Nimiq network other than the node's"
            );
            findings += 1;
        }
    }
    if wiring.decimals != NIM_DECIMALS {
        error!(
            decimals = wiring.decimals,
            "ALARM: the bridge's wNIM does not have NIM's {NIM_DECIMALS} decimals, so the Nimiq \
             bridge misreads every burn's amount"
        );
        findings += 1;
    }
    Outcome {
        findings,
        ..Outcome::default()
    }
}

/// The oracle's slots are its `Submitted` logs folded by the ring rule. Needs only the EVM chain.
fn check_ring(state: &OracleState, logs: &EvmLogs) -> Outcome {
    let defects = verify_evm_ring(&state.snapshot, &logs.headers);
    for defect in &defects {
        error!(
            ?defect,
            "ALARM: the EVM oracle's logs and state disagree: this observer missed logs (check \
             oracle_verifier.burns_from_block), or the contract is not an EvmOracle"
        );
    }
    Outcome {
        findings: defects.len() as u64,
        ..Outcome::default()
    }
}

/// The oracle stores headers of the Nimiq node's chain, and every header it stores is a Nimiq
/// block. What the hashes looked up show is reported even when another lookup failed.
async fn check_stored_hashes(
    nimiq: &NimiqClient,
    state: &OracleState,
    logs: &EvmLogs,
    head: u32,
    blocks: &mut NimiqBlocks,
) -> Outcome {
    let geometry = match chain_of(nimiq, state).await {
        Ok(Some(geometry)) => geometry,
        // No header it stores is compared then.
        Ok(None) => {
            return Outcome {
                findings: 1,
                unverified: state.snapshot.next_index,
                ..Outcome::default()
            }
        }
        Err(error) => return Err(error).into(),
    };
    let newest = geometry.macro_at_or_before(head);
    let lookup = fetch_block_hashes(nimiq, &geometry, &logs.headers, newest, blocks).await;
    Outcome {
        error: lookup.err(),
        ..compare_stored_hashes(
            &state.snapshot,
            &logs.headers,
            blocks,
            newest,
            geometry.blocks_per_batch,
        )
    }
}

/// Every header the oracle stores, up to the Nimiq node's `newest` macro block, is the Nimiq block
/// in `blocks` at its height. One whose block the node no longer holds is not judged.
fn compare_stored_hashes(
    snapshot: &EvmOracleSnapshot,
    headers: &[StoredHeader],
    blocks: &NimiqBlocks,
    newest: u32,
    blocks_per_batch: u32,
) -> Outcome {
    let report = verify_stored_hashes(snapshot, headers, blocks, newest, blocks_per_batch);
    for defect in &report.defects {
        match defect {
            EvmDefect::AheadOfChain { .. } => error!(
                ?defect,
                "ALARM: the EVM oracle stores a header past the Nimiq node's newest macro block: \
                 a fabricated header, or this node is behind the chain"
            ),
            _ => error!(
                ?defect,
                "ALARM: the EVM oracle stores a header that is no Nimiq block. A lock that never \
                 happened can be minted against it."
            ),
        }
    }
    info!(
        stored_headers = snapshot.next_index,
        checked = report.hashes_checked,
        unchecked = report.hashes_unchecked,
        "Compared the EVM oracle's stored headers with the Nimiq chain"
    );
    if report.hashes_unchecked > 0 {
        info!(
            unchecked = report.hashes_unchecked,
            "Some stored headers are not compared: the Nimiq node no longer holds their blocks. A \
             node with a larger max_epochs_stored compares more."
        );
    }
    Outcome {
        findings: report.defects.len() as u64,
        unverified: report.hashes_unchecked as u64,
        ..Outcome::default()
    }
}

/// The Nimiq node's chain, if the oracle stores headers of it, at macro heights that include
/// every election block: `Ok(None)` after raising the alarm that it does not.
async fn chain_of(nimiq: &NimiqClient, state: &OracleState) -> Result<Option<ChainGeometry>> {
    let geometry = nimiq_rpc::chain_geometry(nimiq).await?;
    let network_id = nimiq_rpc::network_id(nimiq).await?;
    let oracle = state.chain;
    let headers = geometry.stored_headers(oracle.blocks_per_epoch, oracle.header_interval);
    if oracle.network_id != network_id || headers.is_none() {
        error!(
            ?oracle,
            node_network_id = network_id,
            node_blocks_per_epoch = geometry.blocks_per_epoch,
            node_blocks_per_batch = geometry.blocks_per_batch,
            "ALARM: the EVM oracle stores headers of another chain than the Nimiq node's \
             (another network ID or epoch length, or a header interval that is no whole number \
             of batches dividing the epoch), so its headers are not compared"
        );
        return Ok(None);
    }
    Ok(Some(geometry))
}

/// Every protocol version the oracle knows has a lock parser.
fn check_lock_parsers(versions: &[OracleVersion]) -> Outcome {
    let (mut findings, mut upcoming) = (0, 0);
    for gap in lock_parser_gaps(versions) {
        match gap {
            ParserGap::Active { version } => {
                error!(
                    version,
                    "ALARM: the EVM oracle accepts headers of a protocol version the bridge has no \
                     lock parser for: its locks cannot mint until one is set"
                );
                findings += 1;
            }
            ParserGap::Upcoming { version } => {
                warn!(
                    version,
                    "The EVM oracle has the header format of a version that has not activated yet, \
                     but the bridge has no lock parser for it: set one before it activates"
                );
                upcoming += 1;
            }
        }
    }
    Outcome {
        findings,
        warnings: vec![(Warning::UpcomingLockParser, upcoming)],
        ..Outcome::default()
    }
}

/// Every header format the oracle has, of a version this verifier knows, is core-rs's layout of
/// that version. The format of any other version is reported, not checked.
fn check_header_formats(versions: &[OracleVersion]) -> Outcome {
    let findings = verify_header_formats(versions);
    for finding in &findings {
        match finding {
            FormatFinding::Wrong {
                version,
                oracle,
                core,
            } => error!(
                version,
                ?oracle,
                ?core,
                "ALARM: the EVM oracle's header format for this version is not core-rs's layout: \
                 the oracle refuses the version's headers or checks other bytes, or no lock of \
                 the version mints"
            ),
            FormatFinding::Unknown { version } if *version < OLDEST_KNOWN_VERSION => warn!(
                version,
                oldest_supported = OLDEST_KNOWN_VERSION,
                "The EVM oracle has the header format of a version older than the bridge \
                 supports, so the format is not checked"
            ),
            FormatFinding::Unknown { version } => warn!(
                version,
                "The EVM oracle has the header format of a version newer than this verifier \
                 knows, so the format is not checked"
            ),
        }
    }
    let wrong = findings.iter().filter(|finding| finding.is_alarm()).count();
    Outcome {
        findings: wrong as u64,
        unverified: (findings.len() - wrong) as u64,
        ..Outcome::default()
    }
}

/// Reports who controls the deployment, and what changed since the round before. What alarms is
/// the change's log, whenever it happened: a change undone between two rounds shows only there.
/// Gives how many contracts have an account nominated to take them over.
fn report_control(previous: &mut Option<Control>, current: Control) -> u64 {
    match previous {
        None => info!(control = ?current, "Read who controls the deployment"),
        Some(previous) if *previous != current => warn!(
            before = ?previous,
            now = ?current,
            "Who controls the deployment changed since the last round"
        ),
        Some(_) => {}
    }
    let mut nominated = 0;
    for (contract, owners) in [("bridge", current.bridge), ("EVM oracle", current.oracle)] {
        if let Some(nominee) = owners.nominee {
            warn!(
                contract,
                %nominee,
                "The owner has nominated an account that can take over the contract at any time"
            );
            nominated += 1;
        }
    }
    *previous = Some(current);
    nominated
}

/// Whether the block `reviewed`, which `setting` names, is no later than `read`: the newest block
/// whose changes the round has all read, and which can no longer be replaced. A change past it may
/// not be read yet, or may be replaced, and would then count as reviewed unseen; a typo there would
/// keep every change up to it from alarming. So a reviewed block past it alarms.
fn reviewed_block_is_read<B>(setting: &str, reviewed: Option<B>, read: B) -> bool
where
    B: PartialOrd + std::fmt::Display,
{
    match reviewed {
        Some(reviewed) if reviewed > read => {
            error!(
                setting,
                %reviewed,
                %read,
                "ALARM: the block set as reviewed lies past the newest block whose changes this \
                 round has read and that can no longer be replaced, so a change up to it could \
                 count as reviewed unseen. Set it to the block up to which every change is \
                 reviewed, once the verifier has read that far"
            );
            false
        }
        _ => true,
    }
}

/// Every change to the bridge's or the EVM oracle's configuration in `logs`, which hold them up to
/// the pinned block, has been reviewed: each one after the block `reviewed` alarms, and so does a
/// `reviewed` past the pinned block or past `final_block`, the block the EVM node tags finalized.
/// The pinned block may lie above the finalized one, where a block can still be replaced.
fn check_evm_configuration(logs: &EvmLogs, reviewed: Option<u64>, final_block: u64) -> Outcome {
    let read_through = reviewed_block_is_read(
        "oracle_verifier.reviewed_evm_configuration_block",
        reviewed,
        logs.pinned_block.min(final_block),
    );
    let changes = &logs.changes;
    let mut unreviewed = 0;
    for change in changes {
        if is_reviewed(Some(change.block_number), reviewed) {
            debug!(?change, "Reviewed configuration change");
            continue;
        }
        error!(
            block = change.block_number,
            tx_hash = ?change.tx_hash,
            change = ?change.change,
            "ALARM: the configuration of the bridge or the EVM oracle changed, and nobody has \
             reviewed it. Once every change up to it is reviewed, set \
             oracle_verifier.reviewed_evm_configuration_block to its block"
        );
        unreviewed += 1;
    }
    info!(
        changes = changes.len(),
        unreviewed,
        reviewed_through = ?reviewed,
        "Compared the configuration changes of the bridge and the EVM oracle with those reviewed"
    );
    Outcome {
        findings: unreviewed + u64::from(!read_through),
        ..Outcome::default()
    }
}

/// Every change of the Nimiq oracle's owner has been reviewed: each one after the block `reviewed`
/// alarms, and so does a `reviewed` past the node's newest final block, `final_block`, read before
/// the history. The check cannot complete when the history does not reach the oracle's creation,
/// as on a node that dropped old epochs, since an older change may be missing, or when there is a
/// `reviewed` to hold to the final block but that could not be read; the changes it has are judged
/// all the same.
fn check_nimiq_oracle_owner(
    changes: &[NimiqOwnerChange],
    reaches_creation: bool,
    reviewed: Option<u32>,
    final_block: Result<u32>,
) -> Outcome {
    let mut errors = Vec::new();
    if !reaches_creation {
        errors.push(anyhow!(
            "the Nimiq node's history does not reach the oracle's creation, so a change of its \
             owner may be missing; the verifier needs a node with index_history and the oracle's \
             whole history"
        ));
    }
    let read_through = match (reviewed, final_block) {
        (None, _) => true,
        (Some(_), Ok(final_block)) => reviewed_block_is_read(
            "oracle_verifier.reviewed_nimiq_configuration_block",
            reviewed,
            final_block,
        ),
        (Some(_), Err(error)) => {
            errors.push(error.context("cannot tell how far the reviewed block may reach"));
            true
        }
    };
    let mut unreviewed = 0;
    for change in changes {
        if is_reviewed(change.block_number, reviewed) {
            debug!(?change, "Reviewed Nimiq oracle owner change");
            continue;
        }
        error!(
            block = ?change.block_number,
            tx_hash = %change.tx_hash,
            new_owner = %change.new_owner,
            "ALARM: the Nimiq oracle changed hands, and nobody has reviewed it. Once every change \
             up to it is reviewed and a macro block has made its block final, set \
             oracle_verifier.reviewed_nimiq_configuration_block to its block"
        );
        unreviewed += 1;
    }
    info!(
        changes = changes.len(),
        unreviewed,
        reviewed_through = ?reviewed,
        reaches_creation,
        "Compared the Nimiq oracle's owner changes with those reviewed"
    );
    Outcome {
        findings: unreviewed + u64::from(!read_through),
        error: errors
            .into_iter()
            .reduce(|first, next| anyhow!("{first:#}; {next:#}")),
        ..Outcome::default()
    }
}

/// Each lock's mint, looked up by its leaf, and whether a lock not minted still can be, by its
/// nonce. `failure` is what kept a lock's proof from being read: those locks are left out, and
/// the others still judged.
fn check_lock_liveness(
    locks: &[ObservedLock],
    failure: Option<anyhow::Error>,
    state: &OracleState,
    logs: &EvmLogs,
) -> Outcome {
    let verdicts = verify_lock_liveness(
        locks,
        &logs.minted,
        &logs.minted_nonces,
        state.snapshot.anchor_height,
    );
    let (mut pending, mut nonce_used, mut unverified) = (0, 0, 0);
    for verdict in &verdicts {
        match verdict {
            LockVerdict::Stranded {
                tx_hash,
                block_number,
                anchor_height,
            } => error!(
                %tx_hash,
                block_number,
                anchor_height,
                "ALARM: lock can never be minted: it is at or before the EVM oracle's anchor, so \
                 no header of its epoch is stored. The locked NIM is stranded."
            ),
            LockVerdict::Pending { tx_hash } => {
                debug!(%tx_hash, "Lock not known to be minted; still mintable");
                pending += 1;
            }
            LockVerdict::NonceUsed {
                tx_hash,
                nonce,
                minted_nonce,
            } => {
                warn!(
                    %tx_hash,
                    nonce,
                    minted_nonce,
                    "Lock not mintable: its nonce is not above its destination's last minted one, \
                     as with one of two locks built with the same nonce. Its NIM stays locked."
                );
                nonce_used += 1;
            }
            LockVerdict::Unverifiable { tx_hash } => {
                warn!(
                    %tx_hash,
                    "Could not tell whether a lock minted: the node cannot prove it, and its \
                     destination has minted its nonce"
                );
                unverified += 1;
            }
            LockVerdict::Minted { .. } => {}
        }
    }
    info!(
        locks = locks.len(),
        mints = logs.minted.len(),
        pending,
        nonce_used,
        "Looked up every bridge lock's mint by its leaf"
    );
    Outcome {
        findings: verdicts.iter().filter(|verdict| verdict.is_alarm()).count() as u64,
        unverified,
        warnings: vec![(Warning::UsedNonce, nonce_used)],
        error: failure,
    }
}

/// Invariant I1, mint by mint: every `Minted` log pays the lock whose leaf it names, its value, to
/// the destination and with the nonce the lock names, and no lock twice. `complete` says whether
/// `locks` holds every lock on the bridge.
fn check_mint_backing(locks: &[ObservedLock], complete: bool, logs: &EvmLogs) -> Outcome {
    let findings = verify_mint_backing(locks, &logs.mints, complete);
    for finding in &findings {
        match finding {
            MintFinding::Unverifiable { mint } => warn!(
                ?mint,
                "Could not tell which lock a mint pays: a lock the node cannot prove may be it"
            ),
            MintFinding::WrongAmount { mint, locks } => error!(
                ?mint,
                ?locks,
                "ALARM: no lock the node can prove has this mint's leaf, and every lock it cannot \
                 prove that names the mint's destination and nonce locked another amount: a lock \
                 parser inflated one of these locks"
            ),
            finding => error!(?finding, "ALARM: a mint does not pay the lock it names"),
        }
    }
    let unverifiable = findings
        .iter()
        .filter(|finding| !finding.is_alarm())
        .count();
    info!(
        mints = logs.mints.len(),
        unverifiable,
        alarms = findings.len() - unverifiable,
        complete,
        "Paired the bridge's mints with the locks their leaves name"
    );
    Outcome {
        findings: (findings.len() - unverifiable) as u64,
        unverified: unverifiable as u64,
        ..Outcome::default()
    }
}

// =================================================================================================
// One verification round
// =================================================================================================

/// Runs every check once. A check runs whenever what it reads could be read: one that cannot
/// complete does not stop the others.
async fn verify_once(
    provider: &Arc<Provider<Http>>,
    config: &OracleVerifierConfig,
    caches: &mut Caches,
) -> Round {
    let mut round = Round::default();
    let nimiq = round.read(
        "Nimiq connection",
        nimiq_rpc::connect(&config.nimiq_rpc_url).await,
    );
    // Read before the Nimiq oracle's history, so the history holds every change up to it.
    let nimiq_final = match &nimiq {
        Some(nimiq) => Some(final_block(nimiq).await),
        None => None,
    };
    // The Nimiq oracle is read before the EVM tip the record scan reads to: every root it attests
    // by then commits only to records of blocks final to the relayer, which this node has too
    // unless it is that far behind the relayer's.
    let nimiq_oracle = match &nimiq {
        Some(nimiq) => round.read(
            "Nimiq oracle",
            read_nimiq_oracle(nimiq, &config.nimiq_oracle_address).await,
        ),
        None => None,
    };
    let node_network_id = match &nimiq {
        Some(nimiq) => round.read("Nimiq network", nimiq_rpc::network_id(nimiq).await),
        None => None,
    };

    let pinned = round.read("EVM block", pin_block(provider).await);
    let (mut wiring, mut owners, mut state, mut logs) = (None, None, None, None);
    if let Some((pinned, tip, _)) = pinned {
        wiring = round.read(
            "EVM wiring",
            read_wiring(provider, config, pinned.id()).await,
        );
        owners = round.read(
            "EVM owners",
            read_owners(provider, config, pinned.id()).await,
        );
        state = round.read(
            "EVM oracle state",
            fetch_oracle_state(provider, config, pinned.id()).await,
        );
        let contracts = (config.evm_oracle_address, config.evm_bridge_address);
        let scan = caches.logs.read(
            provider,
            contracts,
            config.burns_from_block,
            (pinned.number, pinned.hash),
            tip,
        );
        if round.read("EVM logs", scan.await).is_some() {
            logs = Some(caches.logs.logs());
        }
    }
    let evm_final = pinned.map(|(_, _, final_block)| final_block);
    let pinned = pinned.map(|(pinned, _, _)| pinned);
    if let Some(wiring) = &wiring {
        round.record_given(
            Check::BridgeWiring,
            node_network_id.is_some(),
            check_bridge_wiring(config, wiring, node_network_id),
        );
        round.record(Check::LockParsers, check_lock_parsers(&wiring.versions));
        round.record(Check::HeaderFormats, check_header_formats(&wiring.versions));
        if let Some(owners) = owners {
            let nominated = report_control(&mut caches.control, wiring.control(owners));
            round.warnings.insert(Warning::NominatedOwner, nominated);
        }
    }
    if let (Some(logs), Some(final_block)) = (&logs, evm_final) {
        round.record(
            Check::EvmConfiguration,
            check_evm_configuration(logs, config.reviewed_evm_configuration_block, final_block),
        );
    }
    if let (Some(state), Some(logs)) = (&state, &logs) {
        round.record(Check::EvmOracleLogs, check_ring(state, logs));
    }
    if let (Some(oracle), Some(final_block)) = (&nimiq_oracle, nimiq_final) {
        round.record(
            Check::NimiqOracleOwner,
            check_nimiq_oracle_owner(
                &oracle.owner_changes,
                oracle.reaches_creation,
                config.reviewed_nimiq_configuration_block,
                final_block,
            ),
        );
    }
    if let (Some(oracle), Some(logs)) = (&nimiq_oracle, &logs) {
        round.record(
            Check::NimiqOracle,
            check_nimiq_oracle(
                &oracle.snapshot,
                &oracle.written,
                &logs.records,
                &mut caches.prefix_roots,
                &config.reviewed_nimiq_oracle_indices,
            ),
        );
    }

    let Some(mut nimiq) = nimiq else {
        return round;
    };
    let supply = read_supply(provider, &nimiq, config).await;
    round.supply = supply.as_ref().ok().copied();
    round.record(Check::WrappedSupply, supply.map(check_supply));
    let head = match &pinned {
        Some(pinned) => round.read("Nimiq node", current_head(&nimiq, pinned).await),
        None => None,
    };
    if let (Some(head), Some(state), Some(logs)) = (head, &state, &logs) {
        round.record(
            Check::EvmOracleHeaders,
            check_stored_hashes(&nimiq, state, logs, head, &mut caches.blocks).await,
        );
    }
    if let (Some(wiring), Some(state), Some(logs)) = (&wiring, &state, &logs) {
        match observe_locks(&nimiq, config, wiring.chain_id, &mut caches.leaves).await {
            Ok(observed) => {
                if !observed.reaches_creation {
                    warn!(
                        "The node's history does not reach the bridge's creation, so a mint of an \
                         older lock is not judged; the verifier needs a node with index_history \
                         and the bridge's whole history"
                    );
                }
                // A node behind the pinned block, or whose history misses older locks, may not
                // hold a lock that has minted.
                let complete =
                    observed.failure.is_none() && observed.reaches_creation && head.is_some();
                round.record_given(
                    Check::LockLiveness,
                    complete,
                    check_lock_liveness(&observed.locks, observed.failure, state, logs),
                );
                round.record_given(
                    Check::MintBacking,
                    complete,
                    check_mint_backing(&observed.locks, complete, logs),
                );
            }
            Err(error) => round.fail("locks", &error),
        }
    }

    nimiq.close().await;
    round
}

#[tokio::main]
async fn main() -> ExitCode {
    let config = match parse_settings() {
        Ok(config) => config,
        Err(error) => {
            eprintln!("{error:#}");
            return ExitCode::from(2);
        }
    };

    let provider = match evm_rpc::provider(&config.evm_rpc_url) {
        Ok(provider) => Arc::new(provider),
        Err(error) => {
            eprintln!("invalid evm_rpc_url: {error:#}");
            return ExitCode::from(2);
        }
    };

    let mut metrics = Metrics::default();
    let (rendered, serving) = watch::channel(metrics.render());
    if let Some(address) = config.metrics_address {
        if let Err(error) = serve_metrics(address, serving) {
            eprintln!("{error:#}");
            return ExitCode::from(2);
        }
    }

    let mut caches = Caches::default();
    loop {
        let round = verify_once(&provider, &config, &mut caches).await;
        metrics.record_round(
            &round.checks,
            &round.warnings,
            round.failed,
            round.supply,
            unix_now(),
        );
        rendered.send_replace(metrics.render());
        match round.exit_code() {
            1 => error!("Verification found something that needs a human"),
            2 => error!("Verification could not complete every check"),
            _ => info!("All checks passed"),
        }

        match config.watch_interval {
            Some(interval) => tokio::time::sleep(interval).await,
            None => return ExitCode::from(round.exit_code()),
        }
    }
}

/// The time, in seconds since the Unix epoch.
fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs())
}

/// Loads the shared config file named on the command line and initializes logging from it.
fn parse_settings() -> Result<OracleVerifierConfig> {
    let matches = Command::new("oracle-verifier")
        .version(crate_version!())
        .about("Independently checks both oracles against the chains they attest, that every lock can be minted, and that the wrapped supply is backed")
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
    init_logging(config.log_level.as_deref());

    parse_oracle_verifier_config(config)
}

/// Same precedence as the monitor binary: `RUST_LOG`, then `log_level`, then `info`.
fn init_logging(log_level: Option<&str>) {
    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .or_else(|_| tracing_subscriber::EnvFilter::try_new(log_level.unwrap_or("info")))
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info"));

    tracing_subscriber::fmt().with_env_filter(filter).init();
}

#[cfg(test)]
mod tests {
    use evm_relayer::verifier::{replay_ring, Change, EvmChange, ObservedMint};

    use super::*;

    /// 10-block batches, 40-block epochs, genesis at 0.
    const GEOMETRY: ChainGeometry = ChainGeometry {
        genesis_block_number: 0,
        blocks_per_batch: 10,
        blocks_per_epoch: 40,
    };

    /// A node at `head` that holds every election block, and every checkpoint from `kept_from` on.
    struct FakeNode {
        kept_from: u32,
        head: u32,
    }

    impl BlockLookup for FakeNode {
        async fn holds(&self, height: u32) -> Result<bool> {
            Ok(height <= self.head
                && (GEOMETRY.is_election_block(height) || height >= self.kept_from))
        }
    }

    #[test]
    fn the_contracts_are_read_no_deeper_than_the_relayer_commits() {
        // Finalized deeper than STATE_DEPTH, as on Ethereum.
        assert_eq!(read_block(1_000, 910), 1_000 - STATE_DEPTH);
        // Finalized within it, as on Polygon.
        assert_eq!(read_block(1_000, 990), 990);
        assert_eq!(read_block(1_000, 1_000), 1_000);
        // A chain shorter than STATE_DEPTH.
        assert_eq!(read_block(30, 0), 0);
        assert_eq!(read_block(30, 28), 28);
    }

    #[test]
    fn the_bridge_must_be_wired_to_the_verified_oracle_bridge_and_network() {
        let config = OracleVerifierConfig {
            nimiq_rpc_url: "ws://localhost:8648/ws".parse().unwrap(),
            evm_rpc_url: "http://localhost:8545".to_string(),
            nimiq_oracle_address: NimiqAddress::from([0x01; 20]),
            nimiq_bridge_address: NimiqAddress::from([0x02; 20]),
            evm_oracle_address: Address::repeat_byte(0x03),
            evm_bridge_address: Address::repeat_byte(0x04),
            burns_from_block: 0,
            watch_interval: None,
            metrics_address: None,
            reviewed_nimiq_oracle_indices: BTreeSet::new(),
            reviewed_evm_configuration_block: None,
            reviewed_nimiq_configuration_block: None,
        };
        let wired = || Wiring {
            chain_id: 80_002,
            bridge: BridgeWiring {
                oracle: config.evm_oracle_address,
                nimiq_bridge: config.nimiq_bridge_address.clone(),
                nimiq_network_id: 5,
            },
            decimals: 5,
            versions: Vec::new(),
        };
        assert!(check_bridge_wiring(&config, &wired(), Some(5)).is_clean());
        // Without the node's network, only the EVM-side wiring is checked.
        assert!(check_bridge_wiring(&config, &wired(), None).is_clean());

        let other_oracle = Wiring {
            bridge: BridgeWiring {
                oracle: Address::repeat_byte(0x13),
                ..wired().bridge
            },
            ..wired()
        };
        let other_bridge = Wiring {
            bridge: BridgeWiring {
                nimiq_bridge: NimiqAddress::from([0x12; 20]),
                ..wired().bridge
            },
            ..wired()
        };
        let other_unit = Wiring {
            decimals: 18,
            ..wired()
        };
        for wiring in [other_oracle, other_bridge, other_unit] {
            assert!(!check_bridge_wiring(&config, &wiring, Some(5)).is_clean());
        }
        assert!(!check_bridge_wiring(&config, &wired(), Some(6)).is_clean());
    }

    /// X-08: every configuration change alarms until someone has reviewed every change up to its
    /// block, the deployment's own included, and a reviewed block past the newest one the round
    /// has read every change up to, and that can no longer be replaced, alarms: the pinned block,
    /// or the finalized block where it lies below the pinned one, as on Ethereum.
    #[test]
    fn a_configuration_change_alarms_until_it_is_reviewed() {
        let repoint = |block_number| EvmChange {
            block_number,
            tx_hash: H256::repeat_byte(0x01),
            change: Change::Oracle(Address::repeat_byte(0x13)),
        };
        // Logs read up to the pinned block 300.
        let logs = |changes: Vec<EvmChange>| EvmLogs {
            changes,
            pinned_block: 300,
            ..EvmLogs::default()
        };
        let changes = logs(vec![repoint(100), repoint(250)]);
        assert!(!check_evm_configuration(&changes, None, 300).is_clean());
        assert!(!check_evm_configuration(&changes, Some(249), 300).is_clean());
        assert!(check_evm_configuration(&changes, Some(250), 300).is_clean());
        assert!(check_evm_configuration(&changes, Some(300), 300).is_clean());
        assert!(check_evm_configuration(&logs(vec![]), None, 300).is_clean());
        // A reviewed block past the pinned block alarms, changes or not, however close to the
        // tip: a change after the pinned block is not read yet.
        assert!(!check_evm_configuration(&changes, Some(301), 300).is_clean());
        assert!(!check_evm_configuration(&logs(vec![]), Some(3_000), 300).is_clean());
        // Pinned above the finalized block 280, the blocks after it are read but can still be
        // replaced, so a reviewed block among them alarms too.
        assert!(check_evm_configuration(&changes, Some(280), 280).is_clean());
        assert!(!check_evm_configuration(&changes, Some(281), 280).is_clean());
        assert!(!check_evm_configuration(&logs(vec![]), Some(300), 280).is_clean());
    }

    #[test]
    fn a_nimiq_oracle_owner_change_alarms_until_it_is_reviewed() {
        let handed_over = |block_number| NimiqOwnerChange {
            block_number,
            tx_hash: "ab".repeat(32),
            new_owner: NimiqAddress::from([0x0C; 20]),
        };
        let check = |changes: &[NimiqOwnerChange], reaches_creation, reviewed, final_block| {
            let outcome =
                check_nimiq_oracle_owner(changes, reaches_creation, reviewed, final_block);
            (
                outcome.is_clean(),
                outcome.error.map(|error| format!("{error:#}")),
            )
        };
        assert_eq!(
            check(&[handed_over(Some(7))], true, None, Ok(9)),
            (false, None)
        );
        assert_eq!(
            check(&[handed_over(Some(8))], true, Some(7), Ok(9)),
            (false, None)
        );
        assert_eq!(
            check(&[handed_over(Some(7))], true, Some(7), Ok(9)),
            (true, None)
        );
        assert_eq!(
            check(&[handed_over(None)], true, Some(7), Ok(9)),
            (false, None)
        );
        assert_eq!(check(&[], true, None, Ok(9)), (true, None));
        // A reviewed block past the newest final one alarms.
        assert_eq!(
            check(&[handed_over(Some(7))], true, Some(10), Ok(9)),
            (false, None)
        );

        // A history that does not reach the oracle's creation may miss a change: the check cannot
        // complete, though what it has still alarms.
        let (clean, error) = check(&[], false, None, Ok(9));
        assert!(clean);
        assert!(error
            .unwrap()
            .contains("does not reach the oracle's creation"));
        assert!(!check(&[handed_over(Some(8))], false, Some(7), Ok(9)).0);

        // Nor can it when the final block is unknown, as on a node without consensus, and there is
        // a reviewed block to hold to it; it is then not judged. With none, nothing is missing.
        let (clean, error) = check(
            &[handed_over(Some(7))],
            true,
            Some(3_500_000),
            Err(anyhow!("the Nimiq node has no consensus")),
        );
        assert!(clean);
        assert!(error.unwrap().contains("no consensus"));
        assert_eq!(
            check(&[], true, None, Err(anyhow!("refused"))),
            (true, None)
        );
        let (_, error) = check(&[], false, Some(7), Err(anyhow!("refused")));
        let error = error.unwrap();
        assert!(
            error.contains("creation") && error.contains("refused"),
            "{error}"
        );
    }

    #[test]
    fn an_alarm_outranks_a_check_that_could_not_complete() {
        let round = |alarm, failed| {
            Round {
                alarm,
                failed,
                ..Round::default()
            }
            .exit_code()
        };
        assert_eq!(round(false, false), 0);
        assert_eq!(round(true, false), 1);
        assert_eq!(round(false, true), 2);
        assert_eq!(round(true, true), 1);

        // An error is no alarm.
        let mut round = Round::default();
        round.fail("Nimiq connection", &anyhow!("refused"));
        assert_eq!(round.exit_code(), 2);

        // An alarm survives the error that cut its check short.
        round.record(
            Check::EvmOracleHeaders,
            Outcome {
                findings: 1,
                error: Some(anyhow!("a lookup timed out")),
                ..Outcome::default()
            },
        );
        assert_eq!(round.exit_code(), 1);
    }

    /// A check shown only part of what it judges may have missed what it alarmed on before. That
    /// is no error, so it does not fail the round, but the metrics must not take it as clean.
    #[test]
    fn a_check_not_shown_everything_is_not_complete() {
        let mut round = Round::default();
        round.record(Check::LockParsers, Outcome::default());
        round.record_given(Check::MintBacking, false, Outcome::default());
        round.record_given(
            Check::BridgeWiring,
            false,
            Outcome {
                findings: 1,
                ..Outcome::default()
            },
        );
        round.record(Check::WrappedSupply, Err(anyhow!("refused")));

        let result = |check| {
            let result: CheckResult = round.checks[&check];
            (result.findings > 0, result.complete)
        };
        assert_eq!(result(Check::LockParsers), (false, true));
        assert_eq!(result(Check::MintBacking), (false, false));
        assert_eq!(result(Check::BridgeWiring), (true, false));
        assert_eq!(result(Check::WrappedSupply), (false, false));
    }

    /// What the metrics show of `outcome`: its findings, what it could not judge, its warnings.
    fn counts(outcome: Outcome) -> (u64, u64, Vec<(Warning, u64)>) {
        assert!(outcome.error.is_none());
        (outcome.findings, outcome.unverified, outcome.warnings)
    }

    fn lock(block_number: u32, nonce: u64, leaf: LockLeaf) -> ObservedLock {
        ObservedLock {
            tx_hash: format!("{block_number:064x}"),
            block_number,
            nonce,
            destination: [0x0D; 20],
            value_luna: 100,
            leaf,
        }
    }

    /// A header whose block the node has pruned is not compared, whatever it is, so it must count
    /// as unverified: a verifier restarted after the pruning no longer finds it fabricated.
    #[test]
    fn a_pruned_header_counts_as_unverified_and_each_fabricated_one_as_a_finding() {
        let header = |index: u64| StoredHeader {
            index,
            height: 10 * (index as u32 + 1),
            block_hash: Blake2bHash::from([index as u8; 32]),
            new_entry: Blake2bHash::default(),
        };
        let headers: Vec<_> = (0..4).map(header).collect();
        let snapshot = EvmOracleSnapshot {
            anchor_height: 0,
            header_interval: 10,
            next_index: 4,
            window_size: 4,
            held: vec![],
        };
        let other = Some(Blake2bHash::from([0xEE; 32]));
        let mut blocks = NimiqBlocks::from([
            (10, other.clone()),
            (20, other),
            (30, None),
            (40, Some(headers[3].block_hash.clone())),
        ]);
        let compare =
            |blocks: &_| counts(compare_stored_hashes(&snapshot, &headers, blocks, 40, 10));
        assert_eq!(compare(&blocks), (2, 1, vec![]));

        blocks.insert(10, None);
        blocks.insert(20, None);
        assert_eq!(compare(&blocks), (0, 3, vec![]));
    }

    #[test]
    fn a_version_counts_by_what_the_verifier_knows_of_it_and_the_bridge_can_read() {
        let version = |version, active, lock_parser| OracleVersion {
            version,
            active,
            format: HeaderFormat {
                header_length: 1,
                block_number: 1,
                timestamp: 1,
                parent_election_hash: 1,
                state_root: 1,
                history_root: 1,
            },
            lock_parser,
        };
        let versions = [
            version(OLDEST_KNOWN_VERSION, true, None),
            version(u16::MAX - 1, true, Some(Address::repeat_byte(0x01))),
            version(u16::MAX, false, None),
        ];
        // The known version's format is wrong; the others' are not checked.
        assert_eq!(counts(check_header_formats(&versions)), (1, 2, vec![]));
        assert_eq!(
            counts(check_lock_parsers(&versions)),
            (1, 0, vec![(Warning::UpcomingLockParser, 1)])
        );
    }

    /// A reviewed finding and a root over fewer records than an earlier one are warnings; a second
    /// forged root counts next to the first.
    #[test]
    fn each_unexplained_root_is_a_finding_until_it_is_reviewed() {
        let records: Vec<_> = (0..3)
            .map(|block| ObservedRecord::new(block, 0, vec![block as u8; 32]))
            .collect();
        let mut roots = PrefixRoots::default();
        roots.update(&records);
        let honest: Vec<_> = roots
            .roots()
            .iter()
            .map(|(_, root)| AnyHash::from(root.clone()))
            .collect();
        let forged = |byte| AnyHash::from(Blake2bHash::from([byte; 32]));
        // The root over three records, then one over two, between two forged ones.
        let written = [
            forged(0xF1),
            honest[2].clone(),
            honest[1].clone(),
            forged(0xF2),
        ];
        let snapshot = NimiqOracleSnapshot {
            hash_count: 8,
            hashes: replay_ring(8, &written),
            latest_index: Some(3),
        };
        let mut check = |reviewed: &[u64]| {
            let reviewed = reviewed.iter().copied().collect();
            counts(
                check_nimiq_oracle(&snapshot, &written, &records, &mut roots, &reviewed).unwrap(),
            )
        };
        let warnings = |reviewed| {
            vec![
                (Warning::ShrunkRoot, 1),
                (Warning::ReviewedFinding, reviewed),
            ]
        };
        assert_eq!(check(&[]), (2, 0, warnings(0)));
        assert_eq!(check(&[0]), (1, 0, warnings(1)));
        assert_eq!(check(&[0, 3]), (0, 0, warnings(2)));
    }

    #[test]
    fn locks_and_mints_the_node_cannot_prove_count_as_unverified() {
        let state = OracleState {
            snapshot: EvmOracleSnapshot {
                anchor_height: 10,
                header_interval: 10,
                next_index: 0,
                window_size: 4,
                held: vec![],
            },
            chain: OracleChain {
                network_id: 5,
                blocks_per_epoch: 40,
                header_interval: 10,
            },
        };
        let leaf = |byte| Blake2bHash::from([byte; 32]);
        let mint = |byte, nonce| ObservedMint {
            leaf: leaf(byte),
            destination: [0x0D; 20],
            nonce,
            amount_luna: U256::from(100),
        };
        let logs = EvmLogs {
            mints: vec![mint(0xA1, 1), mint(0xA2, 2), mint(0xA3, 9)],
            minted: [leaf(0xA1), leaf(0xA2), leaf(0xA3)].into(),
            minted_nonces: HashMap::from([([0x0D; 20], 2)]),
            ..EvmLogs::default()
        };
        let locks = [
            // Minted.
            lock(20, 1, LockLeaf::Known(leaf(0xA1))),
            // Not provable, and its nonce has minted: the lock and the mint may be each other's.
            lock(21, 2, LockLeaf::Unavailable),
            // Built with a nonce that has minted.
            lock(22, 2, LockLeaf::Known(leaf(0xB1))),
            // At or before the oracle's anchor.
            lock(9, 3, LockLeaf::Known(leaf(0xB2))),
            lock(10, 4, LockLeaf::Known(leaf(0xB3))),
        ];
        assert_eq!(
            counts(check_lock_liveness(&locks, None, &state, &logs)),
            (2, 1, vec![(Warning::UsedNonce, 1)])
        );
        // No lock names the last mint's nonce, which is not judged while locks may be missing.
        assert_eq!(
            counts(check_mint_backing(&locks, true, &logs)),
            (1, 1, vec![])
        );
        assert_eq!(
            counts(check_mint_backing(&locks, false, &logs)),
            (0, 2, vec![])
        );
    }

    #[test]
    fn every_unreviewed_change_and_every_wrong_wire_is_a_finding() {
        let change = |block_number| EvmChange {
            block_number,
            tx_hash: H256::repeat_byte(0x01),
            change: Change::Oracle(Address::repeat_byte(0x13)),
        };
        let logs = EvmLogs {
            changes: vec![change(100), change(200), change(250)],
            pinned_block: 300,
            ..EvmLogs::default()
        };
        let findings = |reviewed| check_evm_configuration(&logs, reviewed, 300).findings;
        assert_eq!(findings(None), 3);
        assert_eq!(findings(Some(100)), 2);
        assert_eq!(findings(Some(250)), 0);
        // The reviewed block lies past what was read.
        assert_eq!(findings(Some(301)), 1);
    }

    #[test]
    fn each_nominated_owner_is_counted_for_as_long_as_it_could_take_over() {
        let control = |bridge, oracle| {
            let owners = |nominee| Owners {
                owner: Some(Address::repeat_byte(0x01)),
                nominee,
            };
            Control {
                bridge: owners(bridge),
                oracle: owners(oracle),
                lock_parsers: vec![],
            }
        };
        let nominee = Some(Address::repeat_byte(0x02));
        let mut previous = None;
        assert_eq!(report_control(&mut previous, control(None, None)), 0);
        assert_eq!(report_control(&mut previous, control(nominee, None)), 1);
        assert_eq!(report_control(&mut previous, control(nominee, nominee)), 2);
        assert_eq!(report_control(&mut previous, control(nominee, nominee)), 2);
        assert_eq!(report_control(&mut previous, control(None, None)), 0);
    }

    /// The warnings reach the metrics from the checks that ran, and from no other.
    #[test]
    fn a_round_keeps_the_warnings_of_the_checks_that_could_look_for_them() {
        let mut round = Round::default();
        round.record(Check::LockParsers, check_lock_parsers(&[]));
        round.record(Check::NimiqOracle, Err(anyhow!("incomplete history")));
        assert_eq!(
            round.warnings,
            BTreeMap::from([(Warning::UpcomingLockParser, 0)])
        );
    }

    #[test]
    fn a_node_is_current_once_its_head_is_as_recent_as_the_evm_block() {
        let evm_secs = 1_800_000_000;
        assert!(node_is_current(evm_secs * 1_000, evm_secs));
        assert!(node_is_current(
            (evm_secs - CLOCK_SLACK_SECS) * 1_000,
            evm_secs
        ));
        assert!(!node_is_current(
            (evm_secs - CLOCK_SLACK_SECS - 1) * 1_000,
            evm_secs
        ));
    }

    #[tokio::test]
    async fn the_search_finds_the_first_checkpoint_the_node_holds() {
        let first_kept = |kept_from, head| async move {
            first_kept_checkpoint(&FakeNode { kept_from, head }, &GEOMETRY, 50, 200)
                .await
                .unwrap()
        };
        // Pruned like a node with max_epochs_stored = 1 at 200: the epoch from 160 is kept.
        assert_eq!(first_kept(161, 200).await, 170);
        // A node that kept everything.
        assert_eq!(first_kept(0, 200).await, 50);
        // A node that synced mid-epoch, standing at the election block 200.
        assert_eq!(first_kept(180, 200).await, 180);
        // One that synced mid-epoch long ago and keeps many epochs.
        assert_eq!(first_kept(70, 200).await, 70);
        // One that holds no checkpoint in the range.
        assert_eq!(first_kept(1_000, 200).await, 201);
    }

    /// A node that must not be asked.
    struct Unasked;

    impl BlockLookup for Unasked {
        async fn holds(&self, height: u32) -> Result<bool> {
            panic!("asked for block {height}")
        }
    }

    #[tokio::test]
    async fn election_blocks_alone_need_no_search_for_the_first_kept_checkpoint() {
        let elections = BTreeSet::from([40, 80, 120]);
        assert_eq!(
            first_kept_for(&Unasked, &GEOMETRY, &elections, 130)
                .await
                .unwrap(),
            131
        );

        let node = FakeNode {
            kept_from: 100,
            head: 130,
        };
        let with_a_checkpoint = BTreeSet::from([40, 90, 120]);
        assert_eq!(
            first_kept_for(&node, &GEOMETRY, &with_a_checkpoint, 130)
                .await
                .unwrap(),
            100
        );
    }

    #[tokio::test]
    async fn only_checkpoints_below_the_first_kept_one_are_presumed_pruned() {
        let node = FakeNode {
            kept_from: 180,
            head: 200,
        };
        let first_kept = first_kept_checkpoint(&node, &GEOMETRY, 50, 200)
            .await
            .unwrap();
        for height in (50..=200).step_by(10) {
            assert_eq!(
                presumed_pruned(&GEOMETRY, height, first_kept),
                !node.holds(height).await.unwrap(),
                "height {height}"
            );
        }
    }
}
