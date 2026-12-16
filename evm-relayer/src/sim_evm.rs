//! A minimal EVM chain that can be reorged, served over JSON-RPC, for the tests of what reads it.

use std::{
    collections::{BTreeMap, HashMap},
    sync::Arc,
};

use ethers::{
    abi::ethereum_types::BloomInput,
    types::{Address, Bloom, Filter, Log, H256},
};
use nimiq_hash::{Hasher, Keccak256Hasher};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    sync::Mutex,
};

use crate::evm_rpc::log_matches;

/// A log, in the block `SimChain` holds it in. Each log is a transaction of its own.
#[derive(Clone)]
pub struct SimLog {
    pub address: Address,
    pub topics: Vec<H256>,
    pub data: Vec<u8>,
    pub log_index: u64,
}

/// A minimal EVM chain that can be reorged. Block hashes are derived from the block number and
/// a per-block fork counter, so rewriting a range changes exactly those hashes — which is what
/// deep-reorg detection keys on.
pub struct SimChain {
    /// The ID `eth_chainId` answers.
    pub chain_id: u64,
    pub tip: u64,
    pub fork_epoch: HashMap<u64, u8>,
    pub logs: BTreeMap<u64, Vec<SimLog>>,
    /// Widest `eth_getLogs` range served, as providers limit it.
    pub max_log_range: Option<u64>,
    /// Most logs one `eth_getLogs` answer holds, as providers limit it.
    pub max_logs: Option<usize>,
    /// Whether `eth_getBlockReceipts` is served; without it, receipts are read one at a time.
    pub block_receipts: bool,
    /// The range of every `eth_getLogs` query asked by block number, served or not.
    pub log_queries: Vec<(u64, u64)>,
    /// The block of every `eth_getLogs` query asked by block hash and served.
    pub hash_log_queries: Vec<u64>,
    /// The newest block the node's log reads know, as a backend behind a load balancer that has not
    /// imported later blocks yet, while another serves the headers: a range query answers no logs
    /// past it, and a later block's logs by hash and its receipts are unknown.
    pub logs_head: Option<u64>,
    /// The block the node tags `finalized`.
    pub finalized: SimFinalized,
    /// What `eth_call` answers, by contract and selector. A call to any other contract or selector
    /// answers no data, as an address without code does.
    pub calls: HashMap<(Address, [u8; 4]), SimCall>,
    /// Whether every `eth_call` fails, as a node that cannot serve it does.
    pub calls_fail: bool,
}

/// What a `SimChain` answers an `eth_call` with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SimCall {
    /// This return data.
    Returns(Vec<u8>),
    /// A revert.
    Reverts,
}

/// How far below the tip a `SimChain` tags blocks finalized unless told otherwise.
pub const FINALIZED_DEPTH: u64 = 128;

/// The block a mock node tags `finalized`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SimFinalized {
    /// This many blocks below the tip, or block 0 while the chain is shorter, as anvil does.
    BelowTip(u64),
    /// This block.
    At(u64),
    /// None: the node refuses the tag.
    Refused,
}

impl SimChain {
    pub fn new(tip: u64) -> Self {
        Self {
            chain_id: 80_002,
            tip,
            fork_epoch: HashMap::new(),
            logs: BTreeMap::new(),
            max_log_range: None,
            max_logs: None,
            block_receipts: true,
            log_queries: Vec::new(),
            hash_log_queries: Vec::new(),
            logs_head: None,
            finalized: SimFinalized::BelowTip(FINALIZED_DEPTH),
            calls: HashMap::new(),
            calls_fail: false,
        }
    }

    pub fn block_hash(&self, block: u64) -> Option<[u8; 32]> {
        if block > self.tip {
            return None;
        }
        let mut preimage = [0u8; 9];
        preimage[..8].copy_from_slice(&block.to_be_bytes());
        preimage[8] = self.fork_epoch.get(&block).copied().unwrap_or(0);
        Some(Keccak256Hasher::default().digest(&preimage).into())
    }

    pub fn add_log(&mut self, block: u64, log: SimLog) {
        self.logs.entry(block).or_default().push(log);
    }

