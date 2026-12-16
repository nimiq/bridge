//! The wrapped-supply and lock-liveness invariants.

use std::collections::{HashMap, HashSet};

use ethers::types::U256;
use nimiq_hash::Blake2bHash;

use crate::nimiq_rpc::ChainGeometry;

// =================================================================================================
// Lock liveness
// =================================================================================================

/// A lock's history-tree leaf, as far as the Nimiq node could tell.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LockLeaf {
    /// The leaf, read from the lock's history proof: what its `Minted` log names once it mints.
    Known(Blake2bHash),
    /// The node holds no macro block that finalizes the lock yet, so it has no proof yet.
    NotFinal,
    /// The node could not serve the lock's history proof.
    Unavailable,
}

/// The macro height a lock at `block_number` is proven against on a chain whose head is at `head`,
/// or `None` while no macro block finalizes it yet.
///
/// Once the election block closing the lock's epoch exists, the proof targets it: every node
/// prunes the epoch's checkpoint blocks but keeps its election block. Until then it targets the
/// first macro block after the lock. The lock's leaf is the same either way.
pub fn lock_proof_height(geometry: &ChainGeometry, block_number: u32, head: u32) -> Option<u32> {
    let election = geometry.epoch_end(block_number);
    if election <= head {
        return Some(election);
    }
    let finalizing = geometry.macro_after(block_number);
    (finalizing <= head).then_some(finalizing)
}

/// One incoming lock on the Nimiq bridge account, as observed from public chain data.
#[derive(Debug, Clone)]
pub struct ObservedLock {
    /// The lock transaction's hash.
    pub tx_hash: String,
    /// The Nimiq block it is in.
    pub block_number: u32,
    /// The mint nonce its payload names: its destination's `mintNonces` once it mints.
    pub nonce: u64,
    /// The EVM address its payload names, which the mint credits.
    pub destination: [u8; 20],
    /// The NIM it locked, in luna.
    pub value_luna: u64,
    /// Its history-tree leaf, as far as the node could tell.
    pub leaf: LockLeaf,
}

/// What checking one lock's liveness concluded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LockVerdict {
    /// A `Minted` log names its leaf; nothing to watch.
    Minted { tx_hash: String },
    /// Not known to be minted, and still mintable: the oracle stores every macro header after its
    /// anchor, or every election block, and a proof against any header of the lock's epoch at or
    /// after it never expires.
    Pending { tx_hash: String },
    /// Not minted, and its nonce is not above its destination's last minted one: a mint takes only
    /// the nonce after the last, so this lock can never mint, whatever the oracle stores. One of two
    /// locks built with the same nonce ends like this. The NIM stays locked, so the wrapped supply
    /// stays backed.
    NonceUsed {
        tx_hash: String,
        nonce: u64,
        minted_nonce: u64,
    },
    /// No leaf to look its mint up by, and a nonce its destination has minted, so it may be that
    /// mint — missing coverage, not evidence of a strand.
    Unverifiable { tx_hash: String },
    /// Not minted, and at or before the oracle's anchor: no header of its epoch is stored or ever
    /// will be, so it can never be minted against this oracle.
    Stranded {
        tx_hash: String,
        block_number: u32,
        anchor_height: u32,
    },
}

impl LockVerdict {
    /// True only for [`LockVerdict::Stranded`], which an oracle anchored earlier would make
    /// mintable. A lock whose nonce is used is reported, but it is the depositor's loss, and nothing
    /// an operator does makes it mintable.
    pub fn is_alarm(&self) -> bool {
        matches!(self, LockVerdict::Stranded { .. })
    }
}

