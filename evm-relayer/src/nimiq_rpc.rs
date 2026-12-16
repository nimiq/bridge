//! Shared access to a Nimiq node through the typed RPC client.
//!
//! Every component that reads Nimiq state — both relay workers and the independent verifier —
//! goes through `nimiq-rpc-client` rather than hand-rolled JSON-RPC, so the wire format,
//! hash decoding and account typing are the node's own and stay correct across releases.

use std::future::Future;

use anyhow::{bail, Context, Result};
use nimiq_hash::Blake2bHash;
use nimiq_keys::Address;
use nimiq_primitives::account::AccountType;
use nimiq_rpc_client::{
    types::{AccountAdditionalFields, ExecutedTransaction},
    BlockchainInterface, Client, ConsensusInterface, OracleInterface, PolicyInterface,
};
use nimiq_transaction::{account::htlc_contract::AnyHash, TransactionFlags};
use tokio::time::{timeout, Duration};
use tracing::{debug, warn};
use url::Url;

use crate::verifier::NimiqOracleSnapshot;

/// A lock's `recipient_data`: the nonce (8), the destination (20), the EVM chain id (8) and the EVM
/// bridge (20).
const LOCK_PAYLOAD_BYTES: usize = 56;

/// Transactions per page of an account's history.
const HISTORY_PAGE: u16 = 500;

/// How long a request to the node may take before its connection is presumed gone: a websocket
/// can go half-open and leave a request unanswered for good.
const RPC_TIMEOUT: Duration = Duration::from_secs(10);

/// Why a request to the node produced no answer.
#[derive(Debug, thiserror::Error)]
pub(crate) enum NodeError {
    /// The node answered and declined: unknown transaction, rejected submission, and so on.
    #[error("the node declined: {0}")]
    Declined(String),
    /// The connection is gone or the request timed out; a fresh connection is needed.
    #[error("the connection was lost: {0}")]
    ConnectionLost(String),
}

impl NodeError {
    /// Whether `error`, or anything it was caused by, is a lost connection.
    pub(crate) fn lost_connection(error: &anyhow::Error) -> bool {
        Self::caused(error, |cause| matches!(cause, NodeError::ConnectionLost(_)))
    }

    /// Whether `error`, or anything it was caused by, is the node declining a request.
    pub(crate) fn declined(error: &anyhow::Error) -> bool {
        Self::caused(error, |cause| matches!(cause, NodeError::Declined(_)))
    }

    /// Whether `error`, or anything it was caused by, is a `NodeError` that `is`.
    fn caused(error: &anyhow::Error, is: impl Fn(&NodeError) -> bool) -> bool {
        error
            .chain()
            .any(|cause| cause.downcast_ref().is_some_and(&is))
    }
}

/// The error a request over the node's websocket ends in.
type WsError = nimiq_jsonrpc_client::websocket::Error;

/// A JSON-RPC error is the node answering — the transaction is not in history yet, the mempool
/// declined a duplicate. Anything else — a closed socket, a protocol error, a dropped reply
/// channel — means the connection is no longer usable.
fn classify(error: WsError) -> NodeError {
    match error {
        WsError::JsonRpc(error) => NodeError::Declined(error.to_string()),
        other => NodeError::ConnectionLost(other.to_string()),
    }
}

/// Awaits `request` for at most `RPC_TIMEOUT`, and classifies how it failed.
pub(crate) async fn within_rpc_timeout<T>(
    request: impl Future<Output = Result<T, WsError>>,
) -> Result<T, NodeError> {
    match timeout(RPC_TIMEOUT, request).await {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(error)) => Err(classify(error)),
        Err(_) => Err(NodeError::ConnectionLost(format!(
            "no answer within {RPC_TIMEOUT:?}"
        ))),
    }
}

/// Opens an RPC connection to a Nimiq node.
pub async fn connect(rpc_url: &Url) -> Result<Client> {
    match timeout(RPC_TIMEOUT, Client::new(rpc_url.clone(), None)).await {
        Ok(client) => {
            client.with_context(|| format!("Failed to connect to the Nimiq RPC at {rpc_url}"))
        }
        Err(_) => Err(NodeError::ConnectionLost(format!(
            "no answer within {RPC_TIMEOUT:?}"
        )))
        .with_context(|| format!("Failed to connect to the Nimiq RPC at {rpc_url}")),
    }
}

