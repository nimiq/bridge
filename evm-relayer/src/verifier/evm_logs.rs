//! The EVM logs the verifier reads, kept between watch rounds.

use std::collections::{HashMap, HashSet};

use anyhow::{anyhow, bail, Context, Result};
use ethers::{abi::RawLog, contract::LogMeta, prelude::*};
use nimiq_hash::Blake2bHash;
use tracing::warn;

use super::{
    canonicalize, Change, EvmChange, EvmContract, ObservedMint, ObservedRecord, StoredHeader,
};
use crate::{
    contracts::{
        encode_record, verifier_filter, DataForwardedFilter, MintedFilter, SubmittedFilter,
        MAX_BLOCK_RANGE,
    },
    evm_rpc,
};

/// The logs the verifier reads, from `burns_from_block` on.
#[derive(Debug, Default)]
pub struct EvmLogs {
    /// Records forwarded through the oracle up to the tip, in block-then-log order.
    pub records: Vec<ObservedRecord>,
    /// The headers the oracle stored up to the pinned block, as its `Submitted` logs report them.
    pub headers: Vec<StoredHeader>,
    /// The bridge's `Minted` logs up to the pinned block, in block-then-log order.
    pub mints: Vec<ObservedMint>,
    /// The leaves those logs name.
    pub minted: HashSet<Blake2bHash>,
    /// The highest nonce those logs name for each destination: its `mintNonces` at the pinned
    /// block, since a mint sets it to the nonce it logs.
    pub minted_nonces: HashMap<[u8; 20], u64>,
    /// Every change to the bridge's or the oracle's configuration up to the pinned block, in
    /// block-then-log order.
    pub changes: Vec<EvmChange>,
    /// The pinned block: the stored headers, mints and configuration changes are read up to it.
    pub pinned_block: u64,
}

impl EvmLogs {
    /// Sorts `log` by its contract and event. Stored headers, mints and configuration changes are
    /// kept up to `pinned`.
    fn add(&mut self, log: Log, oracle: Address, bridge: Address, pinned: u64) -> Result<()> {
        let meta = LogMeta::from(&log);
        let (address, topic) = (log.address, log.topics.first().copied());
        let raw = RawLog::from(log);
        let decoded = || format!("failed to decode a log in block {}", meta.block_number);
        if address == oracle && topic == Some(DataForwardedFilter::signature()) {
            let event =
                <DataForwardedFilter as EthEvent>::decode_log(&raw).with_context(decoded)?;
            self.records.push(ObservedRecord::new(
                meta.block_number.as_u64(),
                meta.log_index.as_u64(),
                encode_record(&event),
            ));
            return Ok(());
        }
        if meta.block_number.as_u64() > pinned {
            return Ok(());
        }
        if address == oracle && topic == Some(SubmittedFilter::signature()) {
            let event = <SubmittedFilter as EthEvent>::decode_log(&raw).with_context(decoded)?;
            self.headers.push(StoredHeader {
                index: u64::try_from(event.index)
                    .map_err(|_| anyhow!("a Submitted log names index {}", event.index))?,
                height: event.height,
                block_hash: Blake2bHash::from(event.block_hash),
                new_entry: Blake2bHash::from(event.new_entry),
            });
        } else if address == bridge && topic == Some(MintedFilter::signature()) {
            let event = <MintedFilter as EthEvent>::decode_log(&raw).with_context(decoded)?;
            self.minted.insert(Blake2bHash::from(event.leaf));
            let minted_nonce = self.minted_nonces.entry(event.destination.0).or_default();
            *minted_nonce = (*minted_nonce).max(event.nonce);
            self.mints.push(ObservedMint {
                leaf: Blake2bHash::from(event.leaf),
                destination: event.destination.0,
                nonce: event.nonce,
                amount_luna: event.amount,
            });
        } else {
            let contract = match address {
                _ if address == oracle => EvmContract::EvmOracle,
                _ if address == bridge => EvmContract::Bridge,
                _ => return Ok(()),
            };
            if let Some(change) = Change::from_log(contract, &raw).with_context(decoded)? {
                self.changes.push(EvmChange {
                    block_number: meta.block_number.as_u64(),
                    tx_hash: meta.transaction_hash,
                    change,
                });
            }
        }
        Ok(())
    }

    /// Appends the logs of later blocks.
    fn extend(&mut self, later: EvmLogs) {
        self.records.extend(later.records);
        self.headers.extend(later.headers);
        self.mints.extend(later.mints);
        self.minted.extend(later.minted);
        self.changes.extend(later.changes);
        for (destination, nonce) in later.minted_nonces {
            let minted_nonce = self.minted_nonces.entry(destination).or_default();
            *minted_nonce = (*minted_nonce).max(nonce);
        }
    }
}

/// Every log the verifier reads, kept between watch rounds, so a round reads each block once.
///
/// A round reads from the block after the one the round before was pinned at, unless a reorg has
/// replaced that block since, and then reads every block again. Records past the pinned block are
/// read again each round, as a reorg may still replace them.
#[derive(Debug, Default)]
pub struct EvmLogScan {
    logs: EvmLogs,
    /// The block the last read was pinned at, and its hash then.
    pinned: Option<(u64, H256)>,
}