/// Looks every observed lock's mint up by its leaf among the leaves the bridge's `Minted` logs
/// name, and judges the others by their nonce against `minted_nonces`, the highest nonce those
/// logs name for each destination; a destination it lacks has minted nothing.
///
/// A lock is known not to have minted when no log names its leaf, or when its nonce is above its
/// destination's last minted one, since a mint sets that to its own nonce. One whose leaf the node
/// cannot tell, with a nonce its destination has minted, may be that mint: a lock this node is too
/// far behind to have finalized, or one it cannot prove.
pub fn verify_lock_liveness(
    locks: &[ObservedLock],
    minted_leaves: &HashSet<Blake2bHash>,
    minted_nonces: &HashMap<[u8; 20], u64>,
    anchor_height: u32,
) -> Vec<LockVerdict> {
    locks
        .iter()
        .map(|lock| {
            let tx_hash = lock.tx_hash.clone();
            let minted_nonce = minted_nonces.get(&lock.destination).copied().unwrap_or(0);
            let nonce_free = lock.nonce > minted_nonce;
            let unminted = match &lock.leaf {
                LockLeaf::Known(leaf) if minted_leaves.contains(leaf) => {
                    return LockVerdict::Minted { tx_hash }
                }
                LockLeaf::Known(_) => true,
                LockLeaf::NotFinal | LockLeaf::Unavailable => nonce_free,
            };
            if !unminted {
                return match lock.leaf {
                    LockLeaf::Unavailable => LockVerdict::Unverifiable { tx_hash },
                    _ => LockVerdict::Pending { tx_hash },
                };
            }
            if !nonce_free {
                LockVerdict::NonceUsed {
                    tx_hash,
                    nonce: lock.nonce,
                    minted_nonce,
                }
            } else if lock.block_number <= anchor_height {
                LockVerdict::Stranded {
                    tx_hash,
                    block_number: lock.block_number,
                    anchor_height,
                }
            } else {
                LockVerdict::Pending { tx_hash }
            }
        })
        .collect()
}

// =================================================================================================
// Mint backing (invariant I1, mint by mint)
// =================================================================================================

/// One `Minted` log of the EVM bridge.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ObservedMint {
    /// The history-tree leaf of the lock it pays.
    pub leaf: Blake2bHash,
    /// The address it credited.
    pub destination: [u8; 20],
    /// The mint nonce it took.
    pub nonce: u64,
    /// The wNIM it minted, in luna.
    pub amount_luna: U256,
}

/// A mint that pairing with its lock did not explain.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MintFinding {
    /// No lock on the bridge has its leaf, and none the node could not prove names its
    /// destination and nonce: nothing backs the wNIM, as after a mint against a fabricated header.
    Unbacked { mint: ObservedMint },
    /// The lock with its leaf names another destination or nonce, or locked other than it minted:
    /// a lock parser that misreads locks mints like this.
    Misread {
        mint: ObservedMint,
        tx_hash: String,
        destination: [u8; 20],
        nonce: u64,
        value_luna: u64,
    },
    /// No lock known to have its leaf, and each lock the node could not prove that names its
    /// destination and nonce locked another amount: a lock parser inflating one of them mints like
    /// this.
    WrongAmount {
        mint: ObservedMint,
        /// Those locks' transaction hashes, each with the NIM it locked, in luna.
        locks: Vec<(String, u64)>,
    },
    /// A second log naming one leaf: one lock minted twice.
    MintedTwice { mint: ObservedMint },
    /// No lock known to have its leaf, but one the node did not see, or one it could not prove
    /// that names its destination, nonce and amount, may be it: not judged.
    Unverifiable { mint: ObservedMint },
}

impl MintFinding {
    /// True for anything but [`MintFinding::Unverifiable`].
    pub fn is_alarm(&self) -> bool {
        !matches!(self, MintFinding::Unverifiable { .. })
    }
}

