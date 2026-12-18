//! Independent verification of the bridge's two oracles and of the wrapped-supply invariant.
//!
//! Oracle owners are trusted by design: nothing in either chain prevents an owner from attesting a
//! fabricated root, and a fabricated root on the EVM side mints unbacked wNIM without bound. The
//! compensating control is *detection* — everything both oracles store is recomputable from public
//! chain data, so an observer with a node on each side can re-derive every attested value and alarm
//! on any mismatch. This module is that observer's brain.
//!
//! Everything here but the EVM log scan and the metrics endpoint is pure: it takes snapshots of
//! on-chain state and source-chain observations and returns verdicts. The rest of the I/O lives in
//! the `oracle-verifier` binary, so the logic below is testable without a node.
//!
//! What it checks:
//!
//! * **Nimiq oracle** — attests the Merkle root over the EVM oracle's `DataForwarded` records. Each
//!   slot holds a Merkle node over every value written to it (`slot = H(slot ++ value)`), never a
//!   raw root, so the written values are read from the oracle's `Update` transactions, replayed
//!   under that ring rule against the slots, and each matched to the root of a prefix of the
//!   observed records.
//! * **EVM oracle** — stores Nimiq macro block hashes in a ring of Merkle nodes. Every stored hash
//!   must equal the Nimiq block hash at its height, no stored height may lie past the Nimiq head,
//!   and folding the ring again from the oracle's `Submitted` logs must reproduce the slots it
//!   holds. The bridge must mint against that oracle, and have a lock parser for every protocol
//!   version the oracle has a header format for, and each format of a version the verifier knows
//!   must be core-rs's layout of that version.
//! * **Supply (invariant I1)** — wrapped supply must never exceed the NIM actually held by the
//!   bridge, and every `Minted` log must pay the lock whose leaf it names: its value, to the
//!   destination and with the nonce the lock names, and no lock twice. Once every lock is known,
//!   a mint of a lock the node cannot prove must have the amount of one that names its
//!   destination and nonce.
//! * **Lock liveness** — each lock's mint is found by its history-tree leaf among the bridge's
//!   `Minted` logs. Proofs never expire, so an unminted lock stays mintable, unless it is at or
//!   before the EVM oracle's anchor, where no header of its epoch is stored and it is stranded,
//!   or its destination has minted its nonce already.
//! * **Configuration** — every change to the bridge's wiring or lock parsers, to the EVM oracle's
//!   header formats, or to either EVM contract's owner, as its log reports it, and every
//!   `ChangeOwner` of the Nimiq oracle. Each alarms until someone has reviewed it, so a repoint
//!   cannot happen quietly, not even one undone before the next round.

mod configuration;
mod evm_logs;
mod evm_oracle;
mod invariants;
mod metrics;
mod nimiq_oracle;

pub use configuration::*;
pub use evm_logs::*;
pub use evm_oracle::*;
pub use invariants::*;
pub use metrics::*;
pub use nimiq_oracle::*;
