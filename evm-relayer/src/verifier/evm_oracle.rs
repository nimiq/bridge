//! The EVM oracle's stored headers against the Nimiq chain, and its header formats and the bridge's
//! lock parsers against the protocol versions the oracle knows.
//!
//! Every value the oracle stores is a Nimiq block hash, folded into its slot by the ring rule, and
//! every mint proves a lock against one. Its `Submitted` logs give each index's height, block hash
//! and the slot value the write left, so the ring can be folded again from them and compared with
//! the slots the oracle holds now, and every block hash compared with the one a Nimiq node reports
//! for that height.

use std::collections::{HashMap, HashSet};

use ethers::types::Address;
use nimiq_hash::Blake2bHash;
use nimiq_primitives::policy::upgrades;

use crate::contracts::{ring_write, HeaderFormat};

/// One stored header, as its `Submitted` log reports it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredHeader {
    /// Global index of the write; its slot is `index mod window_size`.
    pub index: u64,
    /// The header's block number.
    pub height: u32,
    /// `blake2b(header)`: the Nimiq block hash at `height`, if the header is real.
    pub block_hash: Blake2bHash,
    /// The value this write left in its slot, `ring_write(previous slot value, block_hash)`: the
    /// `newEntry` the oracle logs.
    pub new_entry: Blake2bHash,
}

/// A slot the oracle holds now, read by the index written to it last.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HeldEntry {
    /// The global index written to the slot last.
    pub index: u64,
    /// The height that index holds.
    pub height: u32,
    /// The slot's value.
    pub value: Blake2bHash,
}

/// The EVM oracle's shape and the slots it holds, read at the block its `Submitted` logs are kept
/// up to.
#[derive(Debug, Clone)]
pub struct EvmOracleSnapshot {
    /// The election block the oracle was anchored on: the first header it stores is the next macro
    /// block, or the next election block where it stores only those.
    pub anchor_height: u32,
    /// Blocks from one header it stores to the next: a batch, or an epoch where it stores only
    /// election blocks.
    pub header_interval: u32,
    /// The number of headers stored so far, which is the next index.
    pub next_index: u64,
    /// The number of slots: index `i` is written to slot `i mod window_size`.
    pub window_size: u64,
    /// The retained indices, `[next_index - window_size, next_index)` or from 0 before the first
    /// rotation.
    pub held: Vec<HeldEntry>,
}

impl EvmOracleSnapshot {
    /// The height index `index` holds: the oracle accepts only the header `header_interval` after
    /// the last, starting after the anchor.
    pub fn height_of(&self, index: u64) -> u64 {
        u64::from(self.anchor_height) + (index + 1) * u64::from(self.header_interval)
    }
}

/// What a Nimiq node reported for each height the verifier looked up: the block hash there, or
/// `None` where the node does not hold the block.
pub type NimiqBlocks = HashMap<u32, Option<Blake2bHash>>;

/// Something about the EVM oracle that the verifier could not explain.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EvmDefect {
    /// The stored block hash is not the Nimiq block at that height: a fabricated header, against
    /// which a lock that never happened can be minted.
    FabricatedHeader {
        index: u64,
        height: u32,
        stored: Blake2bHash,
        nimiq: Blake2bHash,
    },
    /// The stored height is more than a batch past the newest macro block of the Nimiq node, so no
    /// Nimiq block can be behind it yet: a fabricated header, or a node far behind the chain.
    AheadOfChain {
        index: u64,
        height: u32,
        nimiq_newest: u32,
    },
    /// The oracle stored this index but no `Submitted` log reports it: the scan missed logs, or
    /// the contract is not an `EvmOracle`.
    MissingLog { index: u64 },
    /// More than one log reports this index, or a log reports an index the oracle has not
    /// reached.
    UnexpectedLog { index: u64 },
    /// The log's height is not the one its index holds.
    WrongHeight {
        index: u64,
        height: u32,
        expected: u64,
    },
    /// The log's slot value is not its block hash written over the slot's previous value.
    BrokenRingWrite { index: u64 },
    /// A slot the oracle holds differs from the ring folded from the logs.
    HeldEntryMismatch {
        index: u64,
        held: Blake2bHash,
        refolded: Blake2bHash,
    },
}