impl EvmLogScan {
    /// The logs read last.
    pub fn logs(&self) -> &EvmLogs {
        &self.logs
    }

    /// Reads the logs of `oracle` and `bridge` from `from_block` on: records up to `tip`, and
    /// stored headers and mints up to `pinned`, where the state they are compared with is read.
    ///
    /// Records are kept up to `tip`: a root the Nimiq oracle attests can commit to records past the
    /// pinned block, as a relayer whose node is ahead of this one, or finalized a block more
    /// recently, does, and a record past the prefix a root commits to changes nothing. Logs are
    /// read by block number, so a pinned block that a reorg replaced during the read fails it, and
    /// what was read before is kept.
    pub async fn read(
        &mut self,
        provider: &Provider<Http>,
        (oracle, bridge): (Address, Address),
        from_block: u64,
        pinned: (u64, H256),
        tip: u64,
    ) -> Result<()> {
        let mut resume = None;
        if let Some((block, hash)) = self.pinned.filter(|(block, _)| *block <= pinned.0) {
            if block_hash(provider, block).await? == hash {
                resume = Some(block);
            } else {
                warn!(
                    block,
                    "A reorg replaced the block the last round was pinned at; reading every log \
                     again"
                );
            }
        }

        let filter = verifier_filter(oracle, bridge);
        let mut read = EvmLogs::default();
        let mut from = resume.map_or(from_block, |block| block + 1);
        while from <= tip {
            let to = (from + MAX_BLOCK_RANGE - 1).min(tip);
            let (logs, to) = evm_rpc::get_logs(provider, &filter, from, to)
                .await
                .with_context(|| format!("failed to query logs from block {from}"))?;
            for log in logs {
                read.add(log, oracle, bridge, pinned.0)?;
            }
            from = to + 1;
        }
        if block_hash(provider, pinned.0).await? != pinned.1 {
            bail!(
                "EVM block {} was reorganized during the scan, so the logs and the state read at \
                 it may disagree",
                pinned.0
            );
        }

        canonicalize(&mut read.records);
        match resume {
            Some(block) => {
                let kept = self
                    .logs
                    .records
                    .partition_point(|r| r.block_number <= block);
                self.logs.records.truncate(kept);
                self.logs.extend(read);
            }
            None => self.logs = read,
        }
        self.logs.pinned_block = pinned.0;
        self.pinned = Some(pinned);
        Ok(())
    }
}