/// Pairs every `Minted` log with the lock whose leaf it names: one mint per lock, paying its value
/// to the destination and with the nonce the lock names. A mint whose leaf no lock is known to
/// have may pay a lock the node could not prove, so it is compared with those naming its
/// destination and nonce: one of them must have locked what it minted. `complete` says whether
/// `locks` holds every lock on the bridge; a mint no lock in an incomplete set explains is not
/// judged.
///
/// The supply check compares totals, so it misses an unbacked mint within the bridge's headroom,
/// which every unminted lock adds to. Pairing each mint with its lock does not.
pub fn verify_mint_backing(
    locks: &[ObservedLock],
    mints: &[ObservedMint],
    complete: bool,
) -> Vec<MintFinding> {
    let mut by_leaf = HashMap::new();
    let mut unproven: HashMap<_, Vec<&ObservedLock>> = HashMap::new();
    for lock in locks {
        match &lock.leaf {
            LockLeaf::Known(leaf) => {
                by_leaf.insert(leaf, lock);
            }
            LockLeaf::NotFinal | LockLeaf::Unavailable => {
                unproven
                    .entry((lock.destination, lock.nonce))
                    .or_default()
                    .push(lock);
            }
        }
    }

    let mut seen = HashSet::new();
    let mut findings = Vec::new();
    for mint in mints {
        if !seen.insert(&mint.leaf) {
            findings.push(MintFinding::MintedTwice { mint: mint.clone() });
            continue;
        }
        match by_leaf.get(&mint.leaf) {
            Some(lock) => {
                if (lock.destination, lock.nonce, U256::from(lock.value_luna))
                    != (mint.destination, mint.nonce, mint.amount_luna)
                {
                    findings.push(MintFinding::Misread {
                        mint: mint.clone(),
                        tx_hash: lock.tx_hash.clone(),
                        destination: lock.destination,
                        nonce: lock.nonce,
                        value_luna: lock.value_luna,
                    });
                }
            }
            None => {
                let candidates = unproven
                    .get(&(mint.destination, mint.nonce))
                    .map_or(&[][..], Vec::as_slice);
                let mint = mint.clone();
                findings.push(
                    if !complete
                        || candidates
                            .iter()
                            .any(|lock| U256::from(lock.value_luna) == mint.amount_luna)
                    {
                        MintFinding::Unverifiable { mint }
                    } else if candidates.is_empty() {
                        MintFinding::Unbacked { mint }
                    } else {
                        MintFinding::WrongAmount {
                            mint,
                            locks: candidates
                                .iter()
                                .map(|lock| (lock.tx_hash.clone(), lock.value_luna))
                                .collect(),
                        }
                    },
                );
            }
        }
    }
    findings
}

// =================================================================================================
// Supply invariant (I1)
// =================================================================================================

/// What checking invariant I1 concluded about the wrapped supply.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SupplyStatus {
    /// Wrapped supply is fully backed by NIM the bridge holds.
    Backed {
        supply_luna: u128,
        headroom_luna: u128,
    },
    /// More wNIM exists than the bridge could ever release. Either an unbacked mint happened or
    /// custody moved without a burn.
    Unbacked {
        supply_luna: u128,
        excess_luna: u128,
    },
}

impl SupplyStatus {
    /// True for anything but [`SupplyStatus::Backed`]: only a fully backed supply is clean.
    pub fn is_alarm(&self) -> bool {
        !matches!(self, SupplyStatus::Backed { .. })
    }
}

/// Invariant I1: `totalSupply(wNIM) <= NIM held by the bridge`, in luna, wNIM's base unit.
///
/// The bridge's balance is already `locked - released`, so the current balance is the whole
/// right-hand side; no event history is needed.
pub fn check_supply_invariant(supply_luna: u128, bridge_balance_luna: u64) -> SupplyStatus {
    let balance = bridge_balance_luna as u128;
    if supply_luna > balance {
        SupplyStatus::Unbacked {
            supply_luna,
            excess_luna: supply_luna - balance,
        }
    } else {
        SupplyStatus::Backed {
            supply_luna,
            headroom_luna: balance - supply_luna,
        }
    }
}

#[cfg(test)]
mod tests {
    use std::slice;

    use nimiq_hash::{Blake2bHasher, Hasher};

