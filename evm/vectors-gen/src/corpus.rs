//! A corpus of mutated locks and history-tree proofs, each with core-rs's verdict, so the EVM lock
//! parser and MMR verifier can be checked against core-rs on inputs nobody wrote by hand. A mutant
//! is stored as its base and the edits that make it; the tests apply them the same way.
//!
//! A historic transaction is a lock when core-rs decodes it, serializes it back to the same bytes
//! (so no non-canonical varint and no trailing byte) and it is a successful Extended transaction
//! to the bridge, of recipient type Bridge, with 56 bytes of recipient data and no flags, from
//! another sender. Bytes core-rs cannot decode, or decodes but serializes otherwise, are never a
//! history-tree leaf, since every leaf is the serialization of a transaction core-rs executed.

use nimiq_hash::Blake2bHash;
use nimiq_keys::Address;
use nimiq_mmr::mmr::proof::Proof;
use nimiq_primitives::account::AccountType;
use nimiq_serde::{Deserialize, Serialize};
use nimiq_transaction::{
    historic_transaction::{HistoricTransaction, HistoricTransactionData},
    history_proof::HistoryTreeProof,
    ExecutedTransaction, TransactionFormat,
};
use serde_json::{json, Value};

use bridge_vectors_gen::hex0x;

/// Mutants made of each lock base.
const LOCK_MUTANTS: usize = 100;
/// Mutants made of each proof base.
const PROOF_MUTANTS: usize = 12;
/// Byte values that sit on the edges of the encoding: zero, one, the bridge's account type, the
/// largest one-byte varint, a varint continuation, and all ones.
const EDGE_BYTES: [u8; 6] = [0x00, 0x01, 0x05, 0x7f, 0x80, 0xff];
/// The network ID, the block number and time and the three tags start every historic transaction
/// within these bytes.
const HEAD: usize = 16;

/// SplitMix64, so the corpus is the same on every run and platform. Not `rand`, which the examples
/// use: it does not promise that `StdRng` and `SmallRng` give the same numbers from one release to
/// the next, and a breaking release may change how it samples a range. A core-rs bump can move it
/// in the lockfile, so a new release of it could rewrite the whole corpus and hide the verdicts
/// core-rs changed.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    /// A number below `n`, which must not be zero.
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }

    fn bytes(&mut self, n: usize) -> Vec<u8> {
        (0..n).map(|_| self.next() as u8).collect()
    }

    fn hash(&mut self) -> Blake2bHash {
        Blake2bHash(self.bytes(32).try_into().unwrap())
    }

    /// One of `options`, which must not be empty.
    fn pick<T: Copy>(&mut self, options: &[T]) -> T {
        options[self.below(options.len())]
    }
}

// --- Locks -------------------------------------------------------------------------------------

/// An edit of a byte string. In JSON: `["set", at, byte]`, `["ins", at, "0x…"]`, `["del", at, n]`
/// and `["cut", length]`.
enum ByteEdit {
    Set(usize, u8),
    Insert(usize, Vec<u8>),
    Delete(usize, usize),
    Cut(usize),
}

impl ByteEdit {
    /// A random edit of a byte string of `len` bytes, at least one.
    fn random(rng: &mut Rng, len: usize) -> Self {
        match rng.below(7) {
            0 => Self::Set(rng.below(len), rng.next() as u8),
            1 => Self::Set(rng.below(len), rng.pick(&EDGE_BYTES)),
            2 => Self::Set(rng.below(len.min(HEAD)), rng.pick(&EDGE_BYTES)),
            3 => {
                let n = 1 + rng.below(3);
                Self::Insert(rng.below(len + 1), rng.bytes(n))
            }
            4 => {
                let at = rng.below(len);
                Self::Delete(at, (1 + rng.below(3)).min(len - at))
            }
            5 => Self::Cut(rng.below(len)),
            _ => {
                let n = 1 + rng.below(3);
                Self::Insert(len, rng.bytes(n))
            }
        }
    }

    fn apply(&self, bytes: &mut Vec<u8>) {
        match self {
            Self::Set(at, value) => bytes[*at] = *value,
            Self::Insert(at, inserted) => {
                bytes.splice(*at..*at, inserted.iter().copied());
            }
            Self::Delete(at, n) => {
                bytes.drain(*at..*at + *n);
            }
            Self::Cut(len) => bytes.truncate(*len),
        }
    }