/// The content serialization of the macro block header at `block_number`: the bytes the EVM
/// oracle stores, whose Blake2b-256 hash is the block hash.
pub async fn raw_macro_header(client: &Client, block_number: u32) -> Result<Vec<u8>> {
    let response = within_rpc_timeout(client.blockchain.get_raw_macro_header(block_number))
        .await
        .with_context(|| format!("Failed to fetch the raw macro header at {block_number}"))?;
    hex::decode(response.data.trim_start_matches("0x"))
        .with_context(|| format!("Failed to decode the raw macro header at {block_number}"))
}

/// The chain's batch and epoch layout, as the node's policy RPC reports it (`chain_geometry`).
#[derive(Debug, Clone, Copy)]
pub struct ChainGeometry {
    /// The genesis block: the first macro and election block.
    pub genesis_block_number: u32,
    /// Blocks from one macro block to the next.
    pub blocks_per_batch: u32,
    /// Blocks from one election block to the next.
    pub blocks_per_epoch: u32,
}

impl ChainGeometry {
    /// First macro (batch-boundary) height at or after `height` — the height that finalizes it,
    /// and the one a lock's mint is pinned to.
    pub fn macro_after(&self, height: u32) -> u32 {
        let offset = height.saturating_sub(self.genesis_block_number);
        self.genesis_block_number + offset.div_ceil(self.blocks_per_batch) * self.blocks_per_batch
    }

    /// Last macro of `height`'s epoch — its election block, the last height whose history root
    /// still commits to it (history trees are per-epoch, cumulative within one).
    pub fn epoch_end(&self, height: u32) -> u32 {
        let offset = height.saturating_sub(self.genesis_block_number);
        self.genesis_block_number + offset.div_ceil(self.blocks_per_epoch) * self.blocks_per_epoch
    }

    /// Last macro height at or before `height`: the newest macro block of a chain whose head is at
    /// `height`.
    pub fn macro_at_or_before(&self, height: u32) -> u32 {
        let offset = height.saturating_sub(self.genesis_block_number);
        self.genesis_block_number + offset / self.blocks_per_batch * self.blocks_per_batch
    }

    /// Last election height at or before `height`: the newest election block of a chain whose head
    /// is at `height`.
    pub fn election_at_or_before(&self, height: u32) -> u32 {
        let offset = height.saturating_sub(self.genesis_block_number);
        self.genesis_block_number + offset / self.blocks_per_epoch * self.blocks_per_epoch
    }

    /// Whether `height` is an election (epoch-boundary) height.
    pub fn is_election_block(&self, height: u32) -> bool {
        height >= self.genesis_block_number
            && (height - self.genesis_block_number).is_multiple_of(self.blocks_per_epoch)
    }

    /// Whether `height` is a macro (batch-boundary) height.
    pub fn is_macro_block(&self, height: u32) -> bool {
        height >= self.genesis_block_number
            && (height - self.genesis_block_number).is_multiple_of(self.blocks_per_batch)
    }

    /// The batch `height` is in, counted from genesis: batch `n` ends in the macro block
    /// `macro_block_of(n)`. Genesis, and anything before it, is batch 0 (`Policy::batch_at`).
    pub fn batch_at(&self, height: u32) -> u32 {
        height
            .saturating_sub(self.genesis_block_number)
            .div_ceil(self.blocks_per_batch)
    }

    /// The macro block that ends batch `batch` (`Policy::macro_block_of`).
    pub fn macro_block_of(&self, batch: u32) -> u32 {
        self.genesis_block_number + batch * self.blocks_per_batch
    }

    /// The macro blocks an EVM oracle stores that counts epochs of `blocks_per_epoch` blocks and
    /// stores a header every `header_interval` blocks, if they are this chain's: the epoch must be
    /// this chain's, and the interval a whole number of its batches that divides the epoch, so
    /// that every election block is stored. `None` otherwise.
    pub fn stored_headers(
        &self,
        blocks_per_epoch: u32,
        header_interval: u32,
    ) -> Option<StoredHeaders> {
        (blocks_per_epoch == self.blocks_per_epoch
            && header_interval > 0
            && header_interval.is_multiple_of(self.blocks_per_batch)
            && blocks_per_epoch.is_multiple_of(header_interval))
        .then_some(StoredHeaders {
            geometry: *self,
            interval: header_interval,
        })
    }
}

