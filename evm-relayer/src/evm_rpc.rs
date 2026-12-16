//! Shared access to an EVM node over HTTP.

use std::{collections::HashSet, time::Duration};

use anyhow::{anyhow, bail, Context, Result};
use ethers::{
    abi::ethereum_types::BloomInput,
    providers::{Http, Middleware, Provider},
    types::{
        Address, Block, BlockNumber, Bloom, Filter, Log, TransactionReceipt, ValueOrArray, H256,
    },
};
use futures::stream::{self, StreamExt, TryStreamExt};
use tracing::{debug, warn};
use url::Url;

/// How long one request to the EVM node may take. Without a limit, a request sent on a connection
/// that went half-open never returns.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// How long connecting to the EVM node may take.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Requests sent at once when a read takes one per transaction or per block.
const CONCURRENT_REQUESTS: usize = 16;

/// How close to the tip, in blocks, a block's logs are read with its header rather than in a range
/// of block numbers. Behind a load-balanced endpoint each call may reach another backend, and one
/// that has not imported a block yet may answer a range query for it with no logs instead of an
/// error. A backend that trails the one that served the tip by more blocks than this is not caught.
pub const NEAR_TIP_BLOCKS: u64 = 128;

/// An HTTP provider for `rpc_url` whose requests time out.
pub fn provider(rpc_url: &str) -> Result<Provider<Http>> {
    let url = Url::parse(rpc_url).with_context(|| format!("Invalid EVM RPC URL {rpc_url}"))?;
    let client = reqwest::Client::builder()
        .timeout(REQUEST_TIMEOUT)
        .connect_timeout(CONNECT_TIMEOUT)
        .build()
        .context("Failed to build the EVM RPC client")?;
    Ok(Provider::new(Http::new_with_client(url, client)))
}

/// An EVM chain the bridge runs on. On each, a block is final once the node tags it `finalized`:
/// only a failure of the chain's finality reorgs it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EvmChain {
    pub id: u64,
    pub name: &'static str,
    /// How many blocks the finalized block may trail the tip before finality counts as stalled.
    pub stalled_finality_lag: u64,
}

/// Ethereum finalizes a block two to three epochs of 32 slots, 13 to 19 minutes, behind the tip.
const ETHEREUM_STALLED_FINALITY_LAG: u64 = 4 * 32;
/// Polygon's milestones finalize a block within seconds; at two-second blocks, this is 5 minutes.
const POLYGON_STALLED_FINALITY_LAG: u64 = 150;

/// The chains the bridge runs on. The relayer refuses any other.
pub const EVM_CHAINS: [EvmChain; 4] = [
    EvmChain {
        id: 1,
        name: "Ethereum",
        stalled_finality_lag: ETHEREUM_STALLED_FINALITY_LAG,
    },
    EvmChain {
        id: 11_155_111,
        name: "Ethereum Sepolia",
        stalled_finality_lag: ETHEREUM_STALLED_FINALITY_LAG,
    },
    EvmChain {
        id: 137,
        name: "Polygon",
        stalled_finality_lag: POLYGON_STALLED_FINALITY_LAG,
    },
    EvmChain {
        id: 80_002,
        name: "Polygon Amoy",
        stalled_finality_lag: POLYGON_STALLED_FINALITY_LAG,
    },
];

impl EvmChain {
    /// The chain the bridge runs on whose ID is `id`, if any.
    pub fn with_id(id: u64) -> Option<&'static EvmChain> {
        EVM_CHAINS.iter().find(|chain| chain.id == id)
    }
}

/// The chains the bridge runs on, for a message: "Ethereum (1), ...".
pub fn known_chains() -> String {
    EVM_CHAINS
        .iter()
        .map(|chain| format!("{} ({})", chain.name, chain.id))
        .collect::<Vec<_>>()
        .join(", ")
}