    fn json(&self) -> Value {
        match self {
            Self::Set(at, value) => json!(["set", at, value]),
            Self::Insert(at, inserted) => json!(["ins", at, hex0x(inserted)]),
            Self::Delete(at, n) => json!(["del", at, n]),
            Self::Cut(len) => json!(["cut", len]),
        }
    }
}

/// What the EVM parser must read from `hist` if it is a lock to `bridge`, or `None`. The u64
/// fields are decimal strings: JavaScript numbers do not hold them exactly.
fn lock_fields(hist: &HistoricTransaction, bridge: &Address) -> Option<Value> {
    let HistoricTransactionData::Basic(ExecutedTransaction::Ok(tx)) = &hist.data else {
        return None;
    };
    let is_lock = tx.format() == TransactionFormat::Extended
        && tx.recipient_type == AccountType::Bridge
        && tx.recipient_data.len() == 56
        && tx.flags.is_empty()
        && &tx.recipient == bridge
        && &tx.sender != bridge;
    if !is_lock {
        return None;
    }
    let data = &tx.recipient_data;
    let u64_at = |at: usize| u64::from_be_bytes(data[at..at + 8].try_into().unwrap()).to_string();
    Some(json!({
        "historicNetworkId": hist.network_id as u8,
        "blockNumber": hist.block_number,
        "blockTime": hist.block_time.to_string(),
        "sender": format!("0x{}", tx.sender.to_hex()),
        "recipient": format!("0x{}", tx.recipient.to_hex()),
        "value": u64::from(tx.value).to_string(),
        "fee": u64::from(tx.fee).to_string(),
        "validityStartHeight": tx.validity_start_height,
        "networkId": tx.network_id as u8,
        "nonce": u64_at(0),
        "destination": hex0x(&data[8..28]),
        "evmChainId": u64_at(28),
        "evmBridge": hex0x(&data[36..56]),
    }))
}

/// core-rs's verdict on `bytes` as a lock to `bridge`: `("lock", fields)`, `("other", None)` for a
/// historic transaction that is no such lock, or `("undecodable", None)` for bytes that are none.
fn lock_verdict(bytes: &[u8], bridge: &Address) -> (&'static str, Option<Value>) {
    match HistoricTransaction::deserialize_from_vec(bytes) {
        Ok(hist) if hist.serialize_to_vec() == bytes => match lock_fields(&hist, bridge) {
            Some(fields) => ("lock", Some(fields)),
            None => ("other", None),
        },
        _ => ("undecodable", None),
    }
}

/// Mutants of each historic transaction in `bases`, by name, with core-rs's verdicts.
fn lock_corpus(rng: &mut Rng, bases: &[(&str, HistoricTransaction)], bridge: &Address) -> Value {
    let mut mutants = vec![];
    for (b, (_, hist)) in bases.iter().enumerate() {
        let base = hist.serialize_to_vec();
        let mut made = 0;
        while made < LOCK_MUTANTS {
            let mut bytes = base.clone();
            let mut edits = vec![];
            for _ in 0..1 + usize::from(rng.below(4) == 0) {
                if bytes.is_empty() {
                    break;
                }
                let edit = ByteEdit::random(rng, bytes.len());
                edit.apply(&mut bytes);
                edits.push(edit.json());
            }
            if bytes == base {
                continue;
            }
            let (verdict, lock) = lock_verdict(&bytes, bridge);
            let mut mutant = json!({ "base": b, "edits": edits, "verdict": verdict });
            if let Some(lock) = lock {
                mutant["lock"] = lock;
            }
            mutants.push(mutant);
            made += 1;
        }
    }
    json!({
        "bases": bases
            .iter()
            .map(|(name, hist)| json!({ "name": name, "serialized": hex0x(&hist.serialize_to_vec()) }))
            .collect::<Vec<_>>(),
        "mutants": mutants,
    })
}

// --- History-tree proofs -----------------------------------------------------------------------

/// A proof core-rs made and verified, of leaf `leaf_index`, which is `txs[tx]`, against `root`.
pub struct ProofBase {
    /// The index in `txs` of the historic transaction at the proof's leaf.
    pub tx: usize,
    /// The leaf's index among the tree's leaves.
    pub leaf_index: usize,
    /// core-rs's proof of that leaf.
    pub proof: Proof<Blake2bHash>,
    /// The history root the proof verifies against.
    pub root: Blake2bHash,
}