    use super::*;
    use crate::contracts::{lock_leaf, lock_vectors, vectors::bytes};

    /// core-rs's history-proof vectors prove one lock, at block 203, against three macro blocks of
    /// its epoch: 32-block batches, 128-block epochs, genesis at 200.
    #[test]
    fn a_lock_is_proven_against_its_epochs_election_block_once_it_exists() {
        let geometry = ChainGeometry {
            genesis_block_number: 200,
            blocks_per_batch: 32,
            blocks_per_epoch: 128,
        };
        assert_eq!(lock_proof_height(&geometry, 203, 231), None);
        assert_eq!(lock_proof_height(&geometry, 203, 232), Some(232));
        assert_eq!(lock_proof_height(&geometry, 203, 327), Some(232));
        assert_eq!(lock_proof_height(&geometry, 203, 328), Some(328));
        assert_eq!(lock_proof_height(&geometry, 203, 10_000), Some(328));

        // The leaf does not depend on the macro block the proof targets.
        let vectors = lock_vectors::rpc_history_proof();
        let proofs = vectors["proofs"].as_array().unwrap();
        let heights: Vec<u64> = proofs
            .iter()
            .map(|proof| proof["macroBlockNumber"].as_u64().unwrap())
            .collect();
        assert_eq!(heights, [232, 264, 328]);
        let leaves: HashSet<Blake2bHash> = proofs
            .iter()
            .map(|proof| lock_leaf(&bytes(&proof["response"]["historicTransaction"])))
            .collect();
        assert_eq!(leaves.len(), 1);
    }

    // --------------------------------------------------------------------------------------------
    // Supply invariant
    // --------------------------------------------------------------------------------------------

    #[test]
    fn supply_within_custody_is_backed() {
        let status = check_supply_invariant(100, 250);
        assert_eq!(
            status,
            SupplyStatus::Backed {
                supply_luna: 100,
                headroom_luna: 150
            }
        );
        assert!(!status.is_alarm());
    }

    #[test]
    fn supply_exactly_equal_to_custody_is_backed() {
        // I1 is an inequality, so full backing with zero headroom is the healthy steady state
        // after every locked NIM has been wrapped.
        assert_eq!(
            check_supply_invariant(250, 250),
            SupplyStatus::Backed {
                supply_luna: 250,
                headroom_luna: 0
            }
        );
    }

    #[test]
    fn supply_beyond_custody_is_unbacked() {
        let status = check_supply_invariant(300, 250);
        assert_eq!(
            status,
            SupplyStatus::Unbacked {
                supply_luna: 300,
                excess_luna: 50
            }
        );
        assert!(status.is_alarm());
    }

    #[test]
    fn zero_supply_against_an_empty_bridge_is_backed() {
        assert_eq!(
            check_supply_invariant(0, 0),
            SupplyStatus::Backed {
                supply_luna: 0,
                headroom_luna: 0
            }
        );
    }

    // --------------------------------------------------------------------------------------------
    // Lock liveness
    // --------------------------------------------------------------------------------------------

    const ANCHOR: u32 = 328;

    /// The destination the test locks mint to.
    const DESTINATION: [u8; 20] = [0x70; 20];

    fn leaf(name: &str) -> Blake2bHash {
        Blake2bHasher::default().digest(name.as_bytes())
    }

    /// A lock at `block_number` taking `DESTINATION`'s first nonce.
    fn lock(block_number: u32, leaf: LockLeaf) -> ObservedLock {
        lock_with_nonce(block_number, 1, leaf)
    }

    fn lock_with_nonce(block_number: u32, nonce: u64, leaf: LockLeaf) -> ObservedLock {
        ObservedLock {
            tx_hash: format!("lock-{block_number}"),
            block_number,
            nonce,
            destination: DESTINATION,
            value_luna: 500,
            leaf,
        }
    }