    /// Rewrites history from `from` onwards: every block at or above it gets a new hash and
    /// its logs are dropped, as a reorg that replaces those blocks would.
    pub fn reorg_from(&mut self, from: u64, new_tip: u64) {
        for block in from..=self.tip.max(new_tip) {
            *self.fork_epoch.entry(block).or_insert(0) += 1;
        }
        self.logs.retain(|block, _| *block < from);
        self.tip = new_tip;
    }

    /// The logs of `block`.
    fn block_logs(&self, block: u64) -> impl Iterator<Item = &SimLog> {
        self.logs.get(&block).into_iter().flatten()
    }

    /// Whether the node's log reads know `block`.
    fn logs_known(&self, block: u64) -> bool {
        block <= self.tip && self.logs_head.is_none_or(|head| block <= head)
    }

    /// The bloom filter of `block`'s logs: their addresses and topics.
    fn logs_bloom(&self, block: u64) -> Bloom {
        let mut bloom = Bloom::zero();
        for log in self.block_logs(block) {
            bloom.accrue(BloomInput::Raw(log.address.as_bytes()));
            for topic in &log.topics {
                bloom.accrue(BloomInput::Raw(topic.as_bytes()));
            }
        }
        bloom
    }
}

fn parse_block_tag(value: &serde_json::Value, chain: &SimChain) -> Result<u64, String> {
    Ok(match value.as_str() {
        Some("latest") | Some("pending") | None => chain.tip,
        Some("earliest") => 0,
        Some("finalized") => match chain.finalized {
            SimFinalized::BelowTip(depth) => chain.tip.saturating_sub(depth),
            SimFinalized::At(block) => block,
            SimFinalized::Refused => return Err("finalized block not found".to_string()),
        },
        Some(hex) => u64::from_str_radix(hex.trim_start_matches("0x"), 16).unwrap_or(chain.tip),
    })
}

/// The subset of `eth_getBlockByNumber`'s response ethers insists on. Everything the monitor
/// does not read is zeroed.
fn block_json(chain: &SimChain, number: u64, hash: [u8; 32]) -> serde_json::Value {
    let zero_hash = format!("0x{}", "00".repeat(32));
    let transactions: Vec<_> = chain
        .block_logs(number)
        .map(|log| format!("0x{}", hex::encode(tx_hash(number, log.log_index))))
        .collect();
    serde_json::json!({
        "number": format!("0x{number:x}"),
        "hash": format!("0x{}", hex::encode(hash)),
        "parentHash": zero_hash,
        "sha3Uncles": zero_hash,
        "stateRoot": zero_hash,
        "transactionsRoot": zero_hash,
        "receiptsRoot": zero_hash,
        "logsBloom": format!("0x{}", hex::encode(chain.logs_bloom(number).as_bytes())),
        "miner": "0x0000000000000000000000000000000000000000",
        "difficulty": "0x0",
        "totalDifficulty": "0x0",
        "extraData": "0x",
        "size": "0x0",
        "gasLimit": "0x0",
        "gasUsed": "0x0",
        "timestamp": "0x0",
        "uncles": [],
        "transactions": transactions,
        "nonce": "0x0000000000000000",
        "mixHash": zero_hash,
    })
}

/// The hash of the transaction that emitted the log at `log_index` of `block`.
pub fn tx_hash(block: u64, log_index: u64) -> [u8; 32] {
    let mut tx_hash = [0u8; 32];
    tx_hash[..8].copy_from_slice(&block.to_be_bytes());
    tx_hash[8..16].copy_from_slice(&log_index.to_be_bytes());
    tx_hash
}

fn log_json(block: u64, block_hash: [u8; 32], log: &SimLog) -> serde_json::Value {
    serde_json::json!({
        "address": format!("{:?}", log.address),
        "topics": log.topics.iter().map(|topic| format!("{topic:?}")).collect::<Vec<_>>(),
        "data": format!("0x{}", hex::encode(&log.data)),
        "blockNumber": format!("0x{block:x}"),
        "blockHash": format!("0x{}", hex::encode(block_hash)),
        "transactionHash": format!("0x{}", hex::encode(tx_hash(block, log.log_index))),
        "transactionIndex": "0x0",
        "logIndex": format!("0x{:x}", log.log_index),
        "removed": false,
    })
}