/// What comparing the oracle's stored headers with the Nimiq chain concluded.
#[derive(Debug, Clone, Default)]
pub struct EvmOracleReport {
    /// Fabricated headers, and headers past the Nimiq head.
    pub defects: Vec<EvmDefect>,
    /// Stored headers whose block hash was compared with the Nimiq node's.
    pub hashes_checked: usize,
    /// Stored headers whose block the Nimiq node no longer holds, or does not hold yet within a
    /// batch of its head, so their hash went unchecked.
    pub hashes_unchecked: usize,
}

impl EvmOracleReport {
    pub fn is_clean(&self) -> bool {
        self.defects.is_empty()
    }
}

/// Folds the ring again from the oracle's `Submitted` logs and compares it with the slots the
/// oracle holds: a missing or unexpected log, a wrong height, a broken ring write or a held slot
/// the logs do not explain. It needs only the EVM chain.
pub fn verify_evm_ring(snapshot: &EvmOracleSnapshot, logs: &[StoredHeader]) -> Vec<EvmDefect> {
    let mut defects = Vec::new();

    let mut by_index: HashMap<u64, &StoredHeader> = HashMap::new();
    for log in logs {
        if log.index >= snapshot.next_index || by_index.insert(log.index, log).is_some() {
            defects.push(EvmDefect::UnexpectedLog { index: log.index });
        }
    }

    // A slot whose history has a gap is unknown from then on, so one missing log is reported once
    // rather than as a mismatch of every later write to its slot.
    let window = snapshot.window_size as usize;
    let mut ring: Vec<Option<Blake2bHash>> = vec![Some(Blake2bHash::default()); window];
    for index in 0..snapshot.next_index {
        let slot = (index % snapshot.window_size) as usize;
        let Some(log) = by_index.get(&index) else {
            defects.push(EvmDefect::MissingLog { index });
            ring[slot] = None;
            continue;
        };

        let expected = snapshot.height_of(index);
        if u64::from(log.height) != expected {
            defects.push(EvmDefect::WrongHeight {
                index,
                height: log.height,
                expected,
            });
        }

        ring[slot] = ring[slot].as_ref().map(|before| {
            let refolded = ring_write(before, &log.block_hash);
            if refolded != log.new_entry {
                defects.push(EvmDefect::BrokenRingWrite { index });
            }
            refolded
        });
    }

    for held in &snapshot.held {
        let slot = (held.index % snapshot.window_size) as usize;
        if u64::from(held.height) != snapshot.height_of(held.index) {
            defects.push(EvmDefect::WrongHeight {
                index: held.index,
                height: held.height,
                expected: snapshot.height_of(held.index),
            });
        }
        if let Some(refolded) = &ring[slot] {
            if *refolded != held.value {
                defects.push(EvmDefect::HeldEntryMismatch {
                    index: held.index,
                    held: held.value.clone(),
                    refolded: refolded.clone(),
                });
            }
        }
    }

    defects
}