/// The newest final block on a chain whose tip, read before, is `tip`: the block the node tags
/// `finalized`, but never past `tip`. A node that refuses the tag, or tags no block with it, fails
/// the read: it may never tag one, and nothing could be committed meanwhile.
pub async fn final_block(provider: &Provider<Http>, tip: u64) -> Result<u64> {
    let number = provider
        .get_block(BlockNumber::Finalized)
        .await
        .context("failed to read the EVM node's finalized block")?
        .and_then(|block| block.number)
        .ok_or_else(|| anyhow!("the EVM node tags no block finalized"))?;
    Ok(number.as_u64().min(tip))
}

/// The logs `filter` selects from block `from` on, and the block they run through: `to`, or an
/// earlier one if the node refuses the whole range.
///
/// Providers cap `eth_getLogs` by range or by result count, so a refused range is halved until one
/// is served. A single block can hold more logs than a count cap allows, so its logs are then read
/// from its receipts, which no such cap limits.
pub async fn get_logs(
    provider: &Provider<Http>,
    filter: &Filter,
    from: u64,
    to: u64,
) -> Result<(Vec<Log>, u64)> {
    let mut to = to;
    loop {
        let range = filter.clone().from_block(from).to_block(to);
        match provider.get_logs(&range).await {
            Ok(logs) => return Ok((logs, to)),
            Err(error) if to > from => {
                let narrower = from + (to - from) / 2;
                warn!(
                    from,
                    to,
                    retry_to = narrower,
                    %error,
                    "The EVM node refused a log query; retrying with half the range"
                );
                to = narrower;
            }
            Err(error) => {
                warn!(
                    block = from,
                    %error,
                    "The EVM node refused one block's logs; reading them from its receipts"
                );
                let logs = block_logs(provider, filter, from).await.with_context(|| {
                    format!(
                        "failed to read block {from}'s logs from its receipts, after eth_getLogs \
                         refused them: {error}"
                    )
                })?;
                return Ok((logs, from));
            }
        }
    }
}

/// The logs `filter` selects from block `from` through `to`, on a chain whose tip, read before, is
/// `tip`; the block they run through, `to` or an earlier one if a block cannot be read; and that
/// block's hash, if it was read with its header.
///
/// Blocks more than [`NEAR_TIP_BLOCKS`] below the tip are read in ranges, as [`get_logs`] reads
/// them. Newer ones are read block by block, each with its header, as [`header_checked_logs`]
/// reads them. The logs end before the first block that cannot be read; if that is `from`, the
/// read fails.
pub async fn get_final_logs(
    provider: &Provider<Http>,
    filter: &Filter,
    from: u64,
    to: u64,
    tip: u64,
) -> Result<(Vec<Log>, u64, Option<H256>)> {
    let near_tip = (tip + 1).saturating_sub(NEAR_TIP_BLOCKS);
    let (mut logs, mut through, mut next) = (Vec::new(), None, from);
    if from < near_tip {
        let (range_logs, read_to) = get_logs(provider, filter, from, to.min(near_tip - 1)).await?;
        if read_to == to || read_to < near_tip - 1 {
            return Ok((range_logs, read_to, None));
        }
        (logs, through, next) = (range_logs, Some((read_to, None)), read_to + 1);
    }
    let mut reads = stream::iter(next..=to)
        .map(|block| async move { (block, header_checked_logs(provider, filter, block).await) })
        .buffered(CONCURRENT_REQUESTS);
    while let Some((block, read)) = reads.next().await {
        match (read, through) {
            (Ok((block_logs, hash)), _) => {
                logs.extend(block_logs);
                through = Some((block, Some(hash)));
            }
            (Err(error), Some((through, hash))) => {
                warn!(
                    block,
                    error = format!("{error:#}"),
                    "Could not read a block's logs; the scan ends before it"
                );
                return Ok((logs, through, hash));
            }
            (Err(error), None) => return Err(error),
        }
    }
    Ok((logs, to, through.and_then(|(_, hash)| hash)))
}