/// The receipt of the transaction that emitted `log`.
fn receipt_json(block: u64, block_hash: [u8; 32], log: &SimLog) -> serde_json::Value {
    serde_json::json!({
        "transactionHash": format!("0x{}", hex::encode(tx_hash(block, log.log_index))),
        "transactionIndex": "0x0",
        "blockHash": format!("0x{}", hex::encode(block_hash)),
        "blockNumber": format!("0x{block:x}"),
        "from": "0x0000000000000000000000000000000000000000",
        "to": format!("{:?}", log.address),
        "cumulativeGasUsed": "0x0",
        "gasUsed": "0x0",
        "contractAddress": null,
        "logs": [log_json(block, block_hash, log)],
        "status": "0x1",
        "logsBloom": format!("0x{}", "00".repeat(256)),
        "type": "0x2",
        "effectiveGasPrice": "0x0",
    })
}

/// Whether the JSON filter `filter` selects `log`, as a node applies it.
fn selects(filter: &serde_json::Value, log: &SimLog) -> bool {
    let filter: Filter = serde_json::from_value(filter.clone()).expect("a log filter");
    let log = Log {
        address: log.address,
        topics: log.topics.clone(),
        ..Default::default()
    };
    log_matches(&filter, &log)
}

fn handle_rpc(
    chain: &mut SimChain,
    method: &str,
    params: &serde_json::Value,
) -> Result<serde_json::Value, String> {
    Ok(match method {
        "eth_chainId" => serde_json::json!(format!("0x{:x}", chain.chain_id)),
        "eth_blockNumber" => serde_json::json!(format!("0x{:x}", chain.tip)),
        "eth_getBlockByNumber" => {
            let block = parse_block_tag(&params[0], chain)?;
            match chain.block_hash(block) {
                Some(hash) => block_json(chain, block, hash),
                None => serde_json::Value::Null,
            }
        }
        "eth_getLogs" if params[0]["blockHash"].is_string() => {
            let filter = &params[0];
            let wanted = filter["blockHash"]
                .as_str()
                .unwrap_or_default()
                .to_lowercase();
            let (block, hash) = (0..=chain.tip)
                .filter(|block| chain.logs_known(*block))
                .filter_map(|block| chain.block_hash(block).map(|hash| (block, hash)))
                .find(|(_, hash)| format!("0x{}", hex::encode(hash)) == wanted)
                .ok_or_else(|| format!("unknown block {wanted}"))?;
            chain.hash_log_queries.push(block);
            let logs: Vec<_> = chain
                .block_logs(block)
                .filter(|log| selects(filter, log))
                .map(|log| log_json(block, hash, log))
                .collect();
            if chain.max_logs.is_some_and(|max| logs.len() > max) {
                return Err(format!("query returned more than {} results", logs.len()));
            }
            serde_json::json!(logs)
        }
        "eth_getLogs" => {
            let filter = &params[0];
            let from = parse_block_tag(&filter["fromBlock"], chain)?;
            let to = parse_block_tag(&filter["toBlock"], chain)?;
            chain.log_queries.push((from, to));
            if chain.max_log_range.is_some_and(|max| to - from + 1 > max) {
                return Err(format!("block range {from}..={to} is too wide"));
            }
            let known = chain.logs_head.unwrap_or(to).min(to);
            let logs: Vec<_> = chain
                .logs
                .range(from..)
                .take_while(|(block, _)| **block <= known)
                .flat_map(|(block, logs)| {
                    let hash = chain.block_hash(*block).unwrap_or_default();
                    logs.iter()
                        .filter(|log| selects(filter, log))
                        .map(move |log| log_json(*block, hash, log))
                })
                .collect();
            if chain.max_logs.is_some_and(|max| logs.len() > max) {
                return Err(format!("query returned more than {} results", logs.len()));
            }
            serde_json::json!(logs)
        }
        "eth_getBlockReceipts" if chain.block_receipts => {
            let block = parse_block_tag(&params[0], chain)?;
            if !chain.logs_known(block) {
                return Ok(serde_json::Value::Null);
            }
            let hash = chain.block_hash(block).unwrap_or_default();
            let receipts: Vec<_> = chain
                .block_logs(block)
                .map(|log| receipt_json(block, hash, log))
                .collect();
            serde_json::json!(receipts)
        }
        "eth_getBlockReceipts" => {
            return Err("the method eth_getBlockReceipts does not exist".into())
        }
        "eth_getTransactionReceipt" => {
            let wanted = params[0].as_str().unwrap_or_default().to_lowercase();
            chain
                .logs
                .iter()
                .flat_map(|(block, logs)| logs.iter().map(move |log| (*block, log)))
                .find(|(block, log)| {
                    chain.logs_known(*block)
                        && format!("0x{}", hex::encode(tx_hash(*block, log.log_index))) == wanted
                })
                .map_or(serde_json::Value::Null, |(block, log)| {
                    receipt_json(block, chain.block_hash(block).unwrap_or_default(), log)
                })
        }
        "eth_call" if chain.calls_fail => return Err("the node is overloaded".into()),
        "eth_call" => {
            let call = &params[0];
            let to: Address = call["to"].as_str().unwrap_or_default().parse().unwrap();
            let data = call["data"].as_str().or(call["input"].as_str());
            let data = hex::decode(data.unwrap_or_default().trim_start_matches("0x")).unwrap();
            let selector: [u8; 4] = data[..4].try_into().unwrap();
            match chain.calls.get(&(to, selector)) {
                Some(SimCall::Returns(output)) => {
                    serde_json::json!(format!("0x{}", hex::encode(output)))
                }
                Some(SimCall::Reverts) => return Err("execution reverted".into()),
                None => serde_json::json!("0x"),
            }
        }
        other => panic!("mock EVM node received an unexpected method: {other}"),
    })
}