/// Compares the block hash of each header the oracle stores with the Nimiq node's at its height.
///
/// `nimiq_newest` is the newest macro height of the node's chain, whose batches are
/// `blocks_per_batch` long. A stored height up to a batch past it may be the node lagging; one
/// further is a defect, also where the oracle stores only election blocks, an epoch apart. A
/// height `nimiq_blocks` has no hash for is counted as unchecked: every node prunes the checkpoint
/// blocks of old epochs.
pub fn verify_stored_hashes(
    snapshot: &EvmOracleSnapshot,
    logs: &[StoredHeader],
    nimiq_blocks: &NimiqBlocks,
    nimiq_newest: u32,
    blocks_per_batch: u32,
) -> EvmOracleReport {
    let mut report = EvmOracleReport::default();
    let mut compared = HashSet::new();
    for log in logs {
        if log.index >= snapshot.next_index || !compared.insert(log.index) {
            continue;
        }
        if u64::from(log.height) > u64::from(nimiq_newest) + u64::from(blocks_per_batch) {
            report.defects.push(EvmDefect::AheadOfChain {
                index: log.index,
                height: log.height,
                nimiq_newest,
            });
            continue;
        }
        match nimiq_blocks.get(&log.height) {
            Some(Some(nimiq)) if *nimiq != log.block_hash => {
                report.defects.push(EvmDefect::FabricatedHeader {
                    index: log.index,
                    height: log.height,
                    stored: log.block_hash.clone(),
                    nimiq: nimiq.clone(),
                });
                report.hashes_checked += 1;
            }
            Some(Some(_)) => report.hashes_checked += 1,
            Some(None) | None => report.hashes_unchecked += 1,
        }
    }
    report
}

/// A protocol version the oracle has a header format for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OracleVersion {
    /// The protocol version, as each header names it.
    pub version: u16,
    /// The oracle stores headers of this version. False for a format set ahead of the version's
    /// activation.
    pub active: bool,
    /// The oracle's format for this version's headers.
    pub format: HeaderFormat,
    /// The bridge's lock parser for this version, if it has one.
    pub lock_parser: Option<Address>,
}

/// The oldest protocol version whose header layout this verifier knows. The bridge supports no
/// older version, so its format is reported, not checked; so is a version newer than any whose
/// layout has been added to [`core_header_format`].
pub const OLDEST_KNOWN_VERSION: u16 = upgrades::v3::VERSION;

/// core-rs's layout of a macro header of `version`, as the oracle's format describes one, or `None`
/// for a version this verifier does not know.
pub fn core_header_format(version: u16) -> Option<HeaderFormat> {
    match version {
        // A later version gets its own arm, or this one once it keeps the layout.
        upgrades::v3::VERSION => Some(HeaderFormat {
            header_length: 371,
            block_number: 3,
            timestamp: 11,
            parent_election_hash: 51,
            state_root: 243,
            history_root: 307,
        }),
        _ => None,
    }
}

/// A header format of the oracle's that core-rs's layout does not confirm.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FormatFinding {
    /// The format is not core-rs's layout of its version. A wrong length, block number, timestamp
    /// or parent election hash makes the oracle refuse the version's headers or check other bytes;
    /// a wrong history root makes the bridge prove locks against other bytes of the header, so
    /// none of the version's locks mints. A wrong state root, which neither contract reads, is
    /// flagged all the same.
    Wrong {
        version: u16,
        oracle: HeaderFormat,
        core: HeaderFormat,
    },
    /// A version this verifier does not know the layout of, so its format is not checked: one
    /// older than [`OLDEST_KNOWN_VERSION`], or newer than any it knows.
    Unknown { version: u16 },
}

impl FormatFinding {
    /// True only for [`FormatFinding::Wrong`].
    pub fn is_alarm(&self) -> bool {
        matches!(self, FormatFinding::Wrong { .. })
    }
}

/// Compares every header format the oracle has with core-rs's layout of its version, where this
/// verifier knows that layout; the format of any other version is a [`FormatFinding::Unknown`].
pub fn verify_header_formats(versions: &[OracleVersion]) -> Vec<FormatFinding> {
    versions
        .iter()
        .filter_map(|known| match core_header_format(known.version) {
            None => Some(FormatFinding::Unknown {
                version: known.version,
            }),
            Some(core) if core != known.format => Some(FormatFinding::Wrong {
                version: known.version,
                oracle: known.format.clone(),
                core,
            }),
            Some(_) => None,
        })
        .collect()
}

/// A version whose locks the bridge cannot read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParserGap {
    /// The oracle stores headers of this version, so its locks exist, but none can mint until the
    /// bridge has a parser for it.
    Active { version: u16 },
    /// The oracle has the format of a version that has not activated yet. Its locks will wait for a
    /// parser unless one is set before it activates.
    Upcoming { version: u16 },
}

