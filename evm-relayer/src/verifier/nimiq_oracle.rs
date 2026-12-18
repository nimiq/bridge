//! The Nimiq oracle, re-derived from the records forwarded on the EVM chain.
//!
//! A slot is a Merkle node over every value ever written to it (§ 4.1), so the slots alone do not
//! show what was written. The written values come from the oracle's `Update` transactions instead:
//! replayed under the ring rule they must give exactly the slots the oracle holds, and each must be
//! the record-tree root of the observed `DataForwarded` records of the blocks up to some block.

use std::collections::{BTreeSet, HashMap};

use nimiq_hash::Blake2bHash;
use nimiq_keys::Address;
use nimiq_primitives::account::AccountType;
use nimiq_rpc_client::types::ExecutedTransaction;
use nimiq_serde::{Deserialize, DeserializeError};
use nimiq_transaction::{
    account::{htlc_contract::AnyHash, oracle_contract::IncomingOracleTransactionData},
    TransactionFlags,
};
use rayon::prelude::*;

use super::NimiqOwnerChange;
use crate::{
    contracts::{record_leaf, record_root},
    nimiq_rpc::creates_contract,
};

// =================================================================================================
// Source-chain observations
// =================================================================================================

/// A `DataForwarded` log as an independent observer reads it from the source chain.
///
/// `record` is `source ++ data`, the bytes the relayer commits to, reconstructed here from the log
/// itself rather than taken from the relayer, which is the whole point: the relayer is not trusted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ObservedRecord {
    /// EVM block the record was logged in.
    pub block_number: u64,
    /// Position of the log within that block.
    pub log_index: u64,
    /// The record the Merkle leaf commits to.
    pub record: Vec<u8>,
    /// Its leaf, hashed once, when the record is read.
    pub leaf: Blake2bHash,
}

impl ObservedRecord {
    /// A record seen at `(block_number, log_index)`.
    pub fn new(block_number: u64, log_index: u64, record: Vec<u8>) -> Self {
        Self {
            block_number,
            log_index,
            leaf: record_leaf(&record),
            record,
        }
    }

    /// The position of this event in the source chain's own total order.
    fn position(&self) -> (u64, u64) {
        (self.block_number, self.log_index)
    }
}

/// Sorts observations into the source chain's own order, `(block_number, log_index)` ascending,
/// the order the relayer's record tree commits to.
pub fn canonicalize(events: &mut [ObservedRecord]) {
    events.sort_by_key(|event| event.position());
}

/// The roots a relayer may have written: over the records of each block that has any, and of
/// every block before it. The relayer stores a block range's records in one write and commits to
/// all it has stored, so every root it writes covers whole blocks.
///
/// A root costs a hash per record it covers, so roots are kept between rounds, and a round
/// computes only those of blocks it has not seen, in parallel: `n` records cost `n` hashes per new
/// block. Forwarding many records in one block adds one root.
#[derive(Debug, Default)]
pub struct PrefixRoots {
    /// Each observed record's block, in canonical order.
    blocks: Vec<u64>,
    /// Each observed record's leaf, in canonical order.
    leaves: Vec<Blake2bHash>,
    /// The roots, by how many records each covers, ascending.
    roots: Vec<(usize, Blake2bHash)>,
}

impl PrefixRoots {
    /// Brings the roots up to `records`, which must be canonically ordered. Roots over a record a
    /// reorg changed since are computed again.
    pub fn update(&mut self, records: &[ObservedRecord]) {
        let same = (self.blocks.iter().zip(&self.leaves))
            .zip(records)
            .take_while(|((block, leaf), record)| {
                **block == record.block_number && **leaf == record.leaf
            })
            .count();
        self.blocks.truncate(same);
        self.leaves.truncate(same);
        self.blocks
            .extend(records[same..].iter().map(|r| r.block_number));
        self.leaves
            .extend(records[same..].iter().map(|r| r.leaf.clone()));

        let blocks = &self.blocks;
        let ends_block = |n: usize| blocks.get(n).is_none_or(|next| *next != blocks[n - 1]);
        self.roots.retain(|&(n, _)| n <= same && ends_block(n));

        let from = self.roots.last().map_or(1, |&(n, _)| n + 1);
        let sizes: Vec<usize> = (from..=self.leaves.len())
            .filter(|&n| ends_block(n))
            .collect();
        let leaves = &self.leaves;
        let roots: Vec<_> = sizes
            .into_par_iter()
            .map(|n| {
                (
                    n,
                    record_root(&leaves[..n]).expect("a block holds a record"),
                )
            })
            .collect();
        self.roots.extend(roots);
    }