/// Serves `chain` over JSON-RPC until the test drops. Returns the URL to point the monitor at.
pub async fn spawn_mock_node(chain: Arc<Mutex<SimChain>>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());

    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                return;
            };
            let chain = Arc::clone(&chain);
            tokio::spawn(async move {
                let mut buffer = Vec::new();
                let mut chunk = [0u8; 4096];
                loop {
                    let Ok(read) = socket.read(&mut chunk).await else {
                        return;
                    };
                    if read == 0 {
                        return;
                    }
                    buffer.extend_from_slice(&chunk[..read]);

                    // Serve every complete request sitting in the buffer; reqwest keeps the
                    // connection alive and reuses it across calls.
                    while let Some(body) = take_request(&mut buffer) {
                        let request: serde_json::Value = match serde_json::from_slice(&body) {
                            Ok(request) => request,
                            Err(_) => return,
                        };
                        let result = {
                            let mut chain = chain.lock().await;
                            handle_rpc(
                                &mut chain,
                                request["method"].as_str().unwrap_or_default(),
                                &request["params"],
                            )
                        };
                        let response = match result {
                            Ok(result) => serde_json::json!({
                                "jsonrpc": "2.0",
                                "id": request["id"].clone(),
                                "result": result,
                            }),
                            Err(message) => serde_json::json!({
                                "jsonrpc": "2.0",
                                "id": request["id"].clone(),
                                "error": { "code": -32005, "message": message },
                            }),
                        };
                        let payload = response.to_string();
                        let http = format!(
                            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{}",
                            payload.len(),
                            payload
                        );
                        if socket.write_all(http.as_bytes()).await.is_err() {
                            return;
                        }
                    }
                }
            });
        }
    });

    url
}

/// Splits one complete HTTP request off the front of `buffer`, returning its body.
fn take_request(buffer: &mut Vec<u8>) -> Option<Vec<u8>> {
    let text = String::from_utf8_lossy(buffer).to_string();
    let header_end = text.find("\r\n\r\n")? + 4;
    let length: usize = text[..header_end]
        .lines()
        .find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.trim()
                .eq_ignore_ascii_case("content-length")
                .then(|| value.trim().parse().ok())?
        })
        .unwrap_or(0);
    if buffer.len() < header_end + length {
        return None;
    }
    let body = buffer[header_end..header_end + length].to_vec();
    buffer.drain(..header_end + length);
    Some(body)
}