/// The versions the oracle has a header format for, each with whether it is active: every version
/// from the anchor's to `latest_version`, the version of its last stored header, and the next one
/// if its format is set ahead of activation. The anchor's version is active from the start: the
/// oracle accepts its headers next, and its locks already exist.
pub fn known_versions(
    anchor_version: u16,
    latest_version: u16,
    has_next_format: bool,
) -> Vec<(u16, bool)> {
    let mut versions: Vec<(u16, bool)> = (anchor_version..=latest_version)
        .map(|version| (version, true))
        .collect();
    if let Some(next) = latest_version.checked_add(1).filter(|_| has_next_format) {
        versions.push((next, false));
    }
    versions
}

/// The versions the oracle knows that the bridge has no lock parser for.
pub fn lock_parser_gaps(versions: &[OracleVersion]) -> Vec<ParserGap> {
    versions
        .iter()
        .filter(|version| version.lock_parser.is_none())
        .map(|version| {
            if version.active {
                ParserGap::Active {
                    version: version.version,
                }
            } else {
                ParserGap::Upcoming {
                    version: version.version,
                }
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use nimiq_block::MacroHeader;
    use nimiq_hash::{Blake2bHasher, HashOutput, Hasher, SerializeContent};

    use super::*;
    use crate::contracts::{
        lock_vectors,
        vectors::{bytes, hash},
    };

    const ANCHOR: u32 = 1_000;
    const BATCH: u32 = 60;

    fn block_hash(height: u32) -> Blake2bHash {
        Blake2bHasher::default().digest(format!("macro block {height}").as_bytes())
    }

    /// The logs and the snapshot an honest oracle with `window` slots leaves after `count`
    /// headers, and the Nimiq node's hashes for them.
    fn honest(count: u64, window: u64) -> (EvmOracleSnapshot, Vec<StoredHeader>, NimiqBlocks) {
        let mut ring = vec![Blake2bHash::default(); window as usize];
        let mut logs = Vec::new();
        let mut nimiq = HashMap::new();
        for index in 0..count {
            let height = ANCHOR + (index as u32 + 1) * BATCH;
            let slot = (index % window) as usize;
            ring[slot] = ring_write(&ring[slot], &block_hash(height));
            logs.push(StoredHeader {
                index,
                height,
                block_hash: block_hash(height),
                new_entry: ring[slot].clone(),
            });
            nimiq.insert(height, Some(block_hash(height)));
        }
        let held = (count.saturating_sub(window)..count)
            .map(|index| HeldEntry {
                index,
                height: ANCHOR + (index as u32 + 1) * BATCH,
                value: ring[(index % window) as usize].clone(),
            })
            .collect();
        let snapshot = EvmOracleSnapshot {
            anchor_height: ANCHOR,
            header_interval: BATCH,
            next_index: count,
            window_size: window,
            held,
        };
        (snapshot, logs, nimiq)
    }

    /// The newest macro height of a node in step with an oracle that stored `count` headers.
    fn in_step(count: u64) -> u32 {
        ANCHOR + count as u32 * BATCH
    }

    #[test]
    fn honest_history_passes_across_rotations() {
        for (count, window) in [(0, 4), (3, 4), (4, 4), (11, 4)] {
            let (snapshot, logs, nimiq) = honest(count, window);
            assert_eq!(verify_evm_ring(&snapshot, &logs), vec![]);
            let report = verify_stored_hashes(&snapshot, &logs, &nimiq, in_step(count), BATCH);
            assert!(
                report.is_clean(),
                "{count} headers, {window} slots: {:?}",
                report.defects
            );
            assert_eq!(report.hashes_checked as u64, count);
            assert_eq!(report.hashes_unchecked, 0);
        }
    }

    /// The owner stores a consistent header that is not the Nimiq block at its height. Its ring
    /// write is honest, so only the comparison with the Nimiq node can tell.
    #[test]
    fn a_fabricated_header_is_flagged() {
        let (snapshot, mut logs, nimiq) = honest(6, 4);
        let fabricated = Blake2bHasher::default().digest(b"a header no validator signed");
        logs[2].block_hash = fabricated.clone();
        // Fold the fabricated hash into the ring as the contract would.
        let (snapshot, logs) = refold(snapshot, logs);

        let report = verify_stored_hashes(&snapshot, &logs, &nimiq, in_step(6), BATCH);

        assert_eq!(
            report.defects,
            vec![EvmDefect::FabricatedHeader {
                index: 2,
                height: logs[2].height,
                stored: fabricated,
                nimiq: block_hash(logs[2].height),
            }]
        );
    }

    /// Recomputes every log's slot value and the held slots from the logs' block hashes.
    fn refold(
        mut snapshot: EvmOracleSnapshot,
        mut logs: Vec<StoredHeader>,
    ) -> (EvmOracleSnapshot, Vec<StoredHeader>) {
        let mut ring = vec![Blake2bHash::default(); snapshot.window_size as usize];
        for log in &mut logs {
            let slot = (log.index % snapshot.window_size) as usize;
            ring[slot] = ring_write(&ring[slot], &log.block_hash);
            log.new_entry = ring[slot].clone();
        }
        for held in &mut snapshot.held {
            held.value = ring[(held.index % snapshot.window_size) as usize].clone();
        }
        (snapshot, logs)
    }

    #[test]
    fn heights_the_node_no_longer_holds_are_unchecked_not_failed() {
        let (snapshot, logs, mut nimiq) = honest(5, 4);
        nimiq.insert(logs[1].height, None);
        nimiq.remove(&logs[3].height);

        let report = verify_stored_hashes(&snapshot, &logs, &nimiq, in_step(5), BATCH);

        assert!(report.is_clean(), "{:?}", report.defects);
        assert_eq!((report.hashes_checked, report.hashes_unchecked), (3, 2));
    }

    /// The owner stores fabricated headers past the Nimiq head, where no node can answer for
    /// them yet, and mints against them.
    #[test]
    fn a_header_past_the_nimiq_head_is_flagged() {
        let (snapshot, logs, mut nimiq) = honest(6, 4);
        for log in &logs[4..] {
            nimiq.remove(&log.height);
        }

        // The node's newest macro block is index 3's: index 4 may be the node lagging a batch,
        // index 5 cannot be.
        let report = verify_stored_hashes(&snapshot, &logs, &nimiq, logs[3].height, BATCH);

        assert_eq!(
            report.defects,
            vec![EvmDefect::AheadOfChain {
                index: 5,
                height: logs[5].height,
                nimiq_newest: logs[3].height,
            }]
        );
        assert_eq!((report.hashes_checked, report.hashes_unchecked), (4, 1));
    }

    /// An oracle of election blocks stores them an epoch apart, but the node lags by at most a
    /// batch: a fabricated election block stored ahead of the chain is flagged at once.
    #[test]
    fn an_election_block_past_the_nimiq_head_is_flagged() {
        const EPOCH: u32 = 4 * BATCH;
        let height = ANCHOR + EPOCH;
        let snapshot = EvmOracleSnapshot {
            anchor_height: ANCHOR,
            header_interval: EPOCH,
            next_index: 1,
            window_size: 4,
            held: vec![],
        };
        let logs = vec![StoredHeader {
            index: 0,
            height,
            block_hash: block_hash(height),
            new_entry: ring_write(&Blake2bHash::default(), &block_hash(height)),
        }];

        let lagging =
            verify_stored_hashes(&snapshot, &logs, &HashMap::new(), height - BATCH, BATCH);
        assert!(lagging.is_clean(), "{:?}", lagging.defects);
        assert_eq!(lagging.hashes_unchecked, 1);

        let behind = height - 2 * BATCH;
        let report = verify_stored_hashes(&snapshot, &logs, &HashMap::new(), behind, BATCH);
        assert_eq!(
            report.defects,
            vec![EvmDefect::AheadOfChain {
                index: 0,
                height,
                nimiq_newest: behind,
            }]
        );
    }

    #[test]
    fn a_held_slot_at_the_wrong_height_is_flagged() {
        let (mut snapshot, logs, _) = honest(5, 4);
        snapshot.held[0].height += BATCH;

        let defects = verify_evm_ring(&snapshot, &logs);

        assert_eq!(
            defects,
            vec![EvmDefect::WrongHeight {
                index: snapshot.held[0].index,
                height: snapshot.held[0].height,
                expected: snapshot.height_of(snapshot.held[0].index),
            }]
        );
    }

    #[test]
    fn a_missing_log_is_reported_once() {
        let (snapshot, mut logs, _) = honest(9, 4);
        logs.remove(1);

        let defects = verify_evm_ring(&snapshot, &logs);

        assert_eq!(defects, vec![EvmDefect::MissingLog { index: 1 }]);
    }

    #[test]
    fn a_duplicate_or_premature_log_is_unexpected() {
        let (snapshot, mut logs, _) = honest(5, 4);
        logs.push(logs[2].clone());
        let mut ahead = logs[4].clone();
        ahead.index = 5;
        logs.push(ahead);

        let defects = verify_evm_ring(&snapshot, &logs);

        assert_eq!(
            defects,
            vec![
                EvmDefect::UnexpectedLog { index: 2 },
                EvmDefect::UnexpectedLog { index: 5 },
            ]
        );
    }

    #[test]
    fn a_log_at_the_wrong_height_is_flagged() {
        let (snapshot, mut logs, _) = honest(3, 4);
        logs[1].height += BATCH;

        let defects = verify_evm_ring(&snapshot, &logs);

        assert!(defects.contains(&EvmDefect::WrongHeight {
            index: 1,
            height: ANCHOR + 3 * BATCH,
            expected: u64::from(ANCHOR + 2 * BATCH),
        }));
    }

    #[test]
    fn a_slot_value_that_is_not_the_ring_rule_is_flagged() {
        let (snapshot, mut logs, _) = honest(6, 4);
        logs[5].new_entry = Blake2bHasher::default().digest(b"not a ring write");

        let defects = verify_evm_ring(&snapshot, &logs);

        assert_eq!(defects, vec![EvmDefect::BrokenRingWrite { index: 5 }]);
    }

    /// The logs are honest but a slot holds something else: the contract is not the code the logs
    /// describe.
    #[test]
    fn a_held_slot_that_differs_from_the_refolded_ring_is_flagged() {
        let (mut snapshot, logs, _) = honest(6, 4);
        let held = Blake2bHasher::default().digest(b"rewritten slot");
        snapshot.held[0].value = held.clone();

        let defects = verify_evm_ring(&snapshot, &logs);

        assert_eq!(
            defects,
            vec![EvmDefect::HeldEntryMismatch {
                index: snapshot.held[0].index,
                held,
                refolded: logs[2].new_entry.clone(),
            }]
        );
    }

    /// The oracle stores `blake2b(header)` and the bridge proves against it, so a stored value is
    /// genuine exactly when it equals the node's block hash: core-rs's own vectors agree.
    #[test]
    fn a_macro_block_hash_is_the_hash_of_its_raw_header() {
        let vectors = lock_vectors::rpc_history_proof();
        for proof in vectors["proofs"].as_array().unwrap() {
            assert_eq!(
                Blake2bHasher::default().digest(&bytes(&proof["rawMacroHeader"])),
                hash(&proof["blockHash"])
            );
        }
    }

    #[test]
    fn the_known_versions_run_from_the_anchors_to_a_format_set_ahead() {
        assert_eq!(known_versions(3, 3, false), vec![(3, true)]);
        assert_eq!(
            known_versions(3, 4, true),
            vec![(3, true), (4, true), (5, false)]
        );
        assert_eq!(
            known_versions(u16::MAX, u16::MAX, true),
            vec![(u16::MAX, true)]
        );
    }

    /// A version the oracle knows, with core-rs's format and a lock parser.
    fn known(version: u16, active: bool) -> OracleVersion {
        OracleVersion {
            version,
            active,
            format: core_header_format(version).unwrap_or_default(),
            lock_parser: Some(Address::repeat_byte(0x0E)),
        }
    }

    /// C-08: each field the layout names, read at its offset in a header core-rs serialized, is
    /// that field, and the length is the header's, for every version the verifier knows.
    #[test]
    fn the_core_layout_reads_every_field_of_a_header_core_rs_serialized() {
        let known: Vec<u16> = (0..=u16::MAX)
            .filter(|&version| core_header_format(version).is_some())
            .collect();
        assert_eq!(known, [OLDEST_KNOWN_VERSION]);
        for version in known {
            let header = MacroHeader {
                version,
                block_number: 0x0102_0304,
                timestamp: 0x1112_1314_1516_1718,
                parent_election_hash: Blake2bHash::from([0x21; 32]),
                state_root: Blake2bHash::from([0x22; 32]),
                history_root: Blake2bHash::from([0x23; 32]),
                ..Default::default()
            };
            let mut content = Vec::new();
            SerializeContent::serialize_content::<_, Blake2bHash>(&header, &mut content).unwrap();
            let format = core_header_format(version).unwrap();
            let field = |offset: u16, size: usize| &content[offset as usize..][..size];
            assert_eq!(
                content.len(),
                usize::from(format.header_length),
                "v{version}"
            );
            assert_eq!(
                field(format.block_number, 4),
                header.block_number.to_be_bytes()
            );
            assert_eq!(field(format.timestamp, 8), header.timestamp.to_be_bytes());
            assert_eq!(
                field(format.parent_election_hash, 32),
                header.parent_election_hash.as_bytes()
            );
            assert_eq!(field(format.state_root, 32), header.state_root.as_bytes());
            assert_eq!(
                field(format.history_root, 32),
                header.history_root.as_bytes()
            );
        }
    }

    #[test]
    fn a_format_other_than_core_rs_layout_is_flagged() {
        let core = core_header_format(OLDEST_KNOWN_VERSION).unwrap();
        assert_eq!(
            verify_header_formats(&[known(OLDEST_KNOWN_VERSION, true)]),
            vec![]
        );

        // The two roots swapped, for the active version and one set ahead, and the length of the
        // headers before the diff root.
        let swapped = HeaderFormat {
            state_root: core.history_root,
            history_root: core.state_root,
            ..core.clone()
        };
        let short = HeaderFormat {
            header_length: 339,
            ..core.clone()
        };
        for (format, active) in [(swapped.clone(), true), (swapped, false), (short, true)] {
            let wrong = OracleVersion {
                format: format.clone(),
                ..known(OLDEST_KNOWN_VERSION, active)
            };
            let findings = verify_header_formats(&[wrong]);
            assert_eq!(
                findings,
                vec![FormatFinding::Wrong {
                    version: OLDEST_KNOWN_VERSION,
                    oracle: format,
                    core: core.clone(),
                }]
            );
            assert!(findings[0].is_alarm());
        }

        // A version this verifier does not know, older or newer, is reported, not judged.
        for version in [OLDEST_KNOWN_VERSION - 1, OLDEST_KNOWN_VERSION + 1] {
            let unknown = OracleVersion {
                format: core.clone(),
                ..known(version, true)
            };
            let findings = verify_header_formats(&[unknown]);
            assert_eq!(findings, vec![FormatFinding::Unknown { version }]);
            assert!(!findings[0].is_alarm());
        }
    }

    #[test]
    fn versions_without_a_lock_parser_are_gaps() {
        let without_parser = |version, active| OracleVersion {
            lock_parser: None,
            ..known(version, active)
        };
        let versions = [
            known(3, true),
            without_parser(4, true),
            without_parser(5, false),
        ];

        assert_eq!(
            lock_parser_gaps(&versions),
            vec![
                ParserGap::Active { version: 4 },
                ParserGap::Upcoming { version: 5 },
            ]
        );
        assert!(lock_parser_gaps(&versions[..1]).is_empty());
    }
}