/// The logs `filter` selects in `block`, and the block's hash. Its header is read first, and a
/// node that does not have the block fails there. A block whose bloom filter rules the logs out
/// holds none. Otherwise they are asked for by the block's hash, which a node that does not have
/// the block fails, as geth and bor do; one that answers no logs instead is not caught. A refused
/// query is answered from the block's receipts, as [`receipt_logs`] reads them.
async fn header_checked_logs(
    provider: &Provider<Http>,
    filter: &Filter,
    block: u64,
) -> Result<(Vec<Log>, H256)> {
    let header = provider
        .get_block(block)
        .await
        .with_context(|| format!("failed to read block {block}"))?
        .ok_or_else(|| anyhow!("the EVM node has no block {block}"))?;
    let hash = header
        .hash
        .ok_or_else(|| anyhow!("the EVM node gave block {block} without its hash"))?;
    if header
        .logs_bloom
        .is_some_and(|bloom| !bloom_may_match(&bloom, filter))
    {
        return Ok((Vec::new(), hash));
    }
    match provider.get_logs(&filter.clone().at_block_hash(hash)).await {
        Ok(logs) => {
            if let Some(log) = logs.iter().find(|log| log.block_hash != Some(hash)) {
                bail!(
                    "the EVM node gave a log of block {:?} for block {block} ({hash:?})",
                    log.block_hash
                );
            }
            let logs = logs
                .into_iter()
                .filter(|log| log_matches(filter, log))
                .collect();
            Ok((logs, hash))
        }
        Err(error) => {
            warn!(
                block,
                %error,
                "The EVM node refused one block's logs; reading them from its receipts"
            );
            let logs = receipt_logs(provider, filter, &header)
                .await
                .with_context(|| {
                    format!(
                        "failed to read block {block}'s logs from its receipts, after eth_getLogs \
                         refused them by its hash: {error}"
                    )
                })?;
            Ok((logs, hash))
        }
    }
}

/// The logs `filter` selects in `block`, read from its receipts, as [`receipt_logs`] reads them.
async fn block_logs(provider: &Provider<Http>, filter: &Filter, block: u64) -> Result<Vec<Log>> {
    let header = provider
        .get_block(block)
        .await?
        .ok_or_else(|| anyhow!("the EVM node has no block {block}"))?;
    receipt_logs(provider, filter, &header).await
}

/// The logs `filter` selects in the block `header` heads, read from its receipts: all at once if
/// the node serves `eth_getBlockReceipts`, else one transaction at a time. Every receipt must be of
/// that block, and every transaction the header lists must have one, so a node that does not have
/// the block fails.
async fn receipt_logs(
    provider: &Provider<Http>,
    filter: &Filter,
    header: &Block<H256>,
) -> Result<Vec<Log>> {
    let number = header
        .number
        .ok_or_else(|| anyhow!("the EVM node gave a block without its number"))?;
    let receipts = match provider.get_block_receipts(number).await {
        Ok(receipts) => receipts,
        Err(error) => {
            debug!(block = %number, %error, "No eth_getBlockReceipts; reading each transaction's receipt");
            transaction_receipts(provider, &header.transactions).await?
        }
    };
    let receipted: HashSet<H256> = receipts
        .iter()
        .map(|receipt| receipt.transaction_hash)
        .collect();
    if let Some(missing) = header
        .transactions
        .iter()
        .find(|transaction| !receipted.contains(transaction))
    {
        bail!("the EVM node gave no receipt for transaction {missing:?} of block {number}");
    }
    let mut logs = Vec::new();
    for receipt in receipts {
        if receipt.block_hash != header.hash {
            bail!(
                "the EVM node gave a receipt of block {:?} for block {number} ({:?})",
                receipt.block_hash,
                header.hash
            );
        }
        logs.extend(
            receipt
                .logs
                .into_iter()
                .filter(|log| log_matches(filter, log)),
        );
    }
    Ok(logs)
}