/// A proof as a mutant changes it.
#[derive(Clone, PartialEq)]
struct ProofState {
    tx: usize,
    leaf_index: usize,
    mmr_size: usize,
    nodes: Vec<Blake2bHash>,
}

/// An edit of a proof. In JSON: `["node", i, "0x…"]` and `["add", i, "0x…"]` replace node `i`
/// with a hash or insert one before it, `["copy", i, j]` sets node `i` to node `j`, `["drop", i]`
/// and `["swap", i, j]` remove and exchange nodes, `["size", n]`, `["leaf", n]` and `["tx", t]`
/// set the MMR size, the leaf index and the historic transaction.
enum ProofEdit {
    Node(usize, Blake2bHash),
    Add(usize, Blake2bHash),
    Copy(usize, usize),
    Drop(usize),
    Swap(usize, usize),
    Size(usize),
    Leaf(usize),
    Tx(usize),
}

impl ProofEdit {
    /// A random edit of `state` that changes it, given the sizes of the proofs' trees and the
    /// number of transactions.
    fn random(rng: &mut Rng, state: &ProofState, sizes: &[usize], txs: usize) -> Self {
        let nodes = state.nodes.len();
        loop {
            let edit = match rng.below(8) {
                0 if nodes > 0 => Self::Node(rng.below(nodes), rng.hash()),
                1 => Self::Add(rng.below(nodes + 1), rng.hash()),
                2 if nodes > 1 => Self::Copy(rng.below(nodes), rng.below(nodes)),
                3 if nodes > 0 => Self::Drop(rng.below(nodes)),
                4 if nodes > 1 => Self::Swap(rng.below(nodes), rng.below(nodes)),
                5 => {
                    let size = state.mmr_size;
                    Self::Size(match rng.below(5) {
                        0 => size.saturating_sub(1 + rng.below(2)),
                        1 => size + 1 + rng.below(2),
                        2 => size + 1 + rng.below(64),
                        3 => rng.pick(sizes),
                        _ => rng.below(2 * size + 2),
                    })
                }
                6 => {
                    let leaf = state.leaf_index;
                    Self::Leaf(match rng.below(4) {
                        0 => leaf.saturating_sub(1),
                        1 => leaf + 1,
                        2 => state.mmr_size,
                        _ => rng.below(state.mmr_size + 1),
                    })
                }
                7 => Self::Tx(rng.below(txs)),
                _ => continue,
            };
            let mut changed = state.clone();
            edit.apply(&mut changed);
            if changed != *state {
                return edit;
            }
        }
    }

    fn apply(&self, state: &mut ProofState) {
        match self {
            Self::Node(i, hash) => state.nodes[*i] = hash.clone(),
            Self::Add(i, hash) => state.nodes.insert(*i, hash.clone()),
            Self::Copy(i, j) => state.nodes[*i] = state.nodes[*j].clone(),
            Self::Drop(i) => {
                state.nodes.remove(*i);
            }
            Self::Swap(i, j) => state.nodes.swap(*i, *j),
            Self::Size(n) => state.mmr_size = *n,
            Self::Leaf(n) => state.leaf_index = *n,
            Self::Tx(t) => state.tx = *t,
        }
    }

    fn json(&self) -> Value {
        let hex = |hash: &Blake2bHash| format!("0x{}", hash.to_hex());
        match self {
            Self::Node(i, hash) => json!(["node", i, hex(hash)]),
            Self::Add(i, hash) => json!(["add", i, hex(hash)]),
            Self::Copy(i, j) => json!(["copy", i, j]),
            Self::Drop(i) => json!(["drop", i]),
            Self::Swap(i, j) => json!(["swap", i, j]),
            Self::Size(n) => json!(["size", n]),
            Self::Leaf(n) => json!(["leaf", n]),
            Self::Tx(t) => json!(["tx", t]),
        }
    }
}

/// Whether core-rs verifies `state` against `root`.
fn proof_verdict(state: &ProofState, txs: &[HistoricTransaction], root: &Blake2bHash) -> bool {
    let proof = HistoryTreeProof {
        proof: Proof {
            mmr_size: state.mmr_size,
            nodes: state.nodes.clone(),
        },
        positions: vec![state.leaf_index],
        history: vec![txs[state.tx].clone()],
    };
    proof.verify(root.clone()) == Some(true)
}