    /// The roots, by how many records each covers, ascending.
    pub fn roots(&self) -> &[(usize, Blake2bHash)] {
        &self.roots
    }
}

// =================================================================================================
// Nimiq oracle
// =================================================================================================

/// The Nimiq oracle contract as read over RPC.
#[derive(Debug, Clone)]
pub struct NimiqOracleSnapshot {
    /// Ring buffer capacity, fixed at contract creation.
    pub hash_count: u16,
    /// The ring buffer itself, in storage order; empty before the first write.
    pub hashes: Vec<AnyHash>,
    /// Global index of the newest entry, or `None` if the oracle has never been updated.
    pub latest_index: Option<u64>,
}

impl NimiqOracleSnapshot {
    /// How many values have been written to the oracle.
    pub fn write_count(&self) -> u64 {
        self.latest_index.map_or(0, |latest| latest + 1)
    }
}

/// The transactions of `history` that acted on the oracle at `oracle`, oldest first, each with its
/// data.
///
/// `history` is the oracle's transactions as the node lists them by address, oldest first. Only a
/// successful signaling transaction to an oracle can act on it, and consensus verified its data as
/// oracle data, so one that does not parse is an error. Anything else is skipped, including a
/// basic transfer that reached the address before the oracle was created over it.
fn oracle_actions<'a>(
    oracle: &'a Address,
    history: &'a [ExecutedTransaction],
) -> impl Iterator<
    Item = Result<(&'a ExecutedTransaction, IncomingOracleTransactionData), DeserializeError>,
> + 'a {
    history
        .iter()
        .filter(move |executed| {
            let tx = &executed.transaction;
            executed.execution_result
                && tx.to == *oracle
                && tx.to_type == AccountType::Oracle as u8
                && tx.flags == TransactionFlags::SIGNALING.bits()
        })
        .map(|executed| {
            IncomingOracleTransactionData::deserialize_all(&executed.transaction.recipient_data)
                .map(|data| (executed, data))
        })
}

/// The values `history` wrote to the oracle at `oracle`, oldest first: what its `Update`
/// transactions carry.
pub fn oracle_writes(
    oracle: &Address,
    history: &[ExecutedTransaction],
) -> Result<Vec<AnyHash>, DeserializeError> {
    let mut written = Vec::new();
    for action in oracle_actions(oracle, history) {
        if let (_, IncomingOracleTransactionData::Update { hashes, .. }) = action? {
            written.extend(hashes);
        }
    }
    Ok(written)
}

/// Whether `history` holds the creation of the oracle at `oracle`. A node that drops old history
/// drops the creation first, so only then does `history` hold every change of its owner.
pub fn reaches_oracle_creation(oracle: &Address, history: &[ExecutedTransaction]) -> bool {
    history
        .iter()
        .any(|executed| creates_contract(executed, oracle, AccountType::Oracle))
}

/// Every change of the owner of the oracle at `oracle` in `history`, oldest first: its
/// `ChangeOwner` transactions.
pub fn oracle_owner_changes(
    oracle: &Address,
    history: &[ExecutedTransaction],
) -> Result<Vec<NimiqOwnerChange>, DeserializeError> {
    let mut changes = Vec::new();
    for action in oracle_actions(oracle, history) {
        if let (executed, IncomingOracleTransactionData::ChangeOwner { new_owner, .. }) = action? {
            changes.push(NimiqOwnerChange {
                block_number: executed.transaction.block_number,
                tx_hash: executed.transaction.hash.to_string(),
                new_owner,
            });
        }
    }
    Ok(changes)
}

/// The slots `written` leaves in a fresh oracle of `hash_count` slots: writing the value at index
/// `i` turns slot `i mod n` into `H(slot ++ value)`, the slot being zero on first use (§ 4.1).
/// Empty before the first write, as the contract keeps them.
pub fn replay_ring(hash_count: u16, written: &[AnyHash]) -> Vec<AnyHash> {
    let Some(first) = written.first() else {
        return Vec::new();
    };
    if hash_count == 0 {
        return Vec::new();
    }
    let mut slots = vec![first.zero_of_same_type(); hash_count as usize];
    for (index, value) in written.iter().enumerate() {
        let slot = &mut slots[index % hash_count as usize];
        *slot = slot.digest(value);
    }
    slots
}