/// The Nimiq macro blocks an EVM oracle stores, fixed when it is deployed: one every `interval`
/// blocks from genesis, a whole number of batches that divides the epoch.
#[derive(Debug, Clone, Copy)]
pub struct StoredHeaders {
    geometry: ChainGeometry,
    interval: u32,
}

impl StoredHeaders {
    /// Blocks from one stored header to the next.
    pub fn interval(&self) -> u32 {
        self.interval
    }

    /// Whether the oracle stores the header at `height`.
    pub fn stores(&self, height: u32) -> bool {
        let genesis = self.geometry.genesis_block_number;
        height >= genesis && (height - genesis).is_multiple_of(self.interval)
    }

    /// The last height at or before `height` that the oracle stores: the newest one a chain whose
    /// head is at `height` has.
    pub fn last_at_or_before(&self, height: u32) -> u32 {
        let genesis = self.geometry.genesis_block_number;
        genesis + height.saturating_sub(genesis) / self.interval * self.interval
    }
}

impl std::fmt::Display for StoredHeaders {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let batches = self.interval / self.geometry.blocks_per_batch;
        if batches == 1 {
            f.write_str("every macro block")
        } else if self.interval == self.geometry.blocks_per_epoch {
            f.write_str("election blocks only")
        } else {
            write!(f, "one macro block in {batches}")
        }
    }
}

/// The chain's batch and epoch layout, from the node's own policy RPC.
///
/// The compile-time `Policy` statics fall back to mainnet constants unless something initializes
/// them, silently mis-placing macro blocks on any other network; asking the node removes that trap.
pub async fn chain_geometry(client: &Client) -> Result<ChainGeometry> {
    let constants = within_rpc_timeout(client.policy.get_policy_constants())
        .await
        .context("Failed to fetch the Nimiq policy constants")?;
    Ok(ChainGeometry {
        genesis_block_number: constants.data.genesis_block_number,
        blocks_per_batch: constants.data.blocks_per_batch,
        blocks_per_epoch: constants.data.blocks_per_epoch,
    })
}

/// The node's network ID, as a macro header carries it.
pub async fn network_id(client: &Client) -> Result<u8> {
    let response = within_rpc_timeout(client.blockchain.get_network_id())
        .await
        .context("Failed to fetch the Nimiq network ID")?;
    Ok(response.data as u8)
}

/// The hash of the block at `block_number` on the node's main chain, or `None` if the node does
/// not hold it: every node keeps only the election blocks of epochs older than its
/// `max_epochs_stored`, and none holds a block it has not reached.
pub async fn block_hash(client: &Client, block_number: u32) -> Result<Option<Blake2bHash>> {
    match within_rpc_timeout(
        client
            .blockchain
            .get_block_by_number(block_number, Some(false)),
    )
    .await
    {
        Ok(block) => Ok(Some(block.data.hash)),
        Err(NodeError::Declined(reason)) if reason.contains("Block not found") => Ok(None),
        Err(error) => {
            Err(error).with_context(|| format!("Failed to fetch the block at {block_number}"))
        }
    }
}

/// Whether the node still holds the block at `block_number`.
pub(crate) async fn has_block(client: &Client, block_number: u32) -> Result<bool> {
    Ok(block_hash(client, block_number).await?.is_some())
}

/// Whether the node has consensus: only then does its head follow the chain's.
pub async fn consensus_established(client: &Client) -> Result<bool> {
    let response = within_rpc_timeout(client.consensus.is_consensus_established())
        .await
        .context("Failed to ask the Nimiq node whether it has consensus")?;
    Ok(response.data)
}

/// The node's head block: its height, and its timestamp in milliseconds.
pub async fn head_block(client: &Client) -> Result<(u32, u64)> {
    let response = within_rpc_timeout(client.blockchain.get_latest_block(Some(false)))
        .await
        .context("Failed to fetch the Nimiq head block")?;
    Ok((response.data.number, response.data.timestamp))
}

/// Height of the node's head block.
pub async fn head_height(client: &Client) -> Result<u32> {
    let response = within_rpc_timeout(client.blockchain.get_block_number())
        .await
        .context("Failed to fetch the Nimiq head height")?;
    Ok(response.data)
}