    fn pending(block_number: u32) -> LockVerdict {
        LockVerdict::Pending {
            tx_hash: format!("lock-{block_number}"),
        }
    }

    fn stranded(block_number: u32) -> LockVerdict {
        LockVerdict::Stranded {
            tx_hash: format!("lock-{block_number}"),
            block_number,
            anchor_height: ANCHOR,
        }
    }

    fn unverifiable(block_number: u32) -> LockVerdict {
        LockVerdict::Unverifiable {
            tx_hash: format!("lock-{block_number}"),
        }
    }

    fn nonce_used(block_number: u32, nonce: u64, minted_nonce: u64) -> LockVerdict {
        LockVerdict::NonceUsed {
            tx_hash: format!("lock-{block_number}"),
            nonce,
            minted_nonce,
        }
    }

    /// The verdicts with `DESTINATION` at `minted_nonce` and someone else's mint far ahead.
    fn verify(
        locks: &[ObservedLock],
        minted: &HashSet<Blake2bHash>,
        minted_nonce: u64,
    ) -> Vec<LockVerdict> {
        let mut minted_nonces = HashMap::from([([0x71; 20], 9)]);
        if minted_nonce > 0 {
            minted_nonces.insert(DESTINATION, minted_nonce);
        }
        verify_lock_liveness(locks, minted, &minted_nonces, ANCHOR)
    }

    #[test]
    fn a_lock_whose_leaf_a_mint_names_is_minted() {
        // Its own mint used its nonce; the leaf is what tells it from a second lock.
        let minted = HashSet::from([leaf("a")]);
        let verdicts = verify(&[lock(400, LockLeaf::Known(leaf("a")))], &minted, 1);
        assert_eq!(
            verdicts,
            vec![LockVerdict::Minted {
                tx_hash: "lock-400".to_string()
            }]
        );
    }

    #[test]
    fn unminted_locks_after_the_anchor_stay_pending() {
        let minted = HashSet::from([leaf("someone else's")]);
        let verdicts = verify(
            &[
                lock(400, LockLeaf::Known(leaf("a"))),
                lock(401, LockLeaf::NotFinal),
                lock(402, LockLeaf::Unavailable),
            ],
            &minted,
            0,
        );
        assert_eq!(verdicts, vec![pending(400), pending(401), pending(402)]);
        assert!(verdicts.iter().all(|verdict| !verdict.is_alarm()));
    }

    /// `_mintLock` takes only `mintNonces[destination] + 1`.
    #[test]
    fn an_unminted_lock_whose_nonce_its_destination_minted_can_never_mint() {
        let verdicts = verify(
            &[
                lock_with_nonce(400, 2, LockLeaf::Known(leaf("rebuilt"))),
                lock_with_nonce(401, 0, LockLeaf::Known(leaf("nonce zero"))),
                lock_with_nonce(402, 3, LockLeaf::Known(leaf("next"))),
            ],
            &HashSet::new(),
            2,
        );
        assert_eq!(
            verdicts,
            vec![nonce_used(400, 2, 2), nonce_used(401, 0, 2), pending(402)]
        );
        // The NIM stays locked, so the supply stays backed: reported, never an alarm.
        assert!(verdicts.iter().all(|verdict| !verdict.is_alarm()));

        // A destination that has minted nothing has used no nonce but 0.
        assert_eq!(
            verify(
                &[lock_with_nonce(400, 0, LockLeaf::Known(leaf("a")))],
                &HashSet::new(),
                0
            ),
            vec![nonce_used(400, 0, 0)]
        );
    }

    /// Without its leaf, a lock whose nonce its destination has minted may be that mint: one this
    /// node is behind on, or one it cannot prove, as after an oracle redeploy with a later anchor.
    #[test]
    fn a_lock_without_a_leaf_and_a_used_nonce_is_not_judged() {
        for block_number in [400, 201] {
            let verdicts = verify(
                &[
                    lock_with_nonce(block_number, 1, LockLeaf::Unavailable),
                    lock_with_nonce(block_number + 1, 1, LockLeaf::NotFinal),
                ],
                &HashSet::new(),
                1,
            );
            assert_eq!(
                verdicts,
                vec![unverifiable(block_number), pending(block_number + 1)]
            );
            assert!(verdicts.iter().all(|verdict| !verdict.is_alarm()));
        }
    }