/// The hash of EVM block `number`.
async fn block_hash(provider: &Provider<Http>, number: u64) -> Result<H256> {
    provider
        .get_block(number)
        .await
        .with_context(|| format!("failed to read EVM block {number}"))?
        .and_then(|block| block.hash)
        .ok_or_else(|| anyhow!("the EVM node has no block {number}"))
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use ethers::abi::{encode, Token};
    use tokio::sync::Mutex;

    use super::*;
    use crate::{
        contracts::OracleSetFilter,
        sim_evm::{spawn_mock_node, SimChain, SimLog},
    };

    const CONTRACTS: (Address, Address) = (H160([0x0A; 20]), H160([0x0B; 20]));
    const FROM: u64 = 100;

    fn forwarded(log_index: u64, data: u8) -> SimLog {
        SimLog {
            address: CONTRACTS.0,
            topics: vec![
                DataForwardedFilter::signature(),
                H256::from(Address::repeat_byte(0xB2)),
            ],
            data: encode(&[Token::Bytes(vec![data; 3])]),
            log_index,
        }
    }

    fn minted(log_index: u64, nonce: u64) -> SimLog {
        SimLog {
            address: CONTRACTS.1,
            topics: vec![
                MintedFilter::signature(),
                H256::from(Address::repeat_byte(0xD0)),
                H256::from_low_u64_be(nonce),
            ],
            data: encode(&[Token::Uint(nonce.into()), Token::Uint(1_000.into())]),
            log_index,
        }
    }

    /// The bridge's `setOracle` log.
    fn oracle_set(log_index: u64, oracle: u8) -> SimLog {
        SimLog {
            address: CONTRACTS.1,
            topics: vec![
                OracleSetFilter::signature(),
                H256::from(Address::repeat_byte(oracle)),
            ],
            data: Vec::new(),
            log_index,
        }
    }

    /// A chain with records, mints and repoints of the bridge in blocks 150 to 450.
    async fn chain() -> (Arc<Mutex<SimChain>>, Provider<Http>) {
        let mut chain = SimChain::new(400);
        for (k, block) in [150u64, 250, 350, 450].into_iter().enumerate() {
            chain.add_log(block, forwarded(0, k as u8));
            chain.add_log(block, minted(1, k as u64 + 1));
            chain.add_log(block, oracle_set(2, k as u8));
        }
        let chain = Arc::new(Mutex::new(chain));
        let url = spawn_mock_node(Arc::clone(&chain)).await;
        (chain, evm_rpc::provider(&url).unwrap())
    }

    async fn pinned_at(chain: &Mutex<SimChain>, block: u64) -> (u64, H256) {
        (block, H256(chain.lock().await.block_hash(block).unwrap()))
    }

    /// What a verifier that keeps nothing reads.
    async fn read_afresh(provider: &Provider<Http>, pinned: (u64, H256), tip: u64) -> EvmLogs {
        let mut scan = EvmLogScan::default();
        scan.read(provider, CONTRACTS, FROM, pinned, tip)
            .await
            .unwrap();
        scan.logs
    }

    fn positions(logs: &EvmLogs) -> Vec<u64> {
        logs.records.iter().map(|r| r.block_number).collect()
    }

    fn assert_same(kept: &EvmLogs, afresh: &EvmLogs) {
        assert_eq!(kept.records, afresh.records);
        assert_eq!(kept.headers, afresh.headers);
        assert_eq!(kept.mints, afresh.mints);
        assert_eq!(kept.minted, afresh.minted);
        assert_eq!(kept.minted_nonces, afresh.minted_nonces);
        assert_eq!(kept.changes, afresh.changes);
        assert_eq!(kept.pinned_block, afresh.pinned_block);
    }

    /// F-01: a watching round reads the blocks after the one the round before was pinned at, and
    /// holds what reading every block would.
    #[tokio::test]
    async fn a_watching_round_reads_only_the_blocks_after_the_last_pinned_one() {
        let (chain, provider) = chain().await;
        let mut scan = EvmLogScan::default();
        let pinned = pinned_at(&chain, 300).await;
        scan.read(&provider, CONTRACTS, FROM, pinned, 400)
            .await
            .unwrap();
        assert_eq!(positions(scan.logs()), [150, 250, 350]);
        assert_eq!(
            scan.logs().mints.len(),
            2,
            "mints past the pinned block wait"
        );
        let repoints: Vec<_> = scan.logs().changes.iter().map(|c| c.block_number).collect();
        assert_eq!(repoints, [150, 250], "so do configuration changes");
        assert_eq!(scan.logs().pinned_block, 300);

        chain.lock().await.tip = 500;
        chain.lock().await.log_queries.clear();
        let pinned = pinned_at(&chain, 450).await;
        scan.read(&provider, CONTRACTS, FROM, pinned, 500)
            .await
            .unwrap();
        assert_eq!(positions(scan.logs()), [150, 250, 350, 450]);
        assert_eq!(chain.lock().await.log_queries, [(301, 500)]);
        assert_eq!(scan.logs().pinned_block, 450);

        assert_same(scan.logs(), &read_afresh(&provider, pinned, 500).await);
    }

    /// A reorg that replaced the block the round before was pinned at has the round read every
    /// block again, so nothing it replaced is kept.
    #[tokio::test]
    async fn a_reorg_below_the_last_pinned_block_reads_every_block_again() {
        let (chain, provider) = chain().await;
        let mut scan = EvmLogScan::default();
        let pinned = pinned_at(&chain, 300).await;
        scan.read(&provider, CONTRACTS, FROM, pinned, 400)
            .await
            .unwrap();

        {
            let mut chain = chain.lock().await;
            chain.reorg_from(200, 500);
            chain.add_log(260, forwarded(0, 9));
            chain.add_log(260, minted(1, 9));
        }
        let pinned = pinned_at(&chain, 450).await;
        scan.read(&provider, CONTRACTS, FROM, pinned, 500)
            .await
            .unwrap();
        assert_eq!(positions(scan.logs()), [150, 260]);
        assert_same(scan.logs(), &read_afresh(&provider, pinned, 500).await);
    }

    /// A read the pinned block's reorg fails keeps what was read before it.
    #[tokio::test]
    async fn a_failed_read_keeps_what_the_round_before_read() {
        let (chain, provider) = chain().await;
        let mut scan = EvmLogScan::default();
        let pinned = pinned_at(&chain, 300).await;
        scan.read(&provider, CONTRACTS, FROM, pinned, 400)
            .await
            .unwrap();

        let stale = (450, H256::repeat_byte(1));
        chain.lock().await.tip = 500;
        let error = scan
            .read(&provider, CONTRACTS, FROM, stale, 500)
            .await
            .expect_err("the pinned block is not the chain's");
        assert!(error.to_string().contains("reorganized"), "{error}");
        assert_eq!(positions(scan.logs()), [150, 250, 350]);
        assert_eq!(scan.pinned, Some(pinned));
    }

    /// F-01: a block holding more logs than the node answers with is read from its receipts, with
    /// the records, headers and mints in it.
    #[tokio::test]
    async fn a_crowded_block_is_read_from_its_receipts() {
        let (chain, provider) = chain().await;
        {
            let mut chain = chain.lock().await;
            for k in 2..5 {
                chain.add_log(250, forwarded(k, k as u8));
            }
            chain.max_logs = Some(3);
        }
        let pinned = pinned_at(&chain, 300).await;
        let logs = read_afresh(&provider, pinned, 400).await;
        assert_eq!(positions(&logs), [150, 250, 250, 250, 250, 350]);
        assert_eq!(logs.mints.len(), 2);
    }
}