/// The node's history holds fewer values than the oracle has written. This says nothing about the
/// oracle: the node keeps too few epochs, or an update was reverted between the reads.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error(
    "the node's history holds {found} of the {written} values written to the Nimiq oracle; the \
     verifier needs a node with index_history and the oracle's whole history"
)]
pub struct IncompleteHistory {
    pub written: u64,
    pub found: usize,
}

/// What the verifier concluded about the value written at one index.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EntryVerdict {
    /// The value is the record-tree root over the first `records_covered` observed records, the
    /// records of whole blocks, no fewer than any earlier root covered. A repeated root verifies: an honest relayer writes
    /// one when an update lands after its crash-recovery window.
    Verified { index: u64, records_covered: usize },
    /// The value is the root over fewer records than the `earlier` an earlier root covered: a
    /// duplicate relayer lagging the first wrote it, or a relayer lost records. It commits only to
    /// real records, so it is reported but no alarm (architecture § 6.3).
    Shrunk {
        index: u64,
        records_covered: usize,
        earlier: usize,
    },
    /// No run of whole blocks of the observed records has this root. Either it was fabricated, the
    /// observer is missing records, or the relayer committed to an order other than the source
    /// chain's, or to part of a block. All need a human.
    Unexplained { index: u64 },
}

impl EntryVerdict {
    /// True for [`EntryVerdict::Unexplained`] only: every other value is the root of a real prefix.
    pub fn is_alarm(&self) -> bool {
        matches!(self, EntryVerdict::Unexplained { .. })
    }

    /// The oracle index this verdict is about.
    pub fn index(&self) -> u64 {
        match self {
            EntryVerdict::Verified { index, .. }
            | EntryVerdict::Shrunk { index, .. }
            | EntryVerdict::Unexplained { index } => *index,
        }
    }
}

/// The outcome of checking every value ever written to the Nimiq oracle.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NimiqOracleReport {
    /// Slots the written values replay to other values in; those slots then commit to values no
    /// verdict covers. Empty when they replay to exactly the oracle's slots.
    pub diverging_slots: Vec<usize>,
    /// One verdict per written value, oldest first.
    pub verdicts: Vec<EntryVerdict>,
}

impl NimiqOracleReport {
    /// True when nothing needs a human: the written values replay to the slots, and every alarm is
    /// at an index in `reviewed`. Every write stays checked, so a finding alarms on every round
    /// until someone reviews it; listing it lets a later finding stand out.
    pub fn is_clean(&self, reviewed: &BTreeSet<u64>) -> bool {
        self.findings(reviewed) == 0
    }

    /// How many things alarm: each diverging slot, and each unexplained root whose index is not in
    /// `reviewed`.
    pub fn findings(&self, reviewed: &BTreeSet<u64>) -> usize {
        let unreviewed = self.alarms().filter(|v| !reviewed.contains(&v.index()));
        self.diverging_slots.len() + unreviewed.count()
    }

    /// The values that could not be explained, for reporting which indices need a human.
    pub fn alarms(&self) -> impl Iterator<Item = &EntryVerdict> {
        self.verdicts.iter().filter(|v| v.is_alarm())
    }
}

/// Re-derives every value ever written to the Nimiq oracle from observed source-chain records.
///
/// `written` is every value written, oldest first, read after `snapshot`; values past the
/// snapshot's latest index are left for the next round. `roots` must be up to date with the
/// observed records.
pub fn verify_nimiq_oracle(
    snapshot: &NimiqOracleSnapshot,
    written: &[AnyHash],
    roots: &PrefixRoots,
) -> Result<NimiqOracleReport, IncompleteHistory> {
    let write_count = snapshot.write_count();
    let written = usize::try_from(write_count)
        .ok()
        .and_then(|count| written.get(..count))
        .ok_or(IncompleteHistory {
            written: write_count,
            found: written.len(),
        })?;

    let replayed = replay_ring(snapshot.hash_count, written);
    let diverging_slots = (0..replayed.len().max(snapshot.hashes.len()))
        .filter(|&slot| replayed.get(slot) != snapshot.hashes.get(slot))
        .collect();

    let mut prefix_of = HashMap::new();
    for (covered, root) in roots.roots() {
        prefix_of
            .entry(AnyHash::from(root.clone()))
            .or_insert(*covered);
    }

    let mut most_covered = 0;
    let verdicts = (0u64..)
        .zip(written)
        .map(|(index, value)| match prefix_of.get(value) {
            None => EntryVerdict::Unexplained { index },
            Some(&records_covered) if records_covered < most_covered => EntryVerdict::Shrunk {
                index,
                records_covered,
                earlier: most_covered,
            },
            Some(&records_covered) => {
                most_covered = records_covered;
                EntryVerdict::Verified {
                    index,
                    records_covered,
                }
            }
        })
        .collect();

    Ok(NimiqOracleReport {
        diverging_slots,
        verdicts,
    })
}