    /// No header of an epoch the anchor closes, or of an earlier one, is ever stored. A lock is
    /// known unminted by its leaf, or by a nonce its destination has not reached.
    #[test]
    fn an_unminted_lock_at_or_before_the_anchor_is_stranded() {
        let verdicts = verify(
            &[
                lock(201, LockLeaf::Known(leaf("a"))),
                lock(ANCHOR, LockLeaf::Unavailable),
                lock(203, LockLeaf::NotFinal),
            ],
            &HashSet::new(),
            0,
        );
        assert_eq!(
            verdicts,
            vec![stranded(201), stranded(ANCHOR), stranded(203)]
        );
        assert!(verdicts.iter().all(|verdict| verdict.is_alarm()));
    }

    /// An earlier anchor would not make a lock with a used nonce mintable, so it is no alarm.
    #[test]
    fn a_used_nonce_outranks_the_anchor() {
        assert_eq!(
            verify(&[lock(201, LockLeaf::Known(leaf("a")))], &HashSet::new(), 1),
            vec![nonce_used(201, 1, 1)]
        );
    }

    // --------------------------------------------------------------------------------------------
    // Mint backing
    // --------------------------------------------------------------------------------------------

    /// The `Minted` log that pays `lock` honestly.
    fn mint_of(lock: &ObservedLock) -> ObservedMint {
        let LockLeaf::Known(leaf) = &lock.leaf else {
            panic!("the lock's leaf is not known");
        };
        ObservedMint {
            leaf: leaf.clone(),
            destination: lock.destination,
            nonce: lock.nonce,
            amount_luna: U256::from(lock.value_luna),
        }
    }

    #[test]
    fn mints_paying_their_locks_need_nothing() {
        let first = lock_with_nonce(400, 1, LockLeaf::Known(leaf("a")));
        let second = lock_with_nonce(401, 2, LockLeaf::Known(leaf("b")));
        let pending = lock_with_nonce(402, 3, LockLeaf::Unavailable);
        let mints = [mint_of(&first), mint_of(&second)];
        assert_eq!(
            verify_mint_backing(&[first, second, pending], &mints, true),
            vec![]
        );
    }

    /// Within custody, so the supply check alone would not see it.
    #[test]
    fn a_mint_naming_no_locks_leaf_is_unbacked() {
        let honest = lock_with_nonce(400, 1, LockLeaf::Known(leaf("a")));
        let fabricated = ObservedMint {
            leaf: leaf("fabricated"),
            destination: [0x71; 20],
            nonce: 1,
            amount_luna: U256::one(),
        };
        let findings = verify_mint_backing(&[honest], slice::from_ref(&fabricated), true);
        assert_eq!(findings, vec![MintFinding::Unbacked { mint: fabricated }]);
        assert!(findings[0].is_alarm());
    }

    #[test]
    fn a_mint_misreading_its_lock_is_flagged() {
        let lock = lock_with_nonce(400, 1, LockLeaf::Known(leaf("a")));
        let honest = mint_of(&lock);
        let misread = [
            ObservedMint {
                amount_luna: honest.amount_luna + 1,
                ..honest.clone()
            },
            ObservedMint {
                destination: [0x71; 20],
                ..honest.clone()
            },
            ObservedMint {
                nonce: 2,
                ..honest.clone()
            },
        ];
        for mint in misread {
            let findings =
                verify_mint_backing(slice::from_ref(&lock), slice::from_ref(&mint), true);
            assert_eq!(
                findings,
                vec![MintFinding::Misread {
                    mint,
                    tx_hash: "lock-400".to_string(),
                    destination: DESTINATION,
                    nonce: 1,
                    value_luna: 500,
                }]
            );
            assert!(findings[0].is_alarm());
        }
    }