/// The serialized historic transaction of `transaction_hash`, from its history proof against the
/// macro block at `macro_block_number`: the bytes the bridge hashes into the lock's leaf. `None`
/// if the node declines to prove it there, as one without the transaction's history does.
pub async fn historic_transaction(
    client: &Client,
    transaction_hash: &Blake2bHash,
    macro_block_number: u32,
) -> Result<Option<Vec<u8>>> {
    let proof = match within_rpc_timeout(
        client
            .blockchain
            .get_transaction_history_proof(transaction_hash.clone(), macro_block_number),
    )
    .await
    {
        Ok(proof) => proof,
        Err(NodeError::Declined(reason)) => {
            // A node without the transaction's history, or without the block, is expected; any
            // other refusal points at a bug in the request or the node.
            if reason.contains("Block not found") || reason.contains("Transaction not found") {
                debug!(%transaction_hash, macro_block_number, reason, "No history proof");
            } else {
                warn!(%transaction_hash, macro_block_number, reason, "The node refuses a history proof");
            }
            return Ok(None);
        }
        Err(error) => {
            return Err(error).with_context(|| {
                format!(
                    "Failed to fetch the history proof of {transaction_hash} at \
                     {macro_block_number}"
                )
            })
        }
    };
    hex::decode(proof.data.historic_transaction.trim_start_matches("0x"))
        .map(Some)
        .with_context(|| format!("Failed to decode the historic transaction of {transaction_hash}"))
}

/// Whether `recipient_data` is a lock payload naming the EVM chain `evm_chain_id` and the EVM
/// bridge `evm_bridge`: the only locks that bridge mints.
pub fn names_evm_bridge(recipient_data: &[u8], evm_chain_id: u64, evm_bridge: &[u8; 20]) -> bool {
    recipient_data.len() == LOCK_PAYLOAD_BYTES
        && recipient_data[28..36] == evm_chain_id.to_be_bytes()
        && recipient_data[36..] == evm_bridge[..]
}

/// The nonce and the destination a lock payload names, or `None` if `recipient_data` is not one.
pub fn lock_nonce_and_destination(recipient_data: &[u8]) -> Option<(u64, [u8; 20])> {
    if recipient_data.len() != LOCK_PAYLOAD_BYTES {
        return None;
    }
    let nonce = u64::from_be_bytes(recipient_data[..8].try_into().ok()?);
    let destination = recipient_data[8..28].try_into().ok()?;
    Some((nonce, destination))
}

/// A lock on the bridge account, with what its payload names.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BridgeLock {
    /// The lock transaction's hash.
    pub hash: Blake2bHash,
    /// The block it is in.
    pub block_number: u32,
    /// The mint nonce it takes: its destination's `mintNonces` once it mints.
    pub nonce: u64,
    /// The EVM address it mints to.
    pub destination: [u8; 20],
    /// The NIM it locked, in luna: what its mint must pay.
    pub value_luna: u64,
}

/// `address`'s whole history as the node lists it, newest first, read a page at a time, keeping
/// what `keep` makes of each transaction.
pub async fn account_history<T>(
    client: &Client,
    address: &Address,
    mut keep: impl FnMut(ExecutedTransaction) -> Option<T>,
) -> Result<Vec<T>> {
    let mut kept = Vec::new();
    let mut start_at = None;
    loop {
        let page = within_rpc_timeout(client.blockchain.get_transactions_by_address(
            address.clone(),
            Some(HISTORY_PAGE),
            start_at,
        ))
        .await?
        .data;
        let more = page.len() == usize::from(HISTORY_PAGE);
        start_at = page
            .last()
            .map(|executed| executed.transaction.hash.clone());
        kept.extend(page.into_iter().filter_map(&mut keep));
        if !more {
            return Ok(kept);
        }
    }
}

/// The bridge's locks as far as the node's history goes, and whether it goes back to the bridge's
/// creation. A node that drops old history drops the creation first, and the locks after it.
pub struct BridgeLocks {
    pub locks: Vec<BridgeLock>,
    pub reaches_creation: bool,
}

/// Whether `executed` is the successful creation of a contract of `account_type` at `address`.
pub fn creates_contract(
    executed: &ExecutedTransaction,
    address: &Address,
    account_type: AccountType,
) -> bool {
    let tx = &executed.transaction;
    executed.execution_result
        && tx.to == *address
        && tx.to_type == account_type as u8
        && tx.flags == TransactionFlags::CONTRACT_CREATION.bits()
}