/// The receipts of `transactions`, in their order.
async fn transaction_receipts(
    provider: &Provider<Http>,
    transactions: &[H256],
) -> Result<Vec<TransactionReceipt>> {
    stream::iter(transactions.iter().copied())
        .map(|hash| async move {
            provider
                .get_transaction_receipt(hash)
                .await?
                .ok_or_else(|| anyhow!("the EVM node has no receipt for {hash:?}"))
        })
        .buffered(CONCURRENT_REQUESTS)
        .try_collect()
        .await
}

/// Whether `filter`'s addresses and topics select a log, as `eth_getLogs` applies them: one of the
/// addresses, and at each position one of the topics, an empty or absent set matching anything.
/// `address` says whether the log has an address, and `topic` whether it has a topic at a position.
fn filter_selects(
    filter: &Filter,
    address: impl Fn(&Address) -> bool,
    topic: impl Fn(usize, &H256) -> bool,
) -> bool {
    let address = match &filter.address {
        None => true,
        Some(ValueOrArray::Value(wanted)) => address(wanted),
        Some(ValueOrArray::Array(any)) => any.is_empty() || any.iter().any(&address),
    };
    let at = |position: usize, wanted: &Option<H256>| {
        wanted.is_none_or(|wanted| topic(position, &wanted))
    };
    address
        && filter
            .topics
            .iter()
            .enumerate()
            .all(|(position, wanted)| match wanted {
                None => true,
                Some(ValueOrArray::Value(wanted)) => at(position, wanted),
                Some(ValueOrArray::Array(any)) => {
                    any.is_empty() || any.iter().any(|wanted| at(position, wanted))
                }
            })
}

/// Whether `filter` selects `log`, as `eth_getLogs` applies it.
pub fn log_matches(filter: &Filter, log: &Log) -> bool {
    filter_selects(
        filter,
        |address| log.address == *address,
        |position, topic| log.topics.get(position) == Some(topic),
    )
}