    #[test]
    fn a_lock_minted_twice_is_flagged() {
        let lock = lock_with_nonce(400, 1, LockLeaf::Known(leaf("a")));
        let again = ObservedMint {
            nonce: 2,
            ..mint_of(&lock)
        };
        let findings = verify_mint_backing(
            slice::from_ref(&lock),
            &[mint_of(&lock), again.clone()],
            true,
        );
        assert_eq!(findings, vec![MintFinding::MintedTwice { mint: again }]);
        assert!(findings[0].is_alarm());
    }

    /// A lock the node cannot prove, or one it did not see, may be the one a mint pays.
    #[test]
    fn a_mint_an_unproven_or_unseen_lock_may_pay_is_not_judged() {
        let unproven = lock_with_nonce(400, 1, LockLeaf::Unavailable);
        let mint = ObservedMint {
            leaf: leaf("a"),
            destination: DESTINATION,
            nonce: 1,
            amount_luna: U256::from(500),
        };
        let unverifiable = vec![MintFinding::Unverifiable { mint: mint.clone() }];
        assert_eq!(
            verify_mint_backing(&[unproven], slice::from_ref(&mint), true),
            unverifiable
        );
        assert_eq!(
            verify_mint_backing(&[], slice::from_ref(&mint), false),
            unverifiable
        );
        assert!(!unverifiable[0].is_alarm());

        // An unproven lock naming another destination does not explain it.
        let elsewhere = ObservedLock {
            destination: [0x71; 20],
            ..lock_with_nonce(400, 1, LockLeaf::Unavailable)
        };
        assert_eq!(
            verify_mint_backing(&[elsewhere], slice::from_ref(&mint), true),
            vec![MintFinding::Unbacked { mint }]
        );
    }

    /// C-07: a lock the node cannot prove explains a mint of its destination and nonce only if it
    /// locked what the mint minted, so a parser inflating it is flagged within the headroom.
    #[test]
    fn a_mint_inflating_a_lock_the_node_cannot_prove_is_flagged() {
        let unproven = lock_with_nonce(400, 1, LockLeaf::Unavailable);
        let inflated = ObservedMint {
            leaf: leaf("a"),
            destination: DESTINATION,
            nonce: 1,
            amount_luna: U256::from(501),
        };
        let findings =
            verify_mint_backing(slice::from_ref(&unproven), slice::from_ref(&inflated), true);
        assert_eq!(
            findings,
            vec![MintFinding::WrongAmount {
                mint: inflated.clone(),
                locks: vec![("lock-400".to_string(), 500)],
            }]
        );
        assert!(findings[0].is_alarm());

        // Of two locks built with one nonce, either may be the one it pays.
        let second = ObservedLock {
            value_luna: 501,
            ..lock_with_nonce(401, 1, LockLeaf::NotFinal)
        };
        let both = [unproven.clone(), second];
        assert_eq!(
            verify_mint_backing(&both, slice::from_ref(&inflated), true),
            vec![MintFinding::Unverifiable {
                mint: inflated.clone()
            }]
        );
        let neither = ObservedMint {
            amount_luna: U256::from(502),
            ..inflated.clone()
        };
        assert_eq!(
            verify_mint_backing(&both, slice::from_ref(&neither), true),
            vec![MintFinding::WrongAmount {
                mint: neither,
                locks: vec![("lock-400".to_string(), 500), ("lock-401".to_string(), 501)],
            }]
        );

        // A lock the node did not see may have locked what it minted.
        assert_eq!(
            verify_mint_backing(
                slice::from_ref(&unproven),
                slice::from_ref(&inflated),
                false
            ),
            vec![MintFinding::Unverifiable { mint: inflated }]
        );
    }
}