/// Included locks on the bridge account for the EVM bridge `evm_bridge` on chain `evm_chain_id`,
/// read through the account's whole history: successful transfers to it, as a bridge, from
/// another account, with no flags and a payload naming that bridge. That is what the bridge
/// mints, as far as the RPC shows it.
pub async fn bridge_locks(
    client: &Client,
    bridge_address: &Address,
    evm_chain_id: u64,
    evm_bridge: &[u8; 20],
) -> Result<BridgeLocks> {
    let mut reaches_creation = false;
    let locks = account_history(client, bridge_address, |executed| {
        reaches_creation |= creates_contract(&executed, bridge_address, AccountType::Bridge);
        let tx = executed.transaction;
        if !executed.execution_result
            || tx.to != *bridge_address
            || tx.to_type != AccountType::Bridge as u8
            || tx.from == *bridge_address
            || tx.flags != 0
            || !names_evm_bridge(&tx.recipient_data, evm_chain_id, evm_bridge)
        {
            return None;
        }
        let (nonce, destination) = lock_nonce_and_destination(&tx.recipient_data)?;
        Some(BridgeLock {
            block_number: tx.block_number?,
            hash: tx.hash,
            nonce,
            destination,
            value_luna: u64::from(tx.value),
        })
    })
    .await
    .with_context(|| format!("Failed to fetch transactions for the bridge {bridge_address}"))?;
    Ok(BridgeLocks {
        locks,
        reaches_creation,
    })
}

/// The balance of `address`, in luna.
pub async fn account_balance_luna(client: &Client, address: &Address) -> Result<u64> {
    let account = within_rpc_timeout(client.blockchain.get_account_by_address(address.clone()))
        .await
        .with_context(|| format!("Failed to fetch the Nimiq account {address}"))?;
    Ok(u64::from(account.data.balance))
}

/// The owner of the oracle at `address`, or `None` if the address holds no oracle.
pub(crate) async fn oracle_owner(client: &Client, address: &Address) -> Result<Option<Address>> {
    let account = within_rpc_timeout(client.blockchain.get_account_by_address(address.clone()))
        .await
        .with_context(|| format!("Failed to fetch the Nimiq oracle account {address}"))?;
    Ok(match account.data.account_additional_fields {
        AccountAdditionalFields::Oracle { owner, .. } => Some(owner),
        _ => None,
    })
}

/// The most slots the node's `getSlots` returns per call (`MAX_ORACLE_SLOTS_PER_CALL`).
const SLOTS_PER_CALL: u16 = 1000;

/// An oracle contract's slot count and newest written index, `None` before the first write.
pub async fn oracle_header(client: &Client, address: &Address) -> Result<(u16, Option<u64>)> {
    let account = within_rpc_timeout(client.blockchain.get_account_by_address(address.clone()))
        .await
        .with_context(|| format!("Failed to fetch the Nimiq oracle account {address}"))?;

    let AccountAdditionalFields::Oracle {
        hash_count,
        latest_index,
        ..
    } = account.data.account_additional_fields
    else {
        bail!("`{address}` is not an oracle account");
    };
    Ok((hash_count, latest_index))
}

/// The current values of the oracle's slots `start..start + count`. A slot never written holds
/// the zero hash.
pub async fn oracle_slots(
    client: &Client,
    address: &Address,
    start: u16,
    count: u16,
) -> Result<Vec<AnyHash>> {
    let end = start
        .checked_add(count)
        .context("oracle slot range out of bounds")?;
    let mut slots = Vec::with_capacity(count.into());
    let mut from = start;
    while from < end {
        let take = (end - from).min(SLOTS_PER_CALL);
        let chunk = within_rpc_timeout(client.oracle.get_slots(address.clone(), from, take))
            .await
            .with_context(|| {
                format!(
                    "Failed to read slots {from}..{} of the Nimiq oracle {address}",
                    from + take
                )
            })?;
        slots.extend(chunk.data);
        from += take;
    }
    Ok(slots)
}

/// Reads an oracle contract's whole ring together with the index that orders it.
///
/// The slots take more than one call, so a write landing meanwhile would mix two states: the
/// header is read again after them, and the read repeated until it did not move.
pub async fn oracle_snapshot(client: &Client, address: &Address) -> Result<NimiqOracleSnapshot> {
    const ATTEMPTS: usize = 3;
    for _ in 0..ATTEMPTS {
        let (hash_count, latest_index) = oracle_header(client, address).await?;
        // Before the first write there is nothing to read; keep the ring empty, as before.
        let hashes = match latest_index {
            None => Vec::new(),
            Some(_) => oracle_slots(client, address, 0, hash_count).await?,
        };
        if oracle_header(client, address).await? == (hash_count, latest_index) {
            return Ok(NimiqOracleSnapshot {
                hash_count,
                hashes,
                latest_index,
            });
        }
    }
    bail!("the Nimiq oracle {address} kept changing while its slots were read")
}