/// Mutants of each proof in `bases`, with core-rs's verdicts.
fn proof_corpus(rng: &mut Rng, txs: &[HistoricTransaction], bases: &[ProofBase]) -> Value {
    let mut sizes: Vec<usize> = bases.iter().map(|b| b.proof.mmr_size).collect();
    sizes.sort_unstable();
    sizes.dedup();
    let mut mutants = vec![];
    for (b, base) in bases.iter().enumerate() {
        let original = ProofState {
            tx: base.tx,
            leaf_index: base.leaf_index,
            mmr_size: base.proof.mmr_size,
            nodes: base.proof.nodes.clone(),
        };
        assert!(
            proof_verdict(&original, txs, &base.root),
            "base {b} must verify"
        );
        let mut made = 0;
        while made < PROOF_MUTANTS {
            let mut state = original.clone();
            let mut edits = vec![];
            for _ in 0..1 + usize::from(rng.below(5) == 0) {
                let edit = ProofEdit::random(rng, &state, &sizes, txs.len());
                edit.apply(&mut state);
                edits.push(edit.json());
            }
            if state == original {
                continue;
            }
            let accept = proof_verdict(&state, txs, &base.root);
            mutants.push(json!({ "base": b, "edits": edits, "accept": accept }));
            made += 1;
        }
    }
    json!({
        "txs": txs.iter().map(|tx| hex0x(&tx.serialize_to_vec())).collect::<Vec<_>>(),
        "bases": bases
            .iter()
            .map(|base| json!({
                "tx": base.tx,
                "leafIndex": base.leaf_index,
                "mmrSize": base.proof.mmr_size,
                "nodes": base.proof.nodes.iter().map(|n| format!("0x{}", n.to_hex())).collect::<Vec<_>>(),
                "root": format!("0x{}", base.root.to_hex()),
            }))
            .collect::<Vec<_>>(),
        "mutants": mutants,
    })
}

/// The fuzz corpus: mutants of the lock bases, historic transactions by name, as locks to
/// `bridge`, and of the proof bases, whose leaves are `txs`.
pub fn corpus(
    source: String,
    lock_bases: &[(&str, HistoricTransaction)],
    bridge: &Address,
    txs: &[HistoricTransaction],
    proof_bases: &[ProofBase],
) -> Value {
    let mut rng = Rng(67);
    json!({
        "source": source,
        "note": "Mutants of core-rs's locks and history-tree proofs, each with core-rs's verdict. A mutant is its base and the edits that make it, applied in order. A lock mutant's verdict is lock (with what the parser must read), other (a historic transaction that is no lock to the bridge) or undecodable (bytes no history tree holds).",
        "nimiqBridge": format!("0x{}", bridge.to_hex()),
        "locks": lock_corpus(&mut rng, lock_bases, bridge),
        "proofs": proof_corpus(&mut rng, txs, proof_bases),
    })
}

/// `doc` as JSON with a trailing newline, indented down to `depth` levels and compact below, so
/// that each mutant is one line.
pub fn to_lines(doc: &Value, depth: usize) -> String {
    fn write(out: &mut String, value: &Value, indent: usize, depth: usize) {
        let pad = |n: usize| "  ".repeat(n);
        match value {
            Value::Object(map) if depth > 0 && !map.is_empty() => {
                out.push_str("{\n");
                for (i, (key, item)) in map.iter().enumerate() {
                    out.push_str(&pad(indent + 1));
                    out.push_str(&serde_json::to_string(key).unwrap());
                    out.push_str(": ");
                    write(out, item, indent + 1, depth - 1);
                    out.push_str(if i + 1 < map.len() { ",\n" } else { "\n" });
                }
                out.push_str(&pad(indent));
                out.push('}');
            }
            Value::Array(items) if depth > 0 && !items.is_empty() => {
                out.push_str("[\n");
                for (i, item) in items.iter().enumerate() {
                    out.push_str(&pad(indent + 1));
                    write(out, item, indent + 1, depth - 1);
                    out.push_str(if i + 1 < items.len() { ",\n" } else { "\n" });
                }
                out.push_str(&pad(indent));
                out.push(']');
            }
            _ => out.push_str(&serde_json::to_string(value).unwrap()),
        }
    }
    let mut out = String::new();
    write(&mut out, doc, 0, depth);
    out.push('\n');
    out
}