#[cfg(test)]
mod tests {
    use nimiq_hash::{Blake2bHasher, Hasher};
    use nimiq_rpc_client::types::Transaction as RpcTransaction;
    use nimiq_serde::Serialize;
    use nimiq_transaction::SignatureProof;
    use nimiq_utils::merkle::compute_root_from_hashes;
    use serde_json::Value;

    use super::*;

    const HASH_COUNT: u16 = 4;

    const VECTORS: &str = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/vectors/burn-vectors.json"
    );

    /// A burn record: source(20) || target(20) || nonce(32) || amount(32) || chain_id(32) ||
    /// nimiq_bridge(20).
    fn payload(nonce: u128, amount_luna: u128) -> Vec<u8> {
        let mut raw = Vec::with_capacity(156);
        raw.extend_from_slice(&[0xB2; 20]);
        raw.extend_from_slice(&[0xAA; 20]);
        for value in [nonce, amount_luna, 80002] {
            let mut word = [0u8; 32];
            word[16..].copy_from_slice(&value.to_be_bytes());
            raw.extend_from_slice(&word);
        }
        raw.extend_from_slice(&[0x33; 20]);
        raw
    }

    fn burns(count: u64) -> Vec<ObservedRecord> {
        (0..count)
            .map(|i| ObservedRecord::new(100 + i, 0, payload(i as u128 + 1, 1)))
            .collect()
    }

    fn forged(tag: &[u8]) -> AnyHash {
        AnyHash::from(Blake2bHasher::default().digest(tag))
    }

    /// The values an honest relayer writes: one root per update, over that many records.
    fn honest_writes(records: &[ObservedRecord], covered: &[usize]) -> Vec<AnyHash> {
        let leaves: Vec<_> = records.iter().map(|r| record_leaf(&r.record)).collect();
        covered
            .iter()
            .map(|&count| AnyHash::from(compute_root_from_hashes(&leaves[..count]).into_owned()))
            .collect()
    }

    /// The oracle consensus leaves after applying `written`.
    fn oracle_after(written: &[AnyHash]) -> NimiqOracleSnapshot {
        NimiqOracleSnapshot {
            hash_count: HASH_COUNT,
            hashes: replay_ring(HASH_COUNT, written),
            latest_index: (written.len() as u64).checked_sub(1),
        }
    }

    fn roots_of(records: &[ObservedRecord]) -> PrefixRoots {
        let mut roots = PrefixRoots::default();
        roots.update(records);
        roots
    }

    fn verify(
        snapshot: &NimiqOracleSnapshot,
        written: &[AnyHash],
        records: &[ObservedRecord],
    ) -> NimiqOracleReport {
        verify_nimiq_oracle(snapshot, written, &roots_of(records)).unwrap()
    }

    fn clean(report: &NimiqOracleReport) -> bool {
        report.is_clean(&BTreeSet::new())
    }

    fn alarmed(report: &NimiqOracleReport) -> Vec<u64> {
        report.alarms().map(EntryVerdict::index).collect()
    }

    fn verified(covered: &[usize]) -> Vec<EntryVerdict> {
        (0u64..)
            .zip(covered)
            .map(|(index, &records_covered)| EntryVerdict::Verified {
                index,
                records_covered,
            })
            .collect()
    }

    fn vectors() -> Value {
        serde_json::from_str(&std::fs::read_to_string(VECTORS).unwrap()).unwrap()
    }

    fn vector_hash(value: &Value) -> AnyHash {
        let bytes = hex::decode(value.as_str().unwrap().strip_prefix("0x").unwrap()).unwrap();
        AnyHash::from(Blake2bHash::from(<[u8; 32]>::try_from(bytes).unwrap()))
    }

    fn vector_writes(vectors: &Value) -> impl Iterator<Item = &Value> {
        vectors["oracle"]["updates"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|update| update["writes"].as_array().unwrap())
    }

    // --------------------------------------------------------------------------------------------
    // Observations
    // --------------------------------------------------------------------------------------------

    #[test]
    fn canonicalize_orders_by_block_then_log_index() {
        let mut events = vec![
            ObservedRecord::new(200, 1, payload(3, 1)),
            ObservedRecord::new(100, 5, payload(1, 1)),
            ObservedRecord::new(200, 0, payload(2, 1)),
        ];
        canonicalize(&mut events);
        assert_eq!(
            events
                .iter()
                .map(ObservedRecord::position)
                .collect::<Vec<_>>(),
            vec![(100, 5), (200, 0), (200, 1)]
        );
    }

    #[test]
    fn prefix_roots_cover_whole_blocks() {
        // Blocks of one, three, one and two records.
        let blocks = [100, 101, 101, 101, 102, 103, 103];
        let events: Vec<_> = (0u64..)
            .zip(blocks)
            .map(|(k, block)| ObservedRecord::new(block, k, payload(k as u128 + 1, 1)))
            .collect();
        let leaves: Vec<_> = events.iter().map(|e| record_leaf(&e.record)).collect();

        let roots = roots_of(&events);

        let expected: Vec<_> = [1, 4, 5, 7]
            .into_iter()
            .map(|n| (n, compute_root_from_hashes(&leaves[..n]).into_owned()))
            .collect();
        assert_eq!(roots.roots(), expected);
        assert!(roots_of(&[]).roots().is_empty());
    }

    /// Roots are kept between rounds; those over a record a reorg changed, or over a block that
    /// gained a record, are computed again.
    #[test]
    fn prefix_roots_follow_the_records_between_rounds() {
        let record =
            |block: u64, log: u64, tag: u128| ObservedRecord::new(block, log, payload(tag, 1));
        let mut events = vec![record(100, 0, 1), record(101, 0, 2), record(102, 0, 3)];
        let mut roots = PrefixRoots::default();
        let mut check = |events: &[ObservedRecord]| {
            roots.update(events);
            assert_eq!(roots.roots(), roots_of(events).roots());
        };
        check(&events);
        events.extend([record(102, 1, 4), record(103, 0, 5)]);
        check(&events);
        events[1] = record(101, 0, 6);
        check(&events);
        events.truncate(2);
        check(&events);
        check(&[]);
    }

    /// The relayer stores a range in one write, so a root over part of a block is no root it
    /// wrote: it needs a human, like any other.
    #[test]
    fn a_root_over_part_of_a_block_is_unexplained() {
        let records: Vec<_> = (0u64..3)
            .map(|k| ObservedRecord::new(100 + k / 2, k % 2, payload(k as u128 + 1, 1)))
            .collect();
        let written = honest_writes(&records, &[1, 2, 3]);

        let report = verify(&oracle_after(&written), &written, &records);

        assert_eq!(alarmed(&report), vec![0]);
        assert_eq!(report.verdicts[1..], verified(&[1, 2, 3])[1..]);
    }

    // --------------------------------------------------------------------------------------------
    // Oracle history
    // --------------------------------------------------------------------------------------------

    fn update(values: &[AnyHash]) -> Vec<u8> {
        IncomingOracleTransactionData::Update {
            hashes: values.to_vec(),
            proof: SignatureProof::default(),
        }
        .serialize_to_vec()
    }

    fn executed(
        to: &Address,
        to_type: AccountType,
        flags: TransactionFlags,
        data: Vec<u8>,
        ok: bool,
    ) -> ExecutedTransaction {
        ExecutedTransaction {
            transaction: RpcTransaction {
                to: to.clone(),
                to_type: to_type as u8,
                flags: flags.bits(),
                recipient_data: data,
                ..Default::default()
            },
            execution_result: ok,
        }
    }

    fn signaling(oracle: &Address, data: Vec<u8>, ok: bool) -> ExecutedTransaction {
        executed(
            oracle,
            AccountType::Oracle,
            TransactionFlags::SIGNALING,
            data,
            ok,
        )
    }

    #[test]
    fn only_successful_updates_write() {
        let oracle = Address::from([0x0A; 20]);
        let elsewhere = Address::from([0x0B; 20]);
        let (a, b, c, d) = (forged(b"a"), forged(b"b"), forged(b"c"), forged(b"d"));
        let change_owner = IncomingOracleTransactionData::ChangeOwner {
            new_owner: elsewhere.clone(),
            proof: SignatureProof::default(),
        }
        .serialize_to_vec();

        let history = [
            // A basic transfer that reached the address before the oracle was created over it.
            executed(
                &oracle,
                AccountType::Basic,
                TransactionFlags::empty(),
                vec![0xFF],
                true,
            ),
            executed(
                &oracle,
                AccountType::Oracle,
                TransactionFlags::CONTRACT_CREATION,
                vec![0xFF; 4],
                true,
            ),
            signaling(&oracle, update(std::slice::from_ref(&a)), true),
            signaling(&oracle, update(&[d]), false),
            signaling(&oracle, change_owner, true),
            executed(
                &elsewhere,
                AccountType::Basic,
                TransactionFlags::empty(),
                Vec::new(),
                true,
            ),
            signaling(&oracle, update(&[b.clone(), c.clone()]), true),
        ];

        assert_eq!(oracle_writes(&oracle, &history).unwrap(), vec![a, b, c]);
    }

    #[test]
    fn only_successful_change_owners_change_the_owner() {
        let oracle = Address::from([0x0A; 20]);
        let change_owner = |to: u8| {
            IncomingOracleTransactionData::ChangeOwner {
                new_owner: Address::from([to; 20]),
                proof: SignatureProof::default(),
            }
            .serialize_to_vec()
        };
        let mut handed_over = signaling(&oracle, change_owner(0x0C), true);
        handed_over.transaction.block_number = Some(1_234);
        let history = [
            signaling(&oracle, update(&[forged(b"a")]), true),
            signaling(&oracle, change_owner(0x0B), false),
            handed_over.clone(),
            executed(
                &Address::from([0x0D; 20]),
                AccountType::Oracle,
                TransactionFlags::SIGNALING,
                change_owner(0x0D),
                true,
            ),
        ];

        assert_eq!(
            oracle_owner_changes(&oracle, &history).unwrap(),
            vec![NimiqOwnerChange {
                block_number: Some(1_234),
                tx_hash: handed_over.transaction.hash.to_string(),
                new_owner: Address::from([0x0C; 20]),
            }]
        );
    }

    /// A history that has lost the oracle's creation may have lost a change of its owner too.
    #[test]
    fn only_a_history_with_the_oracles_creation_reaches_it() {
        let oracle = Address::from([0x0A; 20]);
        let creation = |ok| {
            executed(
                &oracle,
                AccountType::Oracle,
                TransactionFlags::CONTRACT_CREATION,
                vec![0xFF; 4],
                ok,
            )
        };
        let later = [signaling(&oracle, update(&[forged(b"a")]), true)];

        assert!(reaches_oracle_creation(
            &oracle,
            &[creation(true), later[0].clone()]
        ));
        assert!(!reaches_oracle_creation(&oracle, &later));
        assert!(!reaches_oracle_creation(
            &oracle,
            &[creation(false), later[0].clone()]
        ));
        assert!(!reaches_oracle_creation(
            &Address::from([0x0B; 20]),
            &[creation(true)]
        ));
    }

    #[test]
    fn an_unreadable_oracle_transaction_is_an_error() {
        let oracle = Address::from([0x0A; 20]);
        let history = [signaling(&oracle, vec![0xFF], true)];
        assert!(oracle_writes(&oracle, &history).is_err());
        assert!(oracle_owner_changes(&oracle, &history).is_err());
    }

    #[test]
    fn replay_matches_the_golden_ring() {
        let vectors = vectors();
        let hash_count = vectors["oracle"]["hashCount"].as_u64().unwrap() as u16;
        let mut written = Vec::new();
        for update in vectors["oracle"]["updates"].as_array().unwrap() {
            for write in update["writes"].as_array().unwrap() {
                written.push(vector_hash(&write["value"]));
            }
            let slots: Vec<_> = update["slots"]
                .as_array()
                .unwrap()
                .iter()
                .map(vector_hash)
                .collect();
            assert_eq!(replay_ring(hash_count, &written), slots);
        }
        assert!(replay_ring(hash_count, &[]).is_empty());
    }

    // --------------------------------------------------------------------------------------------
    // Nimiq oracle verification
    // --------------------------------------------------------------------------------------------

    /// The core-rs vectors: nine writes into four slots, records from other sources among them.
    #[test]
    fn golden_history_verifies() {
        let vectors = vectors();
        let records: Vec<_> = (0u64..)
            .zip(vectors["records"].as_array().unwrap())
            .map(|(position, record)| {
                let hex = record["record"]
                    .as_str()
                    .unwrap()
                    .strip_prefix("0x")
                    .unwrap();
                ObservedRecord::new(position, 0, hex::decode(hex).unwrap())
            })
            .collect();
        let written: Vec<_> = vector_writes(&vectors)
            .map(|write| vector_hash(&write["value"]))
            .collect();
        let tree_sizes: Vec<_> = vector_writes(&vectors)
            .map(|write| write["treeSize"].as_u64().unwrap() as usize)
            .collect();
        let last = vectors["oracle"]["updates"]
            .as_array()
            .unwrap()
            .last()
            .unwrap();
        let snapshot = NimiqOracleSnapshot {
            hash_count: vectors["oracle"]["hashCount"].as_u64().unwrap() as u16,
            hashes: last["slots"]
                .as_array()
                .unwrap()
                .iter()
                .map(vector_hash)
                .collect(),
            latest_index: last["latestIndex"].as_u64(),
        };

        let report = verify(&snapshot, &written, &records);

        assert!(clean(&report), "{report:?}");
        assert_eq!(report.verdicts, verified(&tree_sizes));
    }

    #[test]
    fn honest_history_verifies_across_rotations() {
        let records = burns(12);
        let covered = [1, 2, 3, 5, 6, 7, 8, 10, 11, 12];
        let written = honest_writes(&records, &covered);

        let report = verify(&oracle_after(&written), &written, &records);

        assert!(clean(&report), "{report:?}");
        assert!(report.diverging_slots.is_empty());
        assert_eq!(report.verdicts, verified(&covered));
    }

    #[test]
    fn an_empty_oracle_is_clean() {
        let report = verify(&oracle_after(&[]), &[], &burns(2));
        assert!(clean(&report), "{report:?}");
        assert!(report.verdicts.is_empty());
    }

    /// The case the module exists for: the owner writes a root no set of real records produces,
    /// so a burn that never happened can be proved against it. Each slot chains only its own
    /// values, so the forgery spoils no other index.
    #[test]
    fn fabricated_root_is_flagged_at_its_index_only() {
        let records = burns(6);
        let mut written = honest_writes(&records, &[1, 2, 3, 4, 5, 6]);
        written[3] = forged(b"a burn that never happened");

        let report = verify(&oracle_after(&written), &written, &records);

        assert!(!clean(&report));
        assert!(report.diverging_slots.is_empty());
        assert_eq!(alarmed(&report), vec![3]);
    }

    /// A slot rotated twice since the forgery still commits to it, and history still shows it.
    #[test]
    fn fabricated_root_in_an_overwritten_slot_is_flagged() {
        let records = burns(10);
        let mut written = honest_writes(&records, &[1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
        written[1] = forged(b"forged long ago");

        let report = verify(&oracle_after(&written), &written, &records);

        assert_eq!(alarmed(&report), vec![1]);
    }

    /// Every write stays checked, so a finding alarms on every round; once reviewed it must not
    /// hide the next one.
    #[test]
    fn reviewed_findings_no_longer_alarm() {
        let records = burns(6);
        let mut written = honest_writes(&records, &[1, 2, 3, 4, 5, 6]);
        written[1] = forged(b"reviewed");
        let reviewed = BTreeSet::from([1]);

        let report = verify(&oracle_after(&written), &written, &records);
        assert!(!clean(&report));
        assert!(report.is_clean(&reviewed));

        written[4] = forged(b"found later");
        let report = verify(&oracle_after(&written), &written, &records);
        assert_eq!(alarmed(&report), vec![1, 4]);
        assert!(!report.is_clean(&reviewed));
        assert_eq!(report.findings(&reviewed), 1);
        assert_eq!(report.findings(&BTreeSet::new()), 2);
    }

    /// Slots the verifier's history does not replay to commit to values it never checked.
    #[test]
    fn history_that_does_not_replay_to_the_slots_alarms() {
        let records = burns(6);
        let honest = honest_writes(&records, &[1, 2, 3, 4, 5, 6]);
        let mut applied = honest.clone();
        applied[1] = forged(b"not in the history read");

        let report = verify(&oracle_after(&applied), &honest, &records);

        assert_eq!(report.diverging_slots, vec![1]);
        assert!(!clean(&report));
        assert_eq!(report.findings(&BTreeSet::new()), 1);
        assert!(alarmed(&report).is_empty());
    }

    /// A node whose history does not reach the oracle's creation says nothing about the oracle.
    #[test]
    fn incomplete_history_is_an_error() {
        let records = burns(6);
        let written = honest_writes(&records, &[1, 2, 3, 4, 5, 6]);

        let result =
            verify_nimiq_oracle(&oracle_after(&written), &written[2..], &roots_of(&records));

        assert_eq!(
            result,
            Err(IncompleteHistory {
                written: 6,
                found: 4
            })
        );
    }

    /// History is read after the slots, so it may hold writes the snapshot does not reflect yet.
    #[test]
    fn writes_after_the_snapshot_are_left_for_the_next_round() {
        let records = burns(4);
        let mut written = honest_writes(&records, &[1, 2, 3, 4]);
        let snapshot = oracle_after(&written);
        written.push(forged(b"landed after the snapshot"));

        let report = verify(&snapshot, &written, &records);

        assert!(clean(&report), "{report:?}");
        assert_eq!(report.verdicts, verified(&[1, 2, 3, 4]));
    }

    /// If the observer has not seen every record, honest values stop reproducing. The verifier
    /// must surface that rather than silently pass.
    #[test]
    fn missing_observations_make_honest_entries_unexplained() {
        let records = burns(4);
        let written = honest_writes(&records, &[1, 2, 3, 4]);

        let report = verify(&oracle_after(&written), &written, &records[..2]);

        assert_eq!(alarmed(&report), vec![2, 3]);
    }

    /// A root committing to another order than the source chain's does not match the canonical
    /// reconstruction. Callers must treat `Unexplained` as "needs a human", not as proof of fraud.
    #[test]
    fn relayer_insertion_order_that_differs_from_chain_order_is_unexplained() {
        let mut chain_order = burns(3);
        canonicalize(&mut chain_order);

        // The relayer saw the third record first and committed to that order.
        let relayer_order = vec![
            chain_order[2].clone(),
            chain_order[0].clone(),
            chain_order[1].clone(),
        ];
        let written = honest_writes(&relayer_order, &[3]);
        let snapshot = oracle_after(&written);

        let report = verify(&snapshot, &written, &chain_order);
        assert_eq!(
            report.verdicts,
            vec![EntryVerdict::Unexplained { index: 0 }]
        );

        // ...and it does verify against the order actually committed to, confirming the failure
        // above is about ordering rather than about the records themselves.
        assert!(clean(&verify(&snapshot, &written, &relayer_order)));
    }

    /// Two relayers with one key each write every root they compute, so a lagging one lands
    /// shorter prefixes after longer ones (Y-13). Each is still a real prefix: reported, no alarm.
    #[test]
    fn two_interleaved_writers_verify() {
        let records = burns(5);
        // The first relayer writes over 3 and 5 records; the second, behind it, over 1, 2, 4, 5.
        let written = honest_writes(&records, &[3, 1, 5, 2, 4, 5]);

        let report = verify(&oracle_after(&written), &written, &records);

        assert!(clean(&report), "{report:?}");
        assert_eq!(
            report.verdicts,
            vec![
                EntryVerdict::Verified {
                    index: 0,
                    records_covered: 3
                },
                EntryVerdict::Shrunk {
                    index: 1,
                    records_covered: 1,
                    earlier: 3
                },
                EntryVerdict::Verified {
                    index: 2,
                    records_covered: 5
                },
                EntryVerdict::Shrunk {
                    index: 3,
                    records_covered: 2,
                    earlier: 5
                },
                EntryVerdict::Shrunk {
                    index: 4,
                    records_covered: 4,
                    earlier: 5
                },
                EntryVerdict::Verified {
                    index: 5,
                    records_covered: 5
                },
            ]
        );
    }

    /// An honest relayer writes a root twice when an update lands after its crash-recovery window.
    #[test]
    fn a_repeated_root_verifies() {
        let records = burns(3);
        let written = honest_writes(&records, &[1, 2, 2, 3]);

        let report = verify(&oracle_after(&written), &written, &records);

        assert!(clean(&report), "{report:?}");
        assert_eq!(report.verdicts, verified(&[1, 2, 2, 3]));
    }
}