#[cfg(test)]
mod tests {
    use super::ChainGeometry;

    fn geometry() -> ChainGeometry {
        ChainGeometry {
            genesis_block_number: 200,
            blocks_per_batch: 32,
            blocks_per_epoch: 128,
        }
    }

    #[test]
    fn geometry_places_macro_and_epoch_boundaries() {
        let g = geometry();
        assert_eq!(g.macro_after(201), 232);
        assert_eq!(g.macro_after(232), 232); // a macro height finalizes itself
        assert_eq!(g.macro_after(233), 264);
        assert_eq!(g.epoch_end(201), 328);
        assert_eq!(g.epoch_end(327), 328);
        assert_eq!(g.epoch_end(329), 456); // next epoch
        assert_eq!(g.macro_at_or_before(231), 200);
        assert_eq!(g.macro_at_or_before(232), 232);
        assert_eq!(g.macro_at_or_before(263), 232);
        assert_eq!(g.election_at_or_before(200), 200);
        assert_eq!(g.election_at_or_before(327), 200);
        assert_eq!(g.election_at_or_before(328), 328);
        assert_eq!(g.election_at_or_before(455), 328);
        assert!(g.is_macro_block(232));
        assert!(!g.is_macro_block(233));
        assert!(!g.is_macro_block(168)); // before genesis
        assert!(g.is_election_block(328));
        assert!(!g.is_election_block(296)); // a checkpoint
        assert_eq!(g.batch_at(200), 0);
        assert_eq!(g.batch_at(201), 1);
        assert_eq!(g.batch_at(232), 1);
        assert_eq!(g.batch_at(233), 2);
        assert_eq!(g.macro_block_of(0), 200);
        assert_eq!(g.macro_block_of(4), 328);
    }

    #[test]
    fn a_lock_payload_names_one_evm_chain_and_bridge() {
        let bridge = [0x5f; 20];
        let mut payload = 7u64.to_be_bytes().to_vec(); // nonce
        payload.extend([0x70; 20]); // destination
        payload.extend(31_337u64.to_be_bytes());
        payload.extend(bridge);

        assert!(super::names_evm_bridge(&payload, 31_337, &bridge));
        assert!(!super::names_evm_bridge(&payload, 137, &bridge));
        assert!(!super::names_evm_bridge(&payload, 31_337, &[0x11; 20]));
        assert!(!super::names_evm_bridge(&payload[..28], 31_337, &bridge));

        assert_eq!(
            super::lock_nonce_and_destination(&payload),
            Some((7, [0x70; 20]))
        );
        assert_eq!(super::lock_nonce_and_destination(&payload[..28]), None);
    }

    #[test]
    fn only_the_successful_creation_of_a_contract_creates_it() {
        use nimiq_rpc_client::types::Transaction;

        use super::{AccountType, Address, ExecutedTransaction, TransactionFlags};

        let contract = Address::from([0x5f; 20]);
        let executed =
            |to: &Address, to_type: AccountType, flags: TransactionFlags, ok| ExecutedTransaction {
                transaction: Transaction {
                    to: to.clone(),
                    to_type: to_type as u8,
                    flags: flags.bits(),
                    ..Default::default()
                },
                execution_result: ok,
            };
        let creation = TransactionFlags::CONTRACT_CREATION;

        for (account_type, other_type) in [
            (AccountType::Bridge, AccountType::Oracle),
            (AccountType::Oracle, AccountType::Bridge),
        ] {
            assert!(super::creates_contract(
                &executed(&contract, account_type, creation, true),
                &contract,
                account_type
            ));
            for other in [
                executed(&contract, account_type, creation, false),
                executed(&contract, account_type, TransactionFlags::empty(), true),
                executed(&contract, other_type, creation, true),
                executed(&Address::from([0x11; 20]), account_type, creation, true),
            ] {
                assert!(!super::creates_contract(&other, &contract, account_type));
            }
        }
    }
}