/// Whether a block whose logs' bloom filter is `bloom` may hold a log `filter` selects. False only
/// if it holds none: the filter has an address and every topic of each of the block's logs.
fn bloom_may_match(bloom: &Bloom, filter: &Filter) -> bool {
    let holds = |item: &[u8]| bloom.contains_input(BloomInput::Raw(item));
    filter_selects(
        filter,
        |address| holds(address.as_bytes()),
        |_, topic| holds(topic.as_bytes()),
    )
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use ethers::{contract::EthEvent, types::Address};
    use tokio::sync::Mutex;

    use super::*;
    use crate::{
        contracts::{
            forwarded_filter, verifier_filter, DataForwardedFilter, MintedFilter, SubmittedFilter,
        },
        sim_evm::{spawn_mock_node, SimChain, SimFinalized},
    };

    #[test]
    fn only_the_chains_the_bridge_runs_on_are_known() {
        for (id, name) in [
            (1, "Ethereum"),
            (11_155_111, "Ethereum Sepolia"),
            (137, "Polygon"),
            (80_002, "Polygon Amoy"),
        ] {
            assert_eq!(EvmChain::with_id(id).map(|chain| chain.name), Some(name));
        }
        for unknown in [0, 31_337, 80_001, 17_000] {
            assert_eq!(EvmChain::with_id(unknown), None, "chain {unknown}");
        }
        assert_eq!(
            known_chains(),
            "Ethereum (1), Ethereum Sepolia (11155111), Polygon (137), Polygon Amoy (80002)"
        );
    }

    /// The newest final block is the one the node tags, never past the tip it was read after. A
    /// node that refuses the tag, or tags no block, fails the read.
    #[tokio::test]
    async fn the_final_block_is_the_one_the_node_tags_finalized() {
        let chain = Arc::new(Mutex::new(SimChain::new(1_000)));
        let provider = provider(&spawn_mock_node(Arc::clone(&chain)).await).unwrap();

        chain.lock().await.finalized = SimFinalized::At(936);
        assert_eq!(final_block(&provider, 1_000).await.unwrap(), 936);
        let newest = final_block(&provider, 900).await;
        assert_eq!(newest.unwrap(), 900, "the tip read before bounds it");

        chain.lock().await.finalized = SimFinalized::Refused;
        let error = final_block(&provider, 1_000).await.unwrap_err();
        assert!(
            format!("{error:#}").contains("finalized block not found"),
            "the node's own reason is kept: {error:#}"
        );

        // A block the node does not have: it answers null, as reth does before it finalizes one.
        chain.lock().await.finalized = SimFinalized::At(1_001);
        let error = final_block(&provider, 1_000).await.unwrap_err();
        assert!(error.to_string().contains("tags no block"), "{error:#}");
    }

    /// A header's bloom filter is read as geth and bor build it: for each address and topic, three
    /// bits, each from a pair of bytes of the item's Keccak-256 hash, counted from the filter's
    /// end. It rules a block out only if the block cannot hold the oracle's event.
    #[test]
    fn a_bloom_filter_rules_out_only_blocks_without_the_oracles_event() {
        let geth_bloom = |items: &[&[u8]]| {
            let mut bloom = [0u8; 256];
            for item in items {
                let hash = ethers::utils::keccak256(item);
                for pair in hash[..6].chunks(2) {
                    let bit = (usize::from(pair[0]) << 8 | usize::from(pair[1])) & 2047;
                    bloom[255 - bit / 8] |= 1 << (bit % 8);
                }
            }
            Bloom::from(bloom)
        };
        let (oracle, other) = (Address::repeat_byte(5), Address::repeat_byte(7));
        let (event, other_event) = (DataForwardedFilter::signature(), H256::repeat_byte(1));
        let filter = forwarded_filter(oracle);

        let holds = |items: &[&[u8]]| bloom_may_match(&geth_bloom(items), &filter);
        assert!(holds(&[oracle.as_bytes(), event.as_bytes()]));
        assert!(holds(&[
            other.as_bytes(),
            other_event.as_bytes(),
            oracle.as_bytes(),
            event.as_bytes()
        ]));
        assert!(
            !holds(&[other.as_bytes(), event.as_bytes()]),
            "another contract's event"
        );
        assert!(
            !holds(&[oracle.as_bytes(), other_event.as_bytes()]),
            "another event"
        );
        assert!(!holds(&[]), "a block without logs");
    }

    fn log(address: Address, topic: H256) -> Log {
        Log {
            address,
            topics: vec![topic, H256::repeat_byte(1)],
            ..Default::default()
        }
    }

    /// The receipts fallback filters as the node would: by address and event, either alone not
    /// enough.
    #[test]
    fn logs_from_receipts_match_as_the_node_matches_them() {
        let (oracle, bridge, other) = (
            Address::repeat_byte(5),
            Address::repeat_byte(7),
            Address::repeat_byte(9),
        );
        let forwarded = DataForwardedFilter::signature();
        let filter = forwarded_filter(oracle);
        assert!(log_matches(&filter, &log(oracle, forwarded)));
        assert!(!log_matches(&filter, &log(other, forwarded)));
        assert!(!log_matches(
            &filter,
            &log(oracle, SubmittedFilter::signature())
        ));
        assert!(!log_matches(
            &filter,
            &Log {
                address: oracle,
                ..Default::default()
            }
        ));

        let filter = verifier_filter(oracle, bridge);
        for event in [
            forwarded,
            SubmittedFilter::signature(),
            MintedFilter::signature(),
        ] {
            assert!(log_matches(&filter, &log(oracle, event)));
            assert!(log_matches(&filter, &log(bridge, event)));
            assert!(!log_matches(&filter, &log(other, event)));
        }
        assert!(!log_matches(&filter, &log(oracle, H256::repeat_byte(2))));
        assert!(log_matches(&Filter::new(), &log(other, H256::zero())));
    }
}
