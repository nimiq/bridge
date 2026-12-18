# Nimiq Interoperability Bridge — Test Plan

Companion to [bridge-architecture.md](./bridge-architecture.md). This plan covers what must be
tested to trust the bridge with real value, with emphasis on **adversarial cases**: transactions
the bridge must reject, and failure conditions to which it must react safely rather than
correctly-but-unsafely.

Every case below carries a **status** measured against the tests that exist today:

| Status | Meaning |
|---|---|
| **Covered** | An existing test asserts this, by name |
| **Partial** | Adjacent coverage exists, but the adversarial variant is not asserted |
| **Gap** | No test asserts this |

Scope: the Nimiq consensus layer (core-rs `albatross-next`, at the commit the end-to-end suite
pins), the EVM contracts, the relayer and `oracle-verifier`, and the user tooling. The design is
chain-agnostic; where a case is specific to the EVM instantiation it is marked as such.

---

## 1. What the tests exist to protect

Every case in this plan defends one of six invariants. Each is stated so it can be *asserted
mechanically* in an end-to-end run, not just reasoned about.

| # | Invariant | Statement |
|---|---|---|
| **I1** | No unbacked wrapped supply | Every `Minted` log pays a distinct lock on the Nimiq bridge, found by its history-tree leaf: the lock's value, to the destination and with the nonce the lock names. So `totalSupply(wNIM) ≤ Σ(NIM locked) − Σ(NIM released)` at every block |
| **I2** | No over-release | Every release pays a distinct burn record, forwarded by the EVM bridge and committed by a root in the Nimiq oracle, with `value + fee` equal to its amount; the bridge never pays out more than it holds |
| **I3** | Exactly-once | Each lock mints at most once and each burn releases at most once, across restarts, resubmissions, reorgs and concurrent users |
| **I4** | Custody isolation | Nothing but a valid release moves value out of the bridge; the bridge is never debited for a failed release |
| **I5** | Deterministic consensus | Bridge and oracle state transitions revert byte-identically; two nodes replaying the same blocks reach the same accounts-tree root |
| **I6** | Bounded work | No transaction can force unbounded verification work, memory or state growth |

**I5 deserves emphasis**: bridge and oracle logic runs *inside consensus*. A revert bug is not a
lost transfer, it is a **chain fork**. The oracle ring-buffer revert tests exist for exactly this
reason, and this class of test is the highest-severity area.

## 2. Test levels and CI

| Level | Location | Runs in CI? |
|---|---|---|
| Consensus unit/integration (Rust) | core-rs `primitives/{account,transaction}/tests/`, `mempool/tests/`, `blockchain/tests/` | Yes, in core-rs CI (not this repo) |
| Contract unit/security (Hardhat) | `evm/bridge/tests/`, `evm/oracle/tests/`, `evm/blake2b/tests/` | **Yes** |
| Contract fuzz and invariants (Foundry) | `evm/bridge/fuzz/` | **Yes**, in the bridge's contract job, with ten times the local fuzz runs |
| Relayer and verifier unit (Rust) | `evm-relayer/tests/` + inline `#[cfg(test)]` | **Yes**, with clippy and rustfmt |
| Tooling unit (pytest) | `python-bridge-tool/tests/` | **Yes**, with ruff and black |
| End-to-end (multi-chain) | `tests/e2e/` | **Yes**: the happy path and the sweep on every pull request that touches code, the full set nightly (§ 11). The harness's own unit tests (`-m unit`) run in the tooling job |

Cross-language formats are pinned by **golden vectors generated from the core-rs crates**: the lock
direction's (`evm/vectors-gen/`, consumed by both Hardhat projects, the bridge's fuzz tests, the
relayer and the tool, with a corpus of mutants and core-rs's verdicts on them) and the burn
direction's (`evm-relayer/vectors-gen/`, consumed by the relayer and the tool). Only they
prove byte compatibility with consensus. Both generators lock core-rs at the end-to-end PIN
(`tests/e2e/docker/nimiq-node/PIN`), and every generated vector file names that commit in its
`source`. CI fails when a generator's lock or a vector names another commit, so moving the PIN means
regenerating the vectors. The check compares the commits named, not bytes: CI does not regenerate
the vectors, so it would not notice a hand-edited `source`.

## 3. Existing coverage

The plan builds on strong coverage at every level.

**Nimiq consensus (core-rs).** Release rejections for every field of the record and the
transaction: a fabricated or superseded path, `value + fee ≠ amount`, recipient, signer, nonce gap
and duplicate, chain id, source contract, Nimiq bridge, proof variant and depth, zero value,
amounts above custody (`bridge_account_tests.rs`, `bridge_advanced_tests.rs`,
`bridge_ring_proof_tests.rs`, `bridge_record_tests.rs`). Release validity end to end through the
blockchain: a block with a failing release is rejected, the producer drops stale releases and
orders releases before oracle updates, the mempool holds one release per target, which only a
higher fee replaces, and evicts stale ones, and a withdrawn oracle fails releases closed
(`blockchain/tests/bridge_release_validity.rs`, `mempool/tests/bridge_releases.rs`). Oracle
ring semantics and exact reverts across wraps, checked against an independent model, and
reorgs at blockchain level (`oracle_contract.rs`, `blockchain/tests/bridge_oracle_reorg.rs`).
Payload bounds and robustness, including random programs over random payloads
(`bridge_payload_bounds_test.rs`, `bridge_payload_robustness_test.rs`). The Amoy `ChainConfig`
pinned byte for byte (`chain_config_golden_test.rs`). The history-proof and raw-header RPCs
(`rpc-server/tests/history_proof.rs`), and `verify_bridge_release`, the RPC copy of the release
check (`rpc-server/src/dispatchers/consensus.rs`). The K1 regression:
`a_64_byte_record_cannot_serve_as_an_inner_node_for_a_forged_record`.

Most of `bridge_contract_integration_test.rs` edits fields by hand and asserts nothing about
consensus; only `failed_outgoing_tx_with_fee_is_invalid_and_charges_nobody` is counted below.

**Contracts.** Mint through a real three-segment proof against core-rs vectors, the signature
path including EIP-1271 and delegated EOAs, deployment binding, lock parsers per version
(`EvmBridge.mint.test.js`); the strict history-record parser and the MMR verifier
(`NimiqHistory.test.js`), and both against core-rs's verdicts on mutants of its locks and proofs
(`NimiqHistory.corpus.test.js`); fuzzing of both and the bridge's invariants in Foundry
(`fuzz/`, § 10); wiring and ownership (`EvmBridge.security.test.js`); the burn layout
(`EvmBridge.burn.test.js`); ERC-2612 permits (`EvmBridge.permit.test.js`); sponsored
burns (`EvmBridge.burnAuthorization.test.js`); header validation,
owner-only submission and formats, two-step
ownership, the constructor's checks, protocol upgrades and the forwarder (`oracle.test.js`); Blake2b against the RFC and a differential fuzz (`evm/blake2b`); mint gas by
proof depth and ring length, a year late and at the transaction size limit
(`EvmBridge.gas.test.js`); deployment without the `blake2f` precompile (`Deployment.test.js`).

**Relayer, verifier, tooling.** Ingestion scoped to the oracle's `DataForwarded`, dedupe by log,
double-hashed leaves against the burn vectors, crash recovery that never writes a root twice,
micro-block inclusion not taken as finality, deep-reorg detection, log ranges halved until the
provider serves them, the proof API against the vectors, and the API's Basic auth and read-only
routes (`evm-relayer`). Header submission with backlog catch-up across an epoch, fee
bumping that never replaces another transaction at the owner's nonce and recognizes its own
pending submission after a restart, and halts on another chain's oracle or database or a pruned
header (`nimiq_to_evm.rs`). The verifier: Nimiq roots replayed under the ring rule and matched to
record prefixes, stored EVM hashes against Nimiq blocks, the ring refold, the bridge wiring and its
wNIM's decimals, lock liveness, mint pairing and the supply totals (`src/verifier/`). The tool: the
chain config against the golden blob, releases and mints against both vector sets, `init`'s
creations against the burn vectors, signed in the tool so that no key reaches the node, and `init`
before the anchor, for a wNIM not in luna and over existing contracts (`python-bridge-tool/tests`).

**End to end.** `tests/e2e/` runs the real stack for Y-01…Y-31, K1–K3 and R-04, with the
Y-12 invariant sweep after every scenario (§ 11).

## 4. Attacker model

```mermaid
flowchart TB
    A["A. Anyone<br/>(no privileges)<br/>can submit any tx to either chain"]
    B["B. Malicious relayer operator<br/>(holds no oracle key)<br/>controls what/when it relays"]
    C["C. Compromised oracle or bridge owner<br/>(TRUSTED party)<br/>can attest arbitrary roots and headers"]
    D["D. Hostile environment<br/>reorgs, lying/failing RPC, outages"]
    E["E. Bad deployer<br/>wrong chain_config or wiring"]

    A --> I["Must be fully contained<br/>by consensus + contract checks"]
    B --> I
    C --> J["Cannot be prevented — bound<br/>the blast radius and make it detectable"]
    D --> K["Must degrade safely:<br/>stall, never mis-pay"]
    E --> L["Must fail closed at creation<br/>or be detectable before funds are at risk"]
```

The design goal is that **A and B are fully contained**, **C is bounded and observable**, and
**D and E fail closed**. The test matrix is organized on that basis.

## 5. Class A — malicious user (no privileges)

The largest and most important set: redemption is open to anyone on both chains (with the
redeemer's consent), so every check below is reachable by any funded attacker.

### 5.1 Nimiq burn-release (`BridgeContract::commit_outgoing_transaction`)

core-rs test files: `primitives/account/tests/` `bridge_account_tests.rs` (*account*),
`bridge_advanced_tests.rs` (*advanced*), `bridge_ring_proof_tests.rs` (*ring*),
`bridge_record_tests.rs` (*record*); `primitives/transaction/tests/`
`bridge_oracle_contract_verify.rs` (*verify*), `bridge_payload_bounds_test.rs` (*bounds*),
`bridge_payload_robustness_test.rs` (*robustness*); `blockchain/tests/bridge_release_validity.rs`
(*validity*); `mempool/tests/bridge_releases.rs` (*mempool*),
`mempool/tests/bridge_release_recipient.rs` (*recipient*).

| ID | Attack | Must happen | Status |
|---|---|---|---|
| N-01 | Path to a root no slot holds | Reject; no balance or nonce change | Covered (*account* `bridge_outgoing_rejects_wrong_merkle_proof`; *ring* `a_proof_runs_from_the_leaf_through_the_tree_and_the_slot`): the bridge and the target's nonce are read in the invalid block's own write transaction, after the rejection |
| N-02 | `value + fee ≠` the record's amount | Reject | Covered (*account* `a_release_whose_value_and_fee_do_not_add_up_to_the_burned_amount_is_rejected`) |
| N-03 | Recipient other than the record's target | Reject | Covered (*account* `bridge_outgoing_rejects_wrong_recipient`) |
| N-04 | Replay a released burn (same nonce) | Reject; nonce store unchanged | Covered (*account* `bridge_outgoing_rejects_duplicate_nonce`): read in the invalid block's own write transaction, the bridge and the nonce are as the first release left them |
| N-05 | Skip ahead in nonces | Reject; only `stored + 1` | Covered (*account* `bridge_outgoing_rejects_nonce_gap`) |
| N-06 | Record with another chain id | Reject | Covered (*account* `bridge_outgoing_rejects_wrong_chain_id`) |
| N-07 | Path ending in a superseded slot value | Reject; a path extended by one node per later write stays valid | Covered (*ring* `a_proof_that_ends_in_a_superseded_slot_value_is_rejected`, `a_proof_stays_valid_after_k_rotations_with_k_extra_nodes`; *account* `a_release_whose_oracle_slot_was_overwritten_succeeds_with_one_more_node`) |
| N-08 | Record-tree levels beyond `max_proof_depth` | Reject before hashing; buffer levels are exact and not counted | Covered (*account* `a_release_that_would_verify_but_for_its_tree_depth_is_refused`: a path of two tree levels and one slot level commits under a bound of two and invalidates its block under a bound of one, refused as `TooDeep`; a path that cannot be folded is refused as too deep before folding; *ring* and the RPC copy assert `TooDeep`) |
| N-09 | Path of another hash variant | Reject | Covered (*advanced* `bridge_outgoing_rejects_mismatched_proof_variant`) |
| N-10 | Zero-value release (fee equal to the amount), or a zero-amount burn | Reject | Covered (*verify* `bridge_outgoing_rejects_a_zero_value_release`; *account* `a_release_whose_fee_is_the_whole_burned_amount_is_rejected`, `a_release_for_a_zero_amount_burn_is_rejected`) |
| N-11 | Amount above custody | Invalid; no partial payout | Covered (*account* `a_release_beyond_the_remaining_balance_is_refused_without_partial_payout`, `a_bridge_holding_the_value_but_not_the_fee_refuses_the_release`) |
| N-12 | Release signed by anyone but its target | Reject; a target-signed release broadcast by a third party is accepted | Covered (*advanced* `a_release_signed_by_anyone_but_the_target_is_rejected`, `a_target_signed_release_submitted_by_a_third_party_is_accepted`; end to end) |
| N-13 | A failing release (K2) | Its block is invalid; the producer drops it and keeps the rest; a release before an oracle update in one block stays valid; the mempool holds one per target and evicts stale ones; the bridge is never debited | Covered (*validity* `a_block_containing_a_failing_release_is_rejected`, `the_producer_drops_a_release_whose_nonce_is_used_and_keeps_the_rest`, `the_producer_drops_a_release_whose_slot_was_overwritten_and_keeps_the_rest`, `a_release_placed_before_an_oracle_update_in_the_same_block_stays_valid`; *mempool* `the_mempool_holds_one_release_per_target`, `the_mempool_evicts_a_release_once_its_nonce_is_used`, `the_mempool_evicts_a_release_once_its_slot_is_overwritten`, `the_mempool_checks_each_pending_release_of_a_bridge_again`, `the_mempool_evicts_a_release_once_its_oracle_is_withdrawn`; *account* `a_failing_release_is_invalid_and_never_debits_the_bridge`; end to end K2) |
| N-14 | Oversized burn payload | Bounded work | Covered (*bounds* `bridge_sender_data_over_the_policy_cap_is_rejected_off_the_wire`, `largest_burn_payload_that_can_reach_consensus_is_pinned`, and `largest_program_copies_the_payload_at_most_once_per_operation` for the work the program does on it, X-18); see CONS-1 |
| N-15 | Malformed or truncated payload | Typed error, never a panic | Covered at the parser (*robustness* `every_truncation_of_an_amoy_burn_event_is_rejected_as_too_short`, `random_payloads_against_real_programs_never_panic_and_only_fail_with_typed_errors`) |
| N-16 | Empty payload | Reject | Covered (*bounds* `empty_burn_payload_is_rejected_on_the_release_path`) |
| N-17 | Two targets, the same nonce value | Both succeed: nonces are per target | Covered (*account* `two_targets_may_release_the_same_nonce_in_one_block`) |
| N-18 | One target, two releases in a block | Sequential nonces apply in order; a repeated one invalidates the block | Covered at account level (*account* `two_releases_to_one_target_in_a_block_must_be_sequential`) |
| N-19 | Signature over a different body | Reject | Covered (*account* `a_burn_proof_signature_from_another_transaction_is_rejected`) |
| N-20 | Record from a contract other than `source_contract` | Reject: anyone can forward | Covered (*record* `a_record_from_a_contract_other_than_the_source_is_rejected`) |
| N-21 | Burn naming another Nimiq bridge (K3) | Reject | Covered (*record* `a_burn_naming_another_nimiq_bridge_is_rejected`; end to end K3) |
| N-22 | A 64-byte forwarded record used as an inner node (K1) | Reject: leaves are hashed twice | Covered (*record* `a_64_byte_record_cannot_serve_as_an_inner_node_for_a_forged_record`; end to end K1) |
| N-23 | A release drains the bridge to exactly zero (reachable through C-01) | Never pruned: the drained bridge keeps its account and nonces, refuses the burn it paid, takes locks and releases the next burn once refilled; a reorg restores the bridge and its nonces byte for byte (**I5**) | Covered (*account* `a_bridge_drained_to_zero_takes_locks_and_releases_again`, `a_forged_oracle_root_cannot_pay_out_more_nim_than_the_bridge_holds`). A bridge's `can_be_pruned` is `false`, as the staking contract's: pruning removed only the account, not its nonce store. Each drain goes through `commit_and_test`, which reverts it and compares the accounts-tree root: the reorg is at account level |
| N-24 | An outgoing transaction from the bridge that is not a release: basic format, garbage or truncated `sender_data`, an owner-signed proof | Its block is invalid; nothing moves (**I4**) | Covered (*advanced* `an_outgoing_transaction_from_the_bridge_that_is_not_a_release_invalidates_its_block`, `a_release_signed_by_anyone_but_the_target_is_rejected`). The owner signs a withdrawal of everything, as a basic transaction from the bridge's address and as a bridge transaction with no release; garbage `sender_data` and every truncation of a release follow. Each fails verification and invalidates its block, and the accounts tree, read in that block's write transaction, is unchanged. This pins that the `owner` field has no power |
| N-25 | A broadcast release re-encoded non-canonically | Reject, as oracle updates are | Covered (*advanced* `a_release_re_encoded_non_canonically_is_refused`). The target's signature is checked over a re-serialization of `sender_data`, so a re-encoding with an overlong varint kept it valid under a new hash. The nonce stopped a second payout, but anything tracking releases by hash was misled. Verification now accepts only the canonical encoding |
| N-26 | A release with bytes in its transaction `proof` field: one byte, 90,000 bytes, the target's own signature | Reject: the hash leaves `proof` out, so the padded copy keeps the release's hash | Covered (*verify* `bridge_outgoing_rejects_a_release_with_bytes_in_its_proof`; *mempool* `the_mempool_refuses_a_release_with_bytes_in_its_proof`; *validity* `a_block_carrying_a_release_with_bytes_in_its_proof_is_rejected`). Every other sender type parses `proof` exactly, but a release is signed inside `sender_data` and its `proof` was never read. Anyone relaying a release could pad it up to a block body under the same hash, keep the signed release out of every mempool it reached first as known, and fill the history store: about 106 padded releases in one epoch made that epoch's history chunk larger than the 10 MiB response limit, and no node could then sync past it. Verification now requires an empty `proof` |
| N-27 | A release naming its recipient as anything but a basic account, or carrying recipient data or flags | Refused when verified, so the mempool never holds one: it cannot keep other transactions out of blocks or fill the bridge's share of the mempool | Covered (*verify* `bridge_outgoing_rejects_a_release_to_anything_but_a_basic_account`, `bridge_outgoing_rejects_a_release_with_recipient_data_or_flags`; *recipient* `a_release_to_a_recipient_that_cannot_take_it_is_refused_by_the_mempool`, `releases_that_can_never_land_do_not_keep_other_transactions_out_of_blocks`, `releases_that_never_land_do_not_lock_other_targets_out_of_the_mempool`). The mempool checks only the bridge's side of a release, and nothing checked the recipient's type. A release naming its target as a bridge passed both, failed in every block and went back to the mempool. Sixty of them behind forty good releases made the producer cut every block after the releases, so a transfer paying 1,000 luna never landed, and a thousand filled the bridge's share of the mempool. Verification now admits a release only to a basic account, without recipient data or flags |

`verify_bridge_release`, the RPC copy of the release check, is covered by
`accepts_releases_proven_against_their_slots`, `rejects_releases_that_consensus_would_reject`,
`rejects_records_this_bridge_may_not_release`, `takes_the_fee_from_the_burned_amount` and
`follows_a_rotated_slot_with_one_more_node` (`rpc-server/src/dispatchers/consensus.rs`).

State read after `outgoing_error` (*account*) proves nothing: the helper commits against a clone.

**Finding CONS-4 (doc), fixed.** Architecture § 4.4 said a second release per (bridge, target,
nonce) is refused "unless it replaces the first under an explicit fee-bump rule", but no
replacement existed: the bridge reserves the whole amount per target, so every second release was
refused, a higher-fee one included, and a target could not unstick a release before it expired.
The mempool now replaces the pending release to a target with one whose fee is higher by a tenth,
rounded up, and by one luna at least, after checking the replacement in full; a lower fee is
refused with the fee needed, and a replaced release cannot come back. § 4.4 states the rule
(*mempool* `the_mempool_holds_one_release_per_target`,
`a_release_paying_enough_more_replaces_the_pending_one`, which also checks the replacement again
after a block, and `a_replacement_is_admitted_at_the_sender_limit`).

**Finding CONS-1 (low), fixed.** The documented 10 KB burn-payload cap
(`OutgoingTransaction::validate`) was never applied on the consensus path, and
`validate_outgoing_transaction_comprehensive` had no callers. Both are deleted, with
`validate_data_encoding`, an unused copy of the same cap. The real bound is
`Policy::MAX_TX_SENDER_DATA_SIZE` (5,000 bytes), enforced at deserialization: the largest payload
that reaches consensus is 4,897 bytes, which the *bounds* tests pin.

### 5.2 Nimiq oracle contract

core-rs test files: `primitives/account/tests/oracle_contract.rs` (*oracle*),
`primitives/transaction/tests/bridge_oracle_contract_verify.rs` (*verify*),
`blockchain/tests/oracle_update_replay.rs` (*replay*).

| ID | Attack | Must happen | Status |
|---|---|---|---|
| O-01 | Non-owner `Update` | Reject; existing hashes untouched | Covered (*oracle* `it_rejects_update_from_non_owner_without_disturbing_existing_hashes`, `it_rejects_unsigned_update`) |
| O-02 | Non-owner `ChangeOwner` | Reject | Covered (*oracle* `it_rejects_owner_change_with_invalid_signature`) |
| O-03 | Hash algorithms mixed, or differing from the stored one | Reject | Covered (*oracle* `it_rejects_mixing_hash_types`, `it_rejects_a_first_update_in_another_algorithm`) |
| O-04 | An update of more than `hash_count` values, the first included | Reject | Covered (*oracle* `oracle_rejects_any_update_exceeding_hash_count`) |
| O-05 | Withdrawal of part of the deposit | Allowed in steps, each deleting at most 50 written slots. The first below the deposit closes the oracle to updates and to its bridges' releases; the last prunes it. A withdrawal with a fee, by another signer, or deleting more slots is rejected | Covered (*oracle* `a_withdrawal_below_the_deposit_closes_the_oracle`, `a_withdrawal_deletes_at_most_its_share_of_slots`, `it_rejects_a_fee_or_another_signer`) |
| O-06 | Regular incoming transaction | Reject | Covered (*oracle* `it_does_not_support_regular_incoming_transactions`) |
| O-07 | Replay of an owner-signed update | Reject: byte for byte as a duplicate transaction, in a later block or the same one; re-encoded by its sender as non-canonical data (CONS-2) | Covered (*replay* `an_applied_update_resubmitted_byte_for_byte_is_refused`, `an_applied_update_stays_refused_after_later_updates`, `an_update_included_twice_in_one_block_is_refused`, `an_applied_update_re_encoded_by_its_sender_is_refused`; *verify* `oracle_data_must_be_canonically_encoded`) |
| O-08 | Empty update | No state change, no log, no receipt; its revert likewise | Covered (*oracle* `an_empty_update_and_its_revert_change_nothing_and_log_nothing`, on an oracle never written to and on one holding hashes; `it_handles_empty_hash_update_with_existing_hashes`). **Finding CONS-3 (low), fixed:** reverting an empty update on an oracle never written to pushed an `OracleUpdate` log its commit never emitted, since the revert's `None` case fell through to `push_log`. The revert of an empty update now returns first |
| O-09 | Revert of an update straddling the ring boundary, or after several wraps | Byte-identical prior state (**I5**) | Covered (*oracle* `it_reverts_update_straddling_hash_count_boundary`, `it_reverts_update_after_multiple_wraps`, `every_update_reverts_exactly_across_wraps`) |
| O-10 | Forged or absent revert receipt | Reject, for an owner change and for an evicting update | Covered (*oracle* `it_rejects_revert_owner_change_without_receipt`, `it_rejects_revert_of_an_evicting_update_without_receipt`, `it_rejects_revert_of_an_evicting_update_whose_receipt_has_the_wrong_length`) |
| O-11 | The ring rule | Zero on first use, then `H(old ++ value)`; a repeated root appends | Covered (*oracle* `it_implements_ring_buffer`, `every_update_reverts_exactly_across_wraps` against an independent model, `re_attesting_the_same_root_appends_instead_of_replacing`) |
| O-12 | An oracle's or a bridge's creation with the signaling flag, so with value 0 | Reject when verified, as HTLC and vesting do: the contract would hold nothing (CONS-5) | Covered (*verify* `creation_refuses_the_signaling_flag`: refused with value 0 and with a full deposit, while the same creation without the flag passes) |

**Finding CONS-2 (low), fixed.** An oracle update has no nonce: the chain's duplicate check is what
refuses it a second time, and it compares the hash of the bytes as sent, while the owner's
signature is checked over a re-serialization of the data. The decoder accepts overlong varints, so
the update's sender, the account paying its fee, could re-encode an applied update inside its
validity window and have it written again. An owner change could be replayed the same way after
being reversed. This matters only when the sender is not the owner, and a repeated root is
harmless to releases (R-05), but the write is one the owner never signed for. Verification now
accepts only the canonical encoding.

**Finding CONS-5 (high when found, low since the per-slot deposit), fixed.** A signaling
transaction must have value 0, and neither contract's verifier read the signaling flag on a
creation, so a zero-value creation passed. Applied, it stored an oracle with balance 0, which the
accounts tree asserts it never stores: the producer that took it from the mempool panicked, and so
did every node importing a block that held it. The deposit of 1,000 NIM per slot later closed the
oracle half by accident. A bridge is never pruned, so its half stored an empty bridge for good.
Both verifiers now refuse the flag on a creation.

### 5.3 External-chain mint (EVM instantiation)

Test files: `evm/bridge/tests/EvmBridge.mint.test.js` (*mint*), `NimiqHistory.test.js` (*history*),
`EvmBridge.security.test.js` (*security*), `EvmBridge.burn.test.js` (*burn*), `EvmBridge.test.js`
(*bridge*), `EvmBridge.gas.test.js` (*gas*), `Deployment.test.js` (*deployment*),
`evm/oracle/tests/oracle.test.js` (*oracle*), `evm/blake2b/tests/Blake2b.test.js` (*blake2b*).

| ID | Attack | Must happen | Status |
|---|---|---|---|
| E-01 | Forged MMR proof | Revert | Covered (*mint* "rejects a history proof that does not reach the header's root"; *history* "rejects what core-rs rejects") |
| E-02 | Mint one lock twice | Second reverts: its nonce is consumed | Covered (*mint* "consumes each destination's nonces strictly in order", "cannot be reused once the lock's nonce is consumed") |
| E-03 | Header the oracle does not hold, or a wrong or stale ring segment | Revert | Covered (*mint* "rejects a header the oracle does not hold", "rejects an empty, a wrong or a stale ring segment", "rejects an index the oracle has not written") |
| E-04 | A historic transaction that is not a lock to the bridge: another recipient, a failed transaction, an inherent, the bridge's creation, flags ≠ 0, sender = bridge | Revert; this is the unbacked-mint guard (**I1**) | Covered (*mint* "rejects every non-lock vector with a valid proof", "rejects a transfer to another Nimiq bridge account"; *history* "rejects non-zero flags…", "rejects a lock whose sender is the bridge"); flags are tested at the parser only |
| E-05 | Mint before `setOracle`, `setNimiqBridgeAddress`, `setNimiqNetworkId` or a lock parser; burn before the oracle or the Nimiq bridge is set | Revert; a refused burn forwards nothing | Covered (*mint* "refuses to mint until the oracle, the Nimiq bridge, the network and a lock parser are configured"; *burn* "refuses to burn when the oracle is not set", "refuses to burn when the Nimiq bridge address is not set", "forwards nothing when the burn reverts") |
| E-06 | Malformed historic transaction: non-canonical LEB128, trailing bytes, truncated | Revert, no out-of-bounds read | Covered at the parser (*history* "rejects a non-canonical LEB128 block number", "rejects trailing bytes", "rejects truncated input at every length"), and fuzzed: random bytes and random mutants of core-rs's transactions, overlong varints included, are parsed or refused with the parser's own reasons and never panic (`fuzz/ParseLock.t.sol`), and core-rs's verdicts on 1,200 mutants hold (§ 10) |
| E-07 | Non-owner wiring | Revert; ownership moves in two steps | Covered (*security* "rejects setOracle / setNimiqBridgeAddress / setNimiqNetworkId from a non-owner", "transfers bridge ownership in two steps…"; *mint* "lets only the owner set a parser…") |
| E-08 | Burn a single luna, or a whole balance | Burned and forwarded as is: wNIM has NIM's 5 decimals, so no balance holds dust a burn cannot release | Covered (*security* "has NIM's 5 decimals", "burns a single luna"; *burn* "burns any amount, the whole balance included") |
| E-09 | Burn zero, more than the balance, or more than a Nimiq transaction carries (`2^53 − 1` luna) | Revert | Covered (*bridge* "should reject burning a zero amount", "should fail when burning more than balance"; *burn* "refuses more than a Nimiq transaction carries") |
| E-10 | Mint a lock with `value == 0`, one to `address(0)`, or one whose `recipient_data` is longer than 56 bytes | Neither refused nor free of side effects: a zero-value lock mints zero, consumes its nonce and emits `Minted` and a zero `Transfer`, so the destination's later locks still mint. Refusing it would leave its nonce open. None reaches the bridge: only a signaling transaction may have a zero value, and both the Nimiq bridge and the parser (`flags == 0`) refuse those. The other two never mint | Covered (*mint* "mints zero for a zero-value lock and consumes its nonce", "refuses a zero-value lock with the signaling flag…", "never mints a lock to address(0)", "rejects recipient data longer than a lock's 56 bytes", of 57, 112 and 184 bytes; 184's length takes two LEB128 bytes, and the first one's low 7 bits are 56). The tool refuses a zero lock (`test_refuses_a_zero_value_lock`) and one to `address(0)` (`test_refuses_a_lock_to_the_zero_address`); `mint` refuses one made by another wallet, whether minted, authorized or sponsored (`test_never_mints_a_lock_to_the_zero_address`) |
| E-11 | Lock value at the u64 boundary (`2^64−1` luna) | Minted exactly, no overflow | Covered (*mint* "mints a lock of 2^64 - 1 luna exactly", twice, so the balance and the supply pass a u64) |
| E-12 | `mint` by anyone but the destination; `mintWithSignature` by a sponsor | `mint` reverts; the sponsor's mint credits the destination, never the submitter | Covered (*mint* "mint is reserved to the destination", "mints to the destination, not the submitter") |
| E-13 | Signature path: wrong signer, reuse on another lock, reuse after the nonce is consumed, another chain or contract, EIP-1271, an EOA with delegated code | Revert, except a valid EIP-1271 or delegated-EOA signature | Covered (*mint*, `mintWithSignature` block, and "matches the digest vector bridge-tool checks its authorizations against"). Of malformed signatures, an empty one is tried for an EOA destination ("rejects an empty signature for an EOA destination") and an all-zero one against a lock to `address(0)` (E-10); high-s and 64-byte signatures are not. OpenZeppelin's `tryRecover` returns an error for them |
| E-14 | Reentrancy through the mint recipient | Impossible: `_mint` calls nothing back, the nonce is stored first, and `mintWithSignature` reaches the destination only through `isValidSignature`, a static call | Covered (*mint* "mints once to a destination that re-enters from any callback", "…from isValidSignature") |
| E-15 | Lock naming another EVM chain id or bridge (K3) | Revert | Covered (*mint* "rejects a lock naming another chain id", "…another bridge contract"; end to end Y-23) |
| E-16 | Network id of the transaction, history record or header ≠ `nimiqNetworkId` | Revert | Covered (*mint* "requires the transaction's, the record's and the header's network to be the configured one") |
| E-17 | Lock parsers per protocol version (K4) | A version without a parser mints nothing until set; the election block activating a version is read with the previous parser; the bridge re-checks recipient and sender whatever the parser reports | Covered (*mint* "lets a version's locks wait until it has a parser", "reads the locks of the election block that activated a version with the previous version's parser", "checks the recipient and sender itself, whatever the parser reports") |
| E-18 | Oracle header checks: a gap, a repeated height, a wrong network, a decreasing timestamp, a wrong parent election hash, a wrong length, any version but the expected one; testnet election detection; format rules | Revert; formats fixed once in use, roots correctable | Covered (*oracle* "header validation", "testnet election detection (genesis 3,032,010)", "header formats", "protocol upgrades") |
| E-19 | `forward`: who is tagged as source, and the length cap | The calling contract; data above 3,584 bytes reverts | Covered (*oracle* "tags the calling contract, not the transaction origin, as source", "accepts data of exactly the cap and rejects one byte more") |
| E-20 | Burn data layout | Exactly 136 bytes, the bridge as source | Covered (*burn* "forwards exactly the 136-byte data, with the bridge as source", "places each field at the offsets…") |
| E-21 | Blake2b: known answers, block boundaries, differential fuzz, deployment without the precompile | Matches the reference; deployment fails without `blake2f` | Covered (*blake2b*, and fixed core-rs answers in *history* and *oracle*: leaf hashes, MMR roots, the 371-byte header; *deployment* "fails for EvmBridge, which deploys where blake2f exists", "fails for EvmOracle, …", in an EVM without the precompile, which Hardhat cannot remove). The bridge imports the oracle's `1_IOracle.sol`, so the interface has one copy, and *burn* "forwards through the real oracle, which tags the data with the bridge as source" runs `forward` and `DataForwarded` through `EvmOracle` |
| E-22 | MMR verifier against core-rs | Accepts every core-rs proof: a lone peak, the last leaf, a leaf left of bagged peaks | Covered (*history* "covers a lone peak, the last leaf, and leaves left of bagged peaks", "reproduces the root of every tree from every leaf"), and on 804 mutants of core-rs's proofs it verifies exactly those core-rs verifies, but for a lone leaf's proof that carries nodes, which it refuses (§ 10) |
| E-23 | EVM oracle owner boundary: a non-owner `submit`, `submitMany`, `setHeaderFormat` or `transferOwnership` | Revert; ownership moves in two steps. The counterpart of O-01 and O-02, in front of C-03 | Covered (*oracle* "only the owner can submit", for both, "only the owner sets a format", "two-step transferOwnership: nomination does not change owner until accepted", "lets only the owner nominate, never the zero address, and logs every step"). The zero address is refused, so a nomination cannot be cleared, only replaced, if need be by the owner itself |
| E-24 | A burn Nimiq can never release: a target that is not 20 bytes, or is the Nimiq bridge or the zero address; `nimiq_nonce` 0 or at least 2^64 | Revert before burning | Covered (*burn* "refuses a nonce Nimiq can never release, and burns nothing", "refuses a target that is not 20 bytes, and burns nothing", "refuses a target Nimiq can never release to, and burns nothing"): `burn` requires `0 < nimiq_nonce < 2^64`, since 0 is never `stored + 1` and `LoadEvmU64` refuses a value above u64. The Nimiq bridge sends a release and its target signs it, so a release can pay neither the bridge nor the zero address. No other Nimiq contract can sign one either, but the EVM side cannot tell an arbitrary contract's address from an account's. The tool can: `burn --no-release` refuses a target that is not a basic account (`test_an_unreleased_burn_to_an_account_with_no_key_burns_nothing`), and a burn it releases goes to its own key's address. Nor can the EVM side tell whether the Nimiq bridge it names releases its chain's burns; the tool burns only if the EvmBridge names the configured Nimiq bridge and that bridge releases the RPC's chain (`TestBurnWiring`) |
| E-25 | Two different locks naming one destination and nonce | One mints; the other reverts with nothing credited, forever (architecture § 4.3 accepts the loss) | Covered (*mint* "mints one of two locks naming one destination and nonce, and never the other") |
| E-26 | A lock from a WebAuthn, ES256 or multisig wallet, whose `proof` or `sender_data` length takes two LEB128 bytes | Mints | Covered (*history* "reads a lock from an ES256, a WebAuthn and a multisig wallet, whose proof lengths take up to two LEB128 bytes"; *mint* "mints a lock from an ES256, a WebAuthn and a multisig wallet, in nonce order", "builds core-rs's locks byte for byte"): core-rs builds and verifies an ES256, a WebAuthn and a 2-of-3 MuSig2 multisig lock (the P-256 signatures come from the p256 crate core-rs verifies with), and the last two have proofs of 129 and 133 bytes, whose lengths take two bytes. These locks are from basic accounts, which carry no `sender_data`; a two-byte one is hand-built only ("skips a sender_data whose length takes two LEB128 bytes") |
| E-27 | wNIM `permit` (ERC-2612): another signer, message, chain or contract, a replay, an expired deadline, a mint authorization passed as a permit; a permit while a lock is pending | Revert, with no allowance set; a valid permit sets exactly the signed allowance whoever submits it, and consumes no mint nonce | Covered (`EvmBridge.permit.test.js`), and in the bridge's invariants, whose handler also moves wNIM by permits (§ 10) |
| E-28 | `burnWithAuthorization`: a sponsor's burn; another signer, burn, chain or contract than the one signed, a replay, an expired deadline, a burn `burn` refuses, a permit that takes the nonce first, EIP-1271, an EOA with delegated code | Forwards exactly what the holder's own `burn` would and burns the holder's wNIM once; the invalid ones revert, burn and forward nothing and leave the nonce | Covered (`EvmBridge.burnAuthorization.test.js`), and in the bridge's invariants, whose handler also burns with authorizations and submits each twice (§ 10) |

### 5.4 Permissionless forwarder

Anyone can `forward` up to 3,584 bytes, as often as they like, and the relayer commits every
record. The cost of that lands off chain.

| ID | Attack | Must happen | Status |
|---|---|---|---|
| F-01 | Forwarder spam: many records, empty or at the cap, many in one transaction | The relayer cycle, `GET /proof` and the verifier round stay bounded, or are measured against a documented limit (**I6**) | Covered, with measured limits (architecture § 6.3, `examples/forwarder_spam.rs`). The relayer keeps the leaves and stores a range in one write; `GET /proof` finds a transaction's records by its hash and serves paths from the tree it built for the newest root, at most 64 an answer, paged by `?from_log_index=`; the verifier reads a block's logs and hashes a record once while watching, and computes a root per block, not per record, in parallel, keeping them between rounds. At a million records a cycle takes 0.13 s (was 0.41 s), `GET /proof` 8 µs for an unknown hash (was 72 ms) and 16 µs for a known one (was 0.5 s), and an answer for a transaction of 10,000 records 0.33 ms and 142 KB (was over 10 minutes, then 11 ms and 22 MB). A one-shot verifier round over 30,000 one-record blocks takes 3.9 s on 16 cores (was 48 s). A block holding more records than the provider answers with is read from its receipts. Unit: `a_kept_tree_agrees_with_a_tree_built_from_scratch`, `a_block_with_more_logs_than_the_provider_serves_is_read_from_its_receipts`, `a_crowded_block_near_the_tip_is_read_from_its_receipts`, `logs_from_receipts_match_as_the_node_matches_them`, `a_watching_round_reads_only_the_blocks_after_the_last_pinned_one`, `a_reorg_below_the_last_pinned_block_reads_every_block_again`, `a_failed_read_keeps_what_the_round_before_read`, `a_crowded_block_is_read_from_its_receipts`, `a_transaction_of_many_records_is_answered_in_pages`, `a_proof_answer_starts_at_the_log_index_asked_for`, `test_a_full_answer_is_followed_by_the_next`, `a_new_log_before_the_newest_refuses_its_whole_range`, `records_stored_before_the_index_are_indexed_once`, `prefix_roots_cover_whole_blocks`, `prefix_roots_follow_the_records_between_rounds`, `a_root_over_part_of_a_block_is_unexplained`, and the sweep (Y-12) alarms on such a root too, `test_a_root_over_part_of_a_block_is_caught`; the vectors hold an empty and a 3,584-byte record. What remains is documented, not bounded: memory grows by 128 bytes a record, a verifier that starts, or runs once, costs a hash per record per block holding records (about 80 minutes on 16 cores for a million one-record blocks, which cost 23.7 billion gas) and pays it again on every start |

## 6. Class B — malicious relayer (holds no oracle key)

A relayer that transports data but has *not* compromised an oracle key has **liveness power
only**. These tests prove that.

| ID | Attack | Must happen | Status |
|---|---|---|---|
| R-01 | Relayer serves a tampered path from `GET /proof/:tx_hash` | The CLI refuses it; broadcast anyway, Nimiq consensus drops it; no funds move | Covered end to end (Y-06) |
| R-02 | Relayer serves a proof for a burn that never happened | No oracle root commits to it: refused by the CLI and by consensus | Covered end to end (Y-15) |
| R-03 | Relayer censors a burn | The user rebuilds the record tree from `DataForwarded` logs and the buffer levels from the oracle's updates, and releases unaided | Covered end to end (Y-08), for burns a written root already covers |
| R-04 | Relayer reorders or delays | No effect on correctness: nonces are the redeemer's own sequence | Covered end to end (`test_r04_held_back_and_reordered_burns_release_in_nonce_order_once`): with the relayer stopped, the oracle's key commits the burns after a target's first one and holds that one back. Another target releases through that root, while the held-back target's second burn is refused for its nonce. The held-back burn is then committed last, out of the source chain's order, and the target's two burns release through that root in nonce order; through the honest root the relayer writes on restart, each is refused, paid once. The verifier flags both roots, and the sweep's I2 for them is expected, as in Y-14. At unit level `test_releases_under_a_reordered_root_flag_only_the_root`; Y-04 and Y-05 show releases in nonce order whatever the relay order |
| R-05 | Relayer writes a root already written | Harmless: a proof through either index folds to its slot | Covered end to end (Y-13): proofs through both indices fold to their slots, one releases through the repeated index, the other is then refused by the nonce, and the verifier stays clean; at unit level `a_repeated_root_verifies` |
| R-06 | Two relayers write to one Nimiq oracle | Every written value is a prefix root; no burn releases twice; a shorter prefix landing late is reported, not alarmed (architecture § 6.3) | Covered end to end (Y-13): a duplicate relayer with the same keys and its own database races concurrent burns, released through both relayers' proofs; a shorter prefix then lands late, and the verifier reports it and stays clean; at unit level `two_interleaved_writers_verify`, where a lagging writer's shorter prefixes are `Shrunk` and the report is clean |
| R-07 | Relayer's API exposed without auth | Proofs and the bridge's addresses are public; no key material or mutation reachable | Covered (`serves_only_its_four_get_routes`): eight methods, each sent to the four routes and to nearby paths; only a `GET` to one of the four reaches a handler |
| R-08 | Relayer withholds headers from the EVM oracle | Nothing lost: the oracle takes only the next height, and the backlog goes in with `submitMany` | Covered (`catches_up_after_an_outage_across_an_epoch`; end to end Y-20) |

**Finding OPS-1 (low), resolved.** `basic_auth_validator` in
[`evm-relayer/src/api/mod.rs`](../evm-relayer/src/api/mod.rs) compared
username and password with `!=`, which is not constant-time, and had no unit test. It now compares
both with `subtle`, in time that depends only on their lengths and not on which one was wrong.
Unit tests cover the configured credentials, a wrong password or username, and a missing
password (`the_configured_credentials_pass`, `a_wrong_password_is_refused`,
`a_wrong_username_is_refused`, `a_missing_password_is_refused`). Auth is enforced only when both a
username and a password are set, so the relayer refuses to start with one alone, and the startup
log reports auth on only when it is enforced (`test_validate_config_needs_both_api_credentials_or_neither`).

## 7. Class C — compromised owner (bounded blast radius)

Oracle owners and the EVM bridge owner are trusted by design (architecture § 5.1). These tests do
not prevent the attack; they **pin the blast radius** so it is known, bounded and detectable, and
they fail loudly if a refactor ever widens it.

| ID | Scenario | Must be demonstrably true | Status |
|---|---|---|---|
| C-01 | Nimiq oracle owner writes a fabricated record-tree root | Drains **at most the bridge's locked balance**, and only through releases that pass every other check | Covered at unit level (*account* `a_forged_oracle_root_still_only_pays_out_well_formed_releases`, `a_forged_oracle_root_cannot_pay_out_more_nim_than_the_bridge_holds`, which drains to exactly zero) and end to end (Y-14) |
| C-02 | Same, for more than custody | Refused; nothing moves (**I2**) | Covered at unit level (*account* `a_forged_oracle_root_cannot_pay_out_more_nim_than_the_bridge_holds`) and end to end (Y-14) |
| C-03 | EVM oracle owner stores a fabricated header | Unbacked wNIM can be minted, **unbounded** (I1); the asymmetry with C-01 is understood and monitored | Covered end to end (Y-26): a lock forged under a fabricated header mints, and the verifier and the sweep flag it. The contract mints against headers the real oracle accepted with made-up history roots (*mint* "reads the activating election block's locks with the previous parser, through the real oracle") |
| C-04 | An owner rewrites an existing index | Impossible: the EVM oracle takes only the next height, the Nimiq oracle only appends, and every slot commits to all it held | Covered (*oracle* "folds each write into the value it overwrites, past the first rotation", "rejects a repeated height"; core-rs `oracle_updates_are_append_only_and_never_rewrite_a_retained_index`; the verifier's `a_held_slot_that_differs_from_the_refolded_ring_is_flagged`) |
| C-05 | An owner hands ownership to an attacker | Nimiq: owner-signed `ChangeOwner`; EVM: two steps | Covered (O-02; *security* two-step ownership of the bridge; *oracle* "two-step transferOwnership: nomination does not change owner until accepted", the oracle's own) |
| C-06 | **Detection**: the oracle-verifier recomputes everything both oracles hold | A fabricated Nimiq root, a stored hash that is no Nimiq block hash, a broken ring write, or a bridge wired elsewhere raises an alarm | Covered: unit tests (`fabricated_root_is_flagged_at_its_index_only`, `honest_history_verifies_across_rotations`, `a_fabricated_header_is_flagged`, `a_held_slot_that_differs_from_the_refolded_ring_is_flagged`, `the_bridge_must_be_wired_to_the_verified_oracle_bridge_and_network`) and end to end (Y-14, Y-19, Y-26) |
| C-07 | EVM bridge owner sets a lock parser that misreads locks | Mints as much as the parser says; **detected**: the verifier pairs every `Minted` log with the lock its leaf names and alarms on another amount, destination or nonce, a leaf no lock has, or one lock minted twice | Covered at unit level (`a_mint_misreading_its_lock_is_flagged`, `a_mint_naming_no_locks_leaf_is_unbacked`, `a_lock_minted_twice_is_flagged`), and the sweep asserts the same end to end. Once the verifier knows every lock, a mint whose leaf no known lock has is compared with the locks the node cannot prove that name its destination and nonce, and alarms unless one of them locked what it minted, so a parser inflating such a lock is caught within the headroom too (`a_mint_inflating_a_lock_the_node_cannot_prove_is_flagged`); while a lock is missing, such a mint stays unverifiable. No scenario installs a faulty parser end to end |
| C-08 | EVM oracle owner sets a wrong header format | A checked field is fixed once its version is in use; a wrong root offset makes mints fail, never succeed wrongly | Covered (*oracle* "lets a format be corrected until its version is in use, then only its roots", "rejects a format a ring or MMR node could pass as…"; *mint* "fails a mint while the format's history root is wrong, and mints once it is corrected"). The verifier holds the format of every version it knows (from v3, the oldest the bridge supports) to core-rs's layout of that version, and alarms on another (`a_format_other_than_core_rs_layout_is_flagged`); the layout is checked against headers core-rs serializes (`the_core_layout_reads_every_field_of_a_header_core_rs_serialized`). A version it does not know, older or newer, is reported, not checked |
| C-09 | Nimiq oracle owner withdraws the oracle while a bridge references it | Releases fail closed and leave the mempool; custody is frozen for good, since the oracle's address is the hash of its creation and the bridge's `oracle_address` is immutable. Architecture § 5.1 lists this power | Covered (*validity* `releases_fail_closed_for_good_once_the_oracle_is_withdrawn`; *mempool* `the_mempool_evicts_a_release_once_its_oracle_is_withdrawn`). The owner withdraws the whole deposit on a chain, which needs nothing else; a ring of more than 50 written slots takes several withdrawals. The first withdrawal below the deposit already closes the oracle, before the last one prunes it (*account* `releases_fail_closed_once_the_oracle_is_closed`). A pending release is evicted from the mempool and refused again, the producer drops it, and a block carrying it, as succeeded or as failed, is invalid. The bridge keeps its balance and takes a lock. Included again, the oracle's creation is a duplicate; an oracle created otherwise alike lands at another address, and attesting the burn there releases nothing |

**C-06 and C-07 are the highest-value items in this section.** Both oracles are recomputable from
public data, so the `oracle-verifier` turns an unobservable trust assumption into a detectable
one: C-01 and C-03 become alarms rather than silent losses. Pairing each mint with its lock adds
what a supply total cannot see: an unbacked or misread mint within the bridge's headroom, which
every unminted lock adds to.

## 8. Class D — hostile environment: safe reaction, not rejection

Where the bridge must **degrade safely**: stall, retry, resume, never mis-pay.

| ID | Condition | Required safe reaction | Status |
|---|---|---|---|
| D-01 | EVM reorg removes a burn before its block is finalized | Never committed; the cursor never passes the finalized block | Covered (`unconfirmed_burn_is_not_scanned_and_cursor_stops_at_the_frontier`, `burn_removed_by_a_reorg_before_confirmation_is_never_relayed`, `the_finalized_tag_is_the_frontier`, against a mock node that reorgs and tags a block finalized; end to end Y-11, on an anvil that finalizes the block two below its tip; a fixed depth of 2 would behave the same there, so Y-11 shows the tag is served and read, and the unit tests where the frontier lies). A node that refuses the tag, or tags no block, fails the cycle and holds the cursor (`a_node_without_a_finalized_block_holds_the_cursor`, `the_final_block_is_the_one_the_node_tags_finalized`). The worker halts on a chain the bridge does not run on, and waits to start until its node tags a block finalized (`the_worker_starts_on_a_known_chain_whose_node_tags_a_finalized_block`). A stalled finality is warned about and shown on `/relay-status` (`a_stalled_finality_is_recorded`, `test_get_relay_status_impl`) |
| D-02 | Reorg of a finalized block after a root was written | Outside the model (architecture § 5.5); alarmed until an operator reconciles, not absorbed | Covered (`a_reorg_of_a_finalized_block_is_detected`, `a_deep_reorg_alarm_stays_raised_until_it_is_reconciled`, `a_node_that_lost_the_anchor_block_is_not_reported_as_a_violation`, `finality_anchor_check_classifies_every_outcome`, `a_rewrite_while_the_root_is_published_raises_the_alarm`, `test_relay_status_reports_every_deep_reorg_alarm`; end to end Y-18). The cycle continues by design and re-anchors on the new chain, but the alarm is kept in the database and listed on `/relay-status`, across restarts, until `evm_to_nimiq.reconciled_deep_reorgs` names the block's current hash; another rewrite of the block raises it again. The anchor is the hash the scanned range ends with as its logs were read, so a rewrite while its records are stored and their root published is caught by the next cycle, unless that cycle cannot read the anchor block and re-anchors unchecked. A block near the tip is anchored with the hash its header was read with; for a scan that ends in a range, a rewrite in the single call between reading the logs and that hash is not caught |
| D-03 | Relayer crashes between storing records and recording the root | Restart resumes at `cursor + 1`; each record committed once, no root written twice (**I3**) | Covered (`a_restart_between_publish_and_record_does_not_write_the_root_twice`, `an_update_still_in_flight_at_the_crash_is_waited_for_not_resubmitted`; end to end Y-07) |
| D-04 | Relayer restarts far behind the tip | Backfills every record in bounded chunks; never jumps to the tip | Covered end to end (Y-16) |
| D-05 | EVM RPC fails for a block range | Cursor not advanced; range retried, never skipped | Covered end to end (Y-17). A backend behind a load balancer that has not imported a final block yet, and answers a range query for it with no logs, holds the scan before that block until it has it (`a_final_block_a_backend_has_not_imported_holds_the_scan`), since blocks near the tip are read with their headers, by hash or from their receipts (`the_newest_blocks_are_read_with_their_headers_and_older_ones_in_ranges`, `the_scan_ends_with_the_ranges_when_the_first_block_near_the_tip_fails`, `a_crowded_block_near_the_tip_is_read_from_its_receipts`) |
| D-06 | Nimiq RPC fails while an oracle update is in flight | Reconnect and resubmit without writing a root twice | Covered end to end (`test_y17_nimiq_connection_drops_after_an_oracle_update_is_sent`): the connection drops right after the node accepted the update; the relayer reconnects, waits on the same transaction and writes the root once. Resubmission is D-07's |
| D-07 | An oracle update is never included | Loud failure; records stay pending and go in with the next update | Covered (`a_pending_transaction_is_resubmitted_at_most_retry_count_times_with_the_same_bytes`, `the_configured_wait_bounds_each_attempt`, `the_shortest_wait_resubmits_as_often_as_allowed`, `an_update_the_oracle_did_not_apply_is_not_recorded`; end to end `test_y17_an_oracle_update_is_never_included`): the node answers the update without seeing it, the relayer resubmits the same bytes, fails loudly when `oracle_transaction_wait_secs` runs out and records nothing, and the next update writes the root once |
| D-08 | Release before any root covers its burn | Clean rejection, no state change; the retry succeeds | Covered (`release_submitted_before_the_root_lands_is_rejected_and_then_succeeds_on_retry`; end to end Y-09) |
| D-09 | The slot a proof ends in is overwritten | The proof grows by one node per write and never expires; the old path is refused | Covered on Nimiq (N-07; end to end Y-10 and K2) and on the EVM: *mint* "mints through the real 1,024-slot oracle after the header's slot is overwritten, not with the old path", and on `MockOracle` windows of two and three ("stays valid when the ring grows: the sponsor extends the proof", "proves a header written several rotations ago"). *gas* "measures a mint a year late, and mints the longest ring a Polygon transaction carries" holds architecture § 4.1's figures: about 0.72M gas for 513 extra nodes, and at most 4,046 extra nodes, about 7.9 years, in 128 KB |
| D-10 | Nimiq reorg reverting a release or an oracle update | Bridge, nonces and ring restored exactly; a release moves between its short and extended proof (**I5**) | Covered at blockchain level (`a_reorg_that_drops_a_release_restores_the_bridge_and_its_nonce_ledger`, `a_reorg_that_drops_oracle_updates_restores_the_ring_buffer_across_a_wrap`, `a_reorg_across_a_wrap_moves_a_release_between_its_short_and_extended_proof`) |
| D-11 | Relayer down across an epoch boundary | The backlog is submitted in order with `submitMany`; every lock stays mintable | Covered (`catches_up_after_an_outage_across_an_epoch`; end to end Y-20) |
| D-12 | The oracle is deleted (withdrawn) while a bridge references it | Releases fail closed; custody intact. A withdrawn oracle never returns (C-09) | Covered on a chain with C-09 (*validity* `releases_fail_closed_for_good_once_the_oracle_is_withdrawn`, *mempool* `the_mempool_evicts_a_release_once_its_oracle_is_withdrawn`), and at account level for a missing oracle and a basic account at its address (*account* `releases_fail_closed_when_the_oracle_contract_is_gone_and_recover_when_it_returns`, whose return of the oracle only the initial state can stage) |
| D-13 | A node can no longer prove a lock (pruned epoch) | Nothing lost: the proof never expires on a history node; the verifier reports it unverifiable, not an alarm | Covered in the verifier (`a_mint_an_unproven_or_unseen_lock_may_pay_is_not_judged`, `heights_the_node_no_longer_holds_are_unchecked_not_failed`) |
| D-14 | A mint reverts on chain (gas spike, race) | Not reported as minted; retried; no duplicate mint | Covered: a mint that passes the pre-flight and reverts on chain raises (`test_a_mint_that_reverts_on_chain_is_not_reported_minted`), is not reported as minted, and mints once on a rerun, after which its consumed nonce is reported (`test_a_mint_reverted_on_chain_is_not_minted_and_mints_once_on_a_rerun`) |
| D-15 | A lock at or before the EVM oracle's anchor (K5) | `init` refuses to create the bridge before the anchor; the verifier alarms on such a lock | Covered (`test_refuses_before_the_anchor`, `an_unminted_lock_at_or_before_the_anchor_is_stranded`; end to end Y-24) |
| D-16 | A header version without a format | The oracle stalls and continues without a gap once the format is set; its locks mint then | Covered (*oracle* "stops at a version without a format, and continues without a gap once it is set"; *mint* "reads the history root with the oracle's format for the header's version"; `test_a_lock_whose_header_version_has_no_format_yet_mints_later`) |
| D-17 | The EVM oracle owner's header submission is stuck, dropped, outbid, or raced at the owner's nonce | Bid within a fifth of the market and outbid it when it moves; follow every hash signed at the nonce; resume its own pending submission after a restart; never replace another transaction at the nonce | Covered at unit level (`bids_stay_within_a_fifth_of_the_market_while_nothing_is_mined`, `a_market_that_moves_past_the_bid_is_outbid`, `a_submission_the_pool_dropped_goes_out_again_at_the_market`, `a_restarted_worker_recognizes_its_own_pending_submission`, `another_pending_transaction_is_queued_behind_never_replaced`, `a_nonce_taken_by_another_transaction_drops_the_submission`, `a_queued_submission_that_reverts_fails_the_round_and_is_forgotten`); end to end, Y-27 races two relayers with one key |
| D-18 | The relayer's node pruned the next header | Submit the headers it still has, then halt naming the height; retry any other refusal | Covered (`a_pruned_next_header_halts_the_worker`, `the_headers_before_a_pruned_one_go_in_before_the_halt`, `the_headers_fetched_before_a_pruned_one_all_go_in_before_the_halt`, `a_pruned_header_after_a_rejected_one_reports_the_rejection`, `a_header_declined_for_another_reason_is_retried`). The process exits when either worker halts (`a_halted_worker_stops_the_process_while_the_other_runs`; end to end Y-28, where each halt it brings about exits the process 1) |
| D-19 | An oracle update lands in a micro block reverted before finality | The root is recorded only once a macro block finalizes it; the update is resubmitted, and written again after a restart | Covered (`inclusion_in_a_micro_block_is_not_finality`, `a_block_reverted_before_finality_is_waited_out_and_the_transaction_resubmitted`, `a_root_whose_block_is_reverted_before_finality_is_written_again`) |

## 9. Class E — deployment and configuration

| ID | Scenario | Must happen | Status |
|---|---|---|---|
| X-01 | Bridge referencing a missing or non-oracle address | Reject at creation | Covered (`bridge_create_rejects_when_oracle_missing`, `bridge_create_rejects_when_oracle_addr_is_not_oracle_contract`) |
| X-02 | Bridge hash ≠ the oracle's, empty oracle included | Reject at creation | Covered (`bridge_create_rejects_hash_type_mismatch_with_oracle`, `bridge_create_checks_the_declared_algorithm_of_an_empty_oracle`) |
| X-03 | Unsupported hash (Sha512) | Reject at creation | Covered (`bridge_creation_rejects_unsupported_hash_function`) |
| X-04 | Validation program with `Assert` or `PushExpected*` | Reject at creation: every release would fail and lock the funds | Covered (`bridge_creation_rejects_a_program_that_needs_expected_values`: `Assert` and each `PushExpected*` fail verification and creation, and the same program without them creates the bridge; `test_assert_in_validation_program_permanently_locks_funds`) |
| X-05 | `source_chain_id == 0`, or `chain_config.chain_id ≠ source_chain_id` | Reject at creation | Covered (`bridge_creation_rejects_a_zero_or_inconsistent_source_chain_id`) |
| X-06 | Bridge or oracle transaction below protocol v3 | Reject | Covered (five `*_is_version_gated` tests) |
| X-07 | A program that parses but extracts the wrong fields | No consensus guard: the shipped `ChainConfig` is pinned byte for byte | Covered (`amoy_chain_config_decodes_to_the_expected_fields`, `amoy_chain_config_reserializes_to_the_pinned_blob`; the tool's `test_pinned_blob_is_the_core_rs_golden`, for the Sepolia and Ethereum mainnet blobs too, and `test_the_chains_differ_only_in_id_and_block_time`) |
| X-08 | EVM bridge repointed at another oracle, Nimiq bridge or network | Equivalent to owning the oracle; detected | Covered: the verifier checks the wiring every round (`the_bridge_must_be_wired_to_the_verified_oracle_bridge_and_network`). It also alarms on every configuration change, as its log reports it, on every round until someone has reviewed it, so a change undone between two rounds is caught too: `OracleSet`, `NimiqBridgeAddressSet`, `NimiqNetworkIdSet`, `LockParserSet`, `HeaderFormatSet`, both EVM contracts' ownership transfers, and the Nimiq oracle's `ChangeOwner` (`every_setter_and_ownership_log_is_a_change`, `a_configuration_change_alarms_until_it_is_reviewed`, `only_successful_change_owners_change_the_owner`). A reviewed block past the newest one the verifier has read and that can no longer be replaced alarms as well (the EVM block the node tags finalized, which the pinned block never lies below, and Nimiq's last macro block), and a Nimiq history that does not reach the oracle's creation leaves the owner check incomplete (`a_nimiq_oracle_owner_change_alarms_until_it_is_reviewed`, `only_a_history_with_the_oracles_creation_reaches_it`). It reports both EVM contracts' owners and nominees and the lock parsers when it starts, then any change between two rounds, and a pending nomination every round. The topics it filters on are the events in the contracts' ABIs (`the_verifier_filters_on_the_contracts_own_events`). End to end, the harness marks the deployment's own wiring reviewed, and Y-19's honest run counts its seven changes, one of every kind the verifier reads but a nomination; no scenario changes the configuration |
| X-09 | Bridge created without `source_contract` | Reject at creation | Covered (`bridge_creation_requires_a_source_contract`) |
| X-10 | `init` before the EVM oracle's anchor | Refused before anything is created | Covered (D-15) |
| X-11 | A second or redeployed bridge on either side (K3) | Redeems none of the other's transfers | Covered (E-15, N-21; *mint* "a second deployment with fresh nonces cannot redeem the first one's locks"; *burn* "names the currently wired Nimiq bridge, so a repointed bridge gets new burns only"; end to end Y-23, K3) |
| X-12 | Relayer pointed at another chain's EVM oracle or database, an oracle off the macro grid or anchored off its election blocks, a non-oracle, an oracle its key does not own, or one that holds another election block than the node's; an oracle that refuses the node's next header for its parent election hash, read at the wrong offset through the format of its latest version | Halt before submitting anything; on that refused header, halt instead of retrying it | Covered (`an_oracle_of_another_chain_halts_the_worker`, `a_database_of_another_chain_halts_the_worker`, `an_oracle_off_the_macro_grid_halts_the_worker`, `a_record_of_another_key_chain_or_oracle_is_not_this_workers`, `a_database_of_another_chain_or_oracle_halts_the_worker`, `a_database_that_records_no_target_and_no_records_is_claimed`, `an_unclaimed_database_with_records_is_claimed_only_by_their_oracle`; end to end Y-28). An oracle anchored off the node's election blocks halts at start (`an_oracle_anchored_off_the_nodes_election_blocks_halts_the_worker`; end to end Y-28), as does one that holds another election block than the node's last one at or before its latest height (`an_oracle_holding_another_election_block_is_refused_at_start`). When the oracle refuses the node's next header for its parent election, the worker compares the two again: another election block halts, whatever the header's version (`an_oracle_holding_another_election_block_halts_the_worker`). The node's own means the header's parent election hash is read at the wrong offset: that halts in the format of the oracle's latest version (`a_latest_format_reading_the_parent_election_elsewhere_halts_the_worker`) and is retried in a new version's, whose format the owner can still correct (`a_new_versions_format_reading_the_parent_election_elsewhere_is_retried`), as is a refusal the oracle has moved past (`a_refusal_the_oracle_has_moved_past_is_retried`). The worker knows the refusal by the oracle's reason, which a test reads in the contract (`the_oracle_gives_the_parent_election_reason_the_worker_looks_for`); no end-to-end test covers the halts on a refused header. An address that holds no EVM oracle or no Nimiq oracle, and a key that does not own either oracle, halt at start; after an oracle changes hands, the worker that writes it halts once its next write fails. The burn-direction worker records the EVM chain and oracle and the Nimiq network and oracle its database is for, and halts on another. A database written before that, which records none, is taken over if its newest record is a `DataForwarded` log of the configured EVM oracle on the configured chain, and with only a warning if it holds no records |
| X-13 | EVM oracle or bridge deployed with inconsistent parameters, an anchor header that does not match them, an anchor that is not an election block, or the zero network id | Revert | Covered (*oracle* "rejects inconsistent parameters", "rejects an anchor header that does not match the parameters", "rejects an anchor that is not an election block of the network", "takes any election block as its anchor, the genesis included"; *security* "rejects configuring the reserved zero network id"). A genesis given wrong can still pass an anchor off the real grid; the relayer's start-up check against its node catches that (X-12; end to end Y-28) |
| X-14 | The EVM bridge's oracle is replaced while locks are proven against the old one | Those locks mint once the new oracle holds their header, and not before | Covered (*mint* "mints a lock proven on a replaced oracle once the new one holds its header, and not before"). The replacement there is a `MockOracle`, which accepts any header. An `EvmOracle` stores no header from before its anchor, so a lock from before it can never be proven. A replacement must therefore be anchored at or before the oldest unminted lock, or that lock is stranded for good (architecture § 6.1). Once pointed at the new oracle, the verifier alarms on such a lock (D-15) |
| X-15 | `init` for an EvmBridge whose wNIM does not have 5 decimals | Refused before anything is created, reused contracts included: the program reads amounts as luna. The verifier alarms on such a bridge | Covered (`test_refuses_a_wnim_not_in_luna`, `test_reused_contracts_still_need_a_wnim_in_luna`, `the_bridge_must_be_wired_to_the_verified_oracle_bridge_and_network`; every end-to-end deploy passes the check) |
| X-16 | `init` when both configured Nimiq contracts already exist, e.g. left over from an earlier EvmBridge | Refused unless `--reuse`: the bridge's account shows neither its `source_contract` nor its program, and a bridge for another EvmBridge releases none of its burns. Even with `--reuse`, a bridge naming another oracle or chain is refused | Covered (`test_existing_contracts_are_kept_only_with_reuse`, `test_a_reused_bridge_must_name_the_oracle_and_chain`) |
| X-17 | A bridge instance on a second EVM chain, Ethereum Sepolia | Its Nimiq bridge releases that chain's burns only, and the chain's EvmBridge mints its locks only; the relayer commits finalized blocks only | Covered (the burn vectors' `crossChain`: a Sepolia and an Amoy bridge each release only a burn naming their chain and themselves, or generation fails; the tool's `test_each_chains_bridge_releases_only_its_own_chains_burns`, `test_deploys_from_the_anchor_on` for both chains, `test_refuses_a_chain_it_has_no_chain_config_for`; E-15 for locks; D-01 for the finalized tag). End to end, `E2E_EVM_CHAIN=ethereum-sepolia` runs any scenario on Sepolia's chain id and blob, with an EVM oracle of election blocks (X-19), not in CI. Not run against Sepolia itself |
| X-18 | Validation program over 64 operations | Reject at creation: every release runs the program, and an operation can copy the whole payload | Covered (`bridge_creation_rejects_a_program_over_the_operation_cap`: 64 operations create the bridge, 65 fail verification and creation; *bounds* `largest_program_copies_the_payload_at_most_once_per_operation`) |
| X-19 | An EvmOracle of election blocks only, as `bridge-tool deploy` makes on Ethereum and Sepolia, or of one macro block in any number of batches that divides the epoch | An oracle of election blocks takes exactly the next election block, each linked to the last, and an oracle of one macro block in several batches exactly the block a header interval on, election blocks included; the relayer submits only the blocks the oracle stores and refuses an interval that is no whole number of batches dividing the epoch; the tool checks a lock before any wait for the next block the oracle stores, and proves it against that block; the verifier flags one stored ahead of the chain at once | Covered (*oracle* "an oracle of election blocks: a header interval an epoch long", "an oracle of one macro block in several batches"; *mint* `mints against an election block through a real oracle of election blocks only`; relayer `an_oracle_of_election_blocks_gets_only_those`, `an_oracle_of_election_blocks_catches_up_on_election_blocks`, `an_oracle_of_every_few_macro_blocks_gets_those_and_the_election_blocks`, `an_oracle_of_election_blocks_at_a_checkpoint_halts_the_worker`, `an_oracle_of_the_nodes_election_blocks_passes`, `an_oracle_of_any_whole_number_of_batches_that_divides_the_epoch_passes`, `an_oracle_of_another_chain_halts_the_worker`; verifier `an_election_block_past_the_nimiq_head_is_flagged`, `election_blocks_alone_need_no_search_for_the_first_kept_checkpoint`; tool `TestMintFromAnOracleOfElectionBlocks`, `TestMintFromAnOracleOfSomeMacroBlocks`, `test_an_oracle_of_election_blocks_stores_them_an_epoch_apart`, `test_an_oracle_of_some_macro_blocks_stores_every_election_block_among_them`, `test_an_oracle_stores_a_header_every_whole_number_of_batches_that_divides_the_epoch`, `test_the_oracle_stores_only_election_blocks_on_ethereum_unless_told`, `test_headers_names_what_the_oracle_stores`, `test_headers_refuses_anything_but_a_layout_or_a_number_of_batches`; end to end Y-29). A mint refuses a lock that cannot mint before any wait (`test_a_lock_that_cannot_mint_is_refused_before_any_wait`), checks and proves it against the stored block only, once the chain has it, and against its own macro block before then (`test_a_lock_is_proven_against_the_election_block_of_its_epoch`, `test_checks_against_its_own_macro_block_until_the_chain_has_the_election_block`, `test_a_pruned_own_macro_block_is_not_proven_against`), waits for the stored block up to about ten minutes, and otherwise exits with status 75, saying when to come back and until when a full node serves the proof (`test_an_election_block_hours_away_says_when_to_come_back`, `test_a_lock_that_mints_later_exits_with_its_own_status`) |
| X-20 | Relayer configured with an `evm_bridge_address` that holds no EVM bridge, or one that names no Nimiq bridge or is wired to another EVM oracle than a running worker's, another Nimiq network, or another Nimiq bridge than a configured one; with the burn worker running, a `network` its EVM oracle stores no headers of; or an EVM bridge its owner rewires while the relayer runs | Refuse to start: `GET /info` would name contracts that do not belong together. Rewired at run time, `/info` answers 503 with the reason until the bridge is wired back, and the workers keep running | Covered (`the_evm_bridge_must_use_every_workers_oracle`, `the_evm_bridge_must_bridge_to_the_network_and_the_configured_nimiq_bridge`, `the_configured_network_must_be_the_one_the_oracle_stores`, `an_address_that_does_not_answer_a_bridges_views_halts`, `a_rewired_bridge_is_not_served_until_it_is_wired_back`, `info_answers_503_while_the_bridge_is_not_served`; end to end Y-30, where the instance's own wiring passes and is served, and Y-28, where a configured Nimiq bridge the EVM bridge does not name halts the relayer). What is not configured or known is served as `null` (`what_is_not_configured_or_known_is_null`); with an EVM bridge, the Nimiq bridge served is the one it names (`the_evm_bridges_nimiq_bridge_is_served`), and two different configured Nimiq bridges are refused (`two_different_configured_nimiq_bridges_are_refused`). The oracle served is the one the headers go to (`info_names_the_oracle_the_headers_go_to`); an older one without `headerInterval()` is served with a `null` interval (`an_oracle_without_a_view_answers_none`), and a node that fails the reads is retried (`a_node_that_fails_the_calls_is_retried`). The Nimiq bridge's own wiring is not checked |

**X-07 remains the most consequential configuration risk.** A wrong opcode or offset in the
program misreads real money and nothing in consensus can detect it. The golden tests pin the
decode, the re-serialization and the extraction quirks (`burn_block_height` as a logical flag, the
coin ceiling, u32 chain ids) for the Amoy blob. The Sepolia blob is built by the burn-vector
generator from the same fields with only the chain id and block time changed, and the bridges it
creates release the burns they must and no others; any other chain needs its own.

## 10. Property-based and fuzz testing

The parsers on the value path consume attacker-controlled bytes and deserve generated inputs rather
than examples.

| Target | Property | Status |
|---|---|---|
| `ValidationProgram::extract_only` | Never panics, never reads out of bounds, terminates, typed errors | Exists (`random_payloads_against_real_programs_never_panic_and_only_fail_with_typed_errors`, `random_programs_over_random_payloads_terminate_and_only_fail_with_typed_errors`) |
| Oracle commit and revert sequences | Any sequence across wraps reverts to the identical state (**I5**) | Covered (`oracle_ring_properties.rs` `any_sequence_of_updates_and_reverts_follows_the_ring_and_reverts_exactly`): random blocks of updates of every size on one to six slots, in all four algorithms and with refused updates mixed in, are applied, reverted and applied again. After every step the oracle matches a model of the ring rule, every revert restores the accounts-tree root byte for byte, and a fresh node replaying the blocks reaches the same roots |
| `MerklePath` folding | A proof validates only for its own leaf and slot | Covered (`bridge_burn_proof_properties.rs`), for random record trees and oracle histories in Blake2b, Sha256 and Keccak256. Every record proves through the tree and the buffer levels; other records, any single changed node, every prefix, a longer path and the path in another algorithm are refused; an index validates exactly when its slot holds the path's end; an inner node's children never pass as a record (`a_path_validates_only_for_its_own_leaf_and_slot`). A single-record tree's root is the double-hashed leaf (`a_single_record_trees_root_is_its_double_hashed_leaf`). Random paths of up to 255 nodes, and byte edits of an honest proof taken through the whole release path, never panic and pay only the proven record (`random_paths_never_panic_and_never_verify`, `edited_proofs_never_panic_and_pay_only_the_proven_record`) |
| Nonce store commit and revert | Nonces never regress | Covered (`bridge_nonce_properties.rs` `any_sequence_of_releases_and_reverts_keeps_the_nonces_and_reverts_exactly`): random releases per target, replays and skipped nonces included, are applied, reverted and applied again. No block lowers a nonce, a replay or a skip invalidates its block, and the store holds an entry exactly for each target paid: reverting nonce 1 removes it, reverting a higher nonce restores the one below. Every revert is compared by root |
| `NimiqUtils` lock parser and `MmrVerifier` | Never accept a malformed record or a proof core-rs rejects | Covered. Against core-rs (`NimiqHistory.corpus.test.js`), on `evm/vectors-gen`'s corpus: 1,200 mutants of core-rs's nine historic transactions and three wallet locks, by bytes set, inserted, deleted, appended or cut off. The parser reads every one core-rs reads as a lock (155) exactly as core-rs reads it, and refuses every other transaction core-rs decodes (190). Of the 855 core-rs cannot decode, it accepts 7, which the test pins by index, each for a check core-rs makes and the parser does not: three with a historic network ID that is no Nimiq network, and four with a value or fee above 2^53 − 1. No history tree holds such bytes, and the bridge refuses the three for their network besides. On 804 mutants of core-rs's 67 proofs, by nodes replaced, added, dropped, swapped or copied and the size, leaf index or transaction changed, core-rs verifies 26, mostly with sizes that add peaks the proof bags, and the verifier verifies the same but for a lone leaf's proof that carries nodes (2), which core-rs reads without looking at them and the verifier refuses. In Foundry (`fuzz/ParseLock.t.sol`), each of those transactions parses exactly when the vectors mark it a lock, as every wallet lock does, and random bytes and mutants of them are parsed or refused with the parser's own reasons, never a panic; whatever a mutated proof holds, only the tree's own transaction at its leaf index verifies (`fuzz/MmrVerifier.t.sol`). A parser without its byte bounds check panics in the fuzz tests; a verifier that ignores leftover nodes fails the corpus test, though not the fuzz test, since the tree's own leaf still verifies |
| `Blake2b` | Matches a reference for every length | Exists (differential fuzz against `@noble/hashes`) |
| `EvmBridge` invariants (Foundry) | `totalSupply` grows only by a mint consuming a destination's next nonce; no leaf mints twice; each destination's mint nonces run 1…N; nothing but a lock to this bridge mints (**I1**, **I3**) | Covered (`fuzz/EvmBridge.invariants.t.sol`). A handler drives the real bridge, lock parser and verifiers with locks built as Nimiq and the oracle serve them, each alone in its history tree under a header the oracle holds: submitted with `mint` or with a signature, by the destination or another account, signed with the destination's key or another's, with the next nonce, the one before or the one after, submitted again later, burned and transferred, also with a burn authorization or by a spender its holder permits. Faulty locks carry one fault each, of those E-01, E-03, E-04, E-15 and E-16 list, and are submitted as their destination would: another EVM chain or bridge; another Nimiq network in the transaction, the history record or the header; another recipient, or one that is not a bridge; a record that is not a transaction; a failed transaction; flags; the bridge as sender; a header the oracle does not hold; or a header whose history does not hold the lock. After every call it checks that a lock minted exactly when it had no fault, carried the destination's next nonce and came from the destination, by its call or its signature, and moved the supply, balance and nonce by that lock alone, that each burn and transfer moved the balances by its amount, that no burn authorization burned twice, and that no permit or burn moved a mint nonce. A call that reverts fails the run. The invariants: every call behaved, the supply is what was minted less what was burned, no lock minted twice, each destination's last nonce is its number of mints, and the balances add up to the supply. CI runs 512 sequences of 128 calls. A bridge that accepts a skipped nonce fails it, as does one that drops the check of the caller, the signature, the EVM chain or bridge, any of the three Nimiq networks, the oracle's ring or the history root, or a parser without its transaction, failed-transaction, recipient-type or flags check |
| Reading a NIM amount (`parse_nim_amount`) | Exact for every amount with at most 5 decimals; anything finer is refused, never rounded | Exists: every amount up to 2 NIM (`test_every_amount_up_to_two_nim_is_exact`), and generated amounts up to `MAX_LUNA` that read back exactly in four spellings, or are refused with any sub-luna digit (`TestRoundTrip`). **Finding TOOL-1 (low), fixed.** `burn` took its amount as a float and truncated `nim × 100,000`, so `burn … 0.29` burned and released 28,999 luna. Lock and burn now share `parse_nim_amount` |

## 11. End-to-end harness

[`tests/e2e/`](../tests/e2e/) runs the real system: a Nimiq `unit-albatross` devnet (a validator
and an RPC node peered with it), anvil at chain id 80002 (11155111, Sepolia's, with
`E2E_EVM_CHAIN=ethereum-sepolia`), the relayer, and the `bridge-tool` CLI,
driven from pytest. Users act only through the CLI; every assertion is recomputed from chain state
by read-only probes. Scenarios that attack the system bypass the CLI through the bridge-tool
library or raw RPC, since the CLI refuses what they send. `python tests/e2e/run.py test` runs the
happy path in a few minutes; `pytest tests/e2e` runs everything. `tests/e2e/README.md` covers
layout, markers and prerequisites.

Two facts about the devnet worth recording, since both are invisible until you try:

- **Two Nimiq nodes are required.** A lone validator reaches consensus (`min_peers = 0`) but
  cannot *accept* transactions: RPC submission publishes over gossipsub, which fails with
  `NoPeersSubscribedToTopic` at zero peers and has no local-mempool fallback.
- **Genesis must be patched to protocol version 3.** `genesis-builder` hardcodes version 1, and a
  validator only proposes a bump when `current + 1 == max_supported` (5 on `unit-albatross`), so a
  fresh chain stays at v1 forever and every bridge/oracle transaction is rejected as "not enabled
  in this protocol version". The node image patches the baked genesis to exactly 3. **Worth
  reporting upstream:** as it stands no fresh chain can reach the v3 fork through the normal
  upgrade path.

A release that would fail is dropped by the mempool without an answer (§ 4.4 of the
architecture), so scenarios that forge one wait out ten blocks and assert nothing moved.

| ID | End-to-end scenario | Assertion | Status |
|---|---|---|---|
| Y-01 | Lock → mint | wNIM credited to the lock's destination, exactly the lock's luna, by the destination's own `mint`; two locks take nonces 1 and 2; a minted lock is refused by the CLI and by the contract | Covered (`test_y01_lock_mint`) |
| Y-02 | Burn → release, with a fee | The target receives the amount less the fee; custody pays exactly the amount; nonce advances by one | Covered (`test_y02_burn_release`) |
| Y-03 | Round trip lock → mint → burn → release, of 128.14 NIM | The lock and the mint carry exactly 12,814,000 luna; the user ends where they started, to the luna; custody and wrapped supply return to where they were; each redeemer's first nonce is taken | Covered (`test_y03_round_trip`) |
| Y-04 | Concurrent users, both directions | Two users lock and mint while two burn and release, two transfers each, all at once: every figure lands on its user, mint nonces and release nonces run 1, 2 per redeemer, each burner's records carry nonces 1, 2. The lock half alone runs three users | Covered (`test_y04_concurrent_transfers_both_ways`, `test_y04_concurrent_locks`) |
| Y-05 | Two burns to one Nimiq address in flight | They release only in nonce order: the CLI and consensus refuse the second first | Covered (`test_y05_two_burns_same_address`) |
| Y-06 | Tampered proof between the API and the CLI (R-01) | The CLI folds the path against the oracle and refuses it; broadcast anyway, consensus drops it; the real burn still releases | Covered (`test_y06_tampered_proof_is_rejected`) |
| Y-07 | Relayer killed mid-flow and restarted (D-03) | The transfer completes exactly once: every written root is the root of a strictly longer record prefix | Covered (`test_y07_relayer_killed_after_storing_the_burn`, `test_y07_relayer_killed_before_seeing_the_burn`) |
| Y-08 | Relayer stopped; the user self-relays (R-03) | Release from public data alone: records from `DataForwarded` logs, buffer levels from the oracle's updates; the rebuild matches the relayer's proof byte for byte | Covered (`test_y08_self_relay_without_the_operator`, `test_y08_local_tree_matches_the_relayers`). The byte-for-byte check compares the relayer with the harness's rebuild, which shares `bridge_tool.burn_tree` with the CLI, not with the CLI's own output |
| Y-09 | Release before any root covers the burn (D-08) | Fails cleanly with nothing changed; the retry after the root lands succeeds | Covered (`test_y09_release_before_the_root_lands_then_retry`). The refusal is the CLI's: consensus never sees the premature release, which D-08 covers at unit level |
| Y-10 | Proof through an index the window left long ago (D-09) | On a two-slot oracle, the proof extended by one node per rotation still releases | Covered (`test_y10_a_proof_grows_with_its_slot_and_never_expires`) |
| Y-11 | Source-chain reorg dropping a burn not yet finalized (D-01) | Never stored or committed; unreleasable by every path; later burns relay | Covered (`test_y11_reorged_out_burn_is_never_relayed`) |
| Y-12 | Invariant sweep after every scenario | I1–I4 recomputed from chain state (below) | Covered (autouse `invariant_sweep`) |
| Y-13 | Two relayers racing (R-05, R-06) | A duplicate relayer, with the same keys and its own database, backfills and writes the root again; the burn under both indices pays once, through the repeated one. Four users then burn and release at once, half through each relayer's proofs: each burn pays once, every value written to the Nimiq oracle is a prefix root, both relayers catch up, and the newest root then covers every record. A shorter prefix landing late is reported and the oracle-verifier stays clean (R-06) | Covered (`test_y13_two_relayers_race_one_nimiq_oracle`): the index the release went through is read from its transaction on chain. Whether the race lands a shorter prefix late is timing, so the test lands one with the shared key and reads the verifier's report of it. The duplicate also races the first for the EVM oracle; no lock mints during the race |
| Y-14 | Compromised Nimiq oracle owner (C-01, C-02, C-06) | A fabricated root drains all but 1 NIM of custody through a well-formed release; a release above the remainder is refused with nothing moved; the oracle-verifier flags exactly the fabricated roots; the sweep flags I2 | Covered (`test_y14_compromised_owner_drain_is_bounded_and_detected`). It leaves 1 NIM so that the refused release has something it could pay in part: against an empty bridge, a partial payout would move nothing either. The drain to exactly zero is N-23's |
| Y-15 | Proof for a burn that never happened (R-02) | The CLI refuses it, consensus drops it, nothing moves; the real burn still releases | Covered (`test_y15_proof_for_a_burn_that_never_happened_is_rejected`) |
| Y-16 | Relayer restarts far behind the tip (D-04) | Every record from the gap backfilled in bounded, contiguous chunks, each published once, no jump to the tip | Covered (`test_y16_restart_far_behind_the_tip_backfills_in_chunks`) |
| Y-17 | Relayer RPC fails mid-relay (D-05, D-06, D-07) | The cursor never passes a failed range; the oracle update resubmits and writes the root once | Covered (`test_y17_evm_rpc_fails_for_a_block_range`, `test_y17_nimiq_rpc_down_during_oracle_update`, `test_y17_nimiq_connection_drops_after_an_oracle_update_is_sent`, `test_y17_an_oracle_update_is_never_included`). The EVM half fails `eth_getLogs` and the receipts a refused block is read from, since the relayer reads such a block from its receipts (F-01). The e2e relayer reads near the tip, block by block with each header, so it holds at the first block that may hold the oracle's logs; the unit tests halve a refused range (`a_range_the_provider_refuses_is_halved_until_it_is_served`). The Nimiq RPC refuses connections before an update is sent, drops the connection once one is sent (D-06), or answers one without passing it on, so it is never included (D-07) |
| Y-18 | Reorg while the relayer is down, cursor above the new tip (D-01, D-02) | Idles below its cursor, never stores the dropped record, relays later burns once, raises the deep-reorg alarm and keeps it on `/relay-status` until it is reconciled | Covered (`test_y18_downtime_reorg_leaves_the_cursor_above_the_tip`): the alarm names the rewritten block with both hashes, survives a restart, and clears once its current hash is listed as reconciled |
| Y-19 | Compromised EVM oracle owner stores a fabricated header (C-03, C-06) | The oracle accepts it; the oracle-verifier, clean on the honest deployment, flags its block hash | Covered for detection (`test_y19_fabricated_header_is_flagged_by_the_verifier`). Y-26 mints against a fabricated header |
| Y-20 | Relayer down across an epoch boundary (D-11) | The backlog is submitted with `submitMany`, the covering header among it, and the lock mints | Covered (`test_y20_lock_across_a_relayer_outage_over_an_epoch_boundary_mints`) |
| Y-21 | Lock stranded past its epoch | — | **Retired**: the oracle takes every header, so no lock strands; the anchor case is Y-24 |
| Y-22 | Sponsored `mintWithSignature` | A sponsor pays the gas, the destination receives the wNIM; the authorization cannot be replayed or carried to another lock | Covered (`test_y22_sponsor_mints_with_the_destinations_authorization`) |
| Y-23 | Lock naming another EVM chain or bridge (K3) | Accepted into custody, refused by the CLI and the contract; the destination's next lock takes the same nonce and mints | Covered (`test_y23_lock_naming_another_chain_or_bridge_cannot_mint[chain]`, `[bridge]`) |
| Y-24 | `init` before the EVM oracle's anchor (K5) | Refused before anything is created | Covered (`test_y24_init_refuses_to_deploy_before_the_anchor`) |
| Y-25 | A nonce front-run, both ways: a dust lock or burn naming the victim's redeemer and next nonce | The victim's own transfer redeems; the attacker redeems nothing; the sweep stays clean | Covered (`test_y25_a_dust_lock_cannot_take_the_victims_mint`, `test_y25_a_dust_burn_cannot_take_the_victims_release`): the dust goes first, and the CLI gives the victim's transfer the same nonce. The attacker's `mint` is refused as not the destination's and its own signed release of the dust is dropped (N-12); once the victim redeems, the dust is refused for its nonce, even by the victim. The sweep counts the dust as lost and the verifier the lock's nonce as used. Unit: `TestCollidingNonces` |
| Y-26 | Mint against a fabricated EVM-oracle header (C-03) | The mint lands; the verifier flags the header and the unbacked mint; the sweep flags I1 | Covered (`test_y26_a_mint_against_a_fabricated_header_is_flagged`): a copy of a real lock with the next nonce and 1,000 NIM, the only leaf of a fabricated header's history tree, mints to its destination. The verifier flags the header, the unbacked mint and the supply, and the sweep flags I1, the pass condition its `oracle_compromise("I1")` marker sets |
| Y-27 | Lock-direction faults: the relayer killed during a `submitMany` backlog, the EVM RPC refusing `eth_sendRawTransaction`, a mint after two relayers race the EVM oracle | Every lock still mints once; the oracle stays gap-free | Covered (`test_y27_relayer_killed_during_a_submitmany_backlog`, `test_y27_evm_rpc_refuses_the_relayers_transactions`, `test_y27_a_lock_mints_while_two_relayers_race_the_evm_oracle`): each lock mints once, and the oracle-verifier then finds every stored header to be the Nimiq block at its height. The oracle takes only the next height, so it cannot skip one. The relayer is killed once the first of three two-header `submitMany` batches is stored |
| Y-28 | A misconfigured relayer, and one whose oracle changes hands (X-12, D-18) | The relayer halts before submitting anything, and the process exits 1 | Covered (`test_y28_an_evm_oracle_address_holding_no_oracle_halts`, `test_y28_a_key_that_does_not_own_the_evm_oracle_halts`, `test_y28_an_evm_oracle_anchored_on_a_checkpoint_halts`, `test_y28_a_nimiq_oracle_address_holding_no_oracle_halts`, `test_y28_a_key_that_does_not_own_the_nimiq_oracle_halts`, `test_y28_a_database_of_another_evm_oracle_halts`, `test_y28_an_evm_bridge_wired_to_another_nimiq_bridge_halts`, `test_y28_the_header_relay_halts_once_the_evm_oracle_changes_hands`, `test_y28_the_burn_relay_halts_once_the_nimiq_oracle_changes_hands`): the relayer then restarts with the plain configuration, and a burn held back while the Nimiq oracle was away is relayed and released once it is back |
| Y-29 | A lock with an EVM oracle of election blocks only (X-19) | The relayer stores only election blocks; the lock mints against the election block that closes its epoch, and the verifier passes | Covered (`test_y29_a_lock_mints_against_the_election_block_of_its_epoch`): the module deploys its instance with election blocks whatever `E2E_ORACLE_HEADERS` says, so it runs with the happy path in CI. With `E2E_ORACLE_HEADERS=election`, the default under `E2E_EVM_CHAIN=ethereum-sepolia`, every instance stores only election blocks, and Y-20 and `test_y27_relayer_killed_during_a_submitmany_backlog`, which need a backlog of headers within an epoch, are skipped. The e2e workflow, dispatched with `oracle_headers: election`, runs the full set with election blocks only |
| Y-30 | The relayer's `GET /info` (X-20) | It names the instance's EVM bridge and oracle, the EVM chain ID, the oracle's header interval, and the Nimiq network, bridge and oracle | Covered (`test_y30_info_names_the_instance`); Y-29 reads the epoch there as the header interval of an oracle of election blocks |
| Y-31 | Sponsored `burnWithAuthorization` | A sponsor pays the gas, the holder's wNIM burns and releases to its Nimiq address; the authorization cannot be replayed | Covered (`test_y31_sponsor_burns_with_the_holders_authorization`) |
| K1 | A 44-byte forward used to forge a release | Dropped: the double-hashed leaf leaves the path one hash short | Covered (`test_k1_a_44_byte_forward_cannot_forge_a_release`) |
| K2 | Two releases for one nonce; a release against an overwritten slot | One lands and custody pays once; the stale one is refused, and a fresh proof releases | Covered (`test_k2_two_releases_for_one_nonce_pay_once`, `test_k2_a_release_against_an_overwritten_slot_debits_nothing`) |
| K3 | A burn naming another Nimiq bridge on the same oracle and source | Not released there; released by the bridge it names | Covered (`test_k3_a_burn_naming_another_nimiq_bridge_is_not_released_there`) |
| N-12 | A release signed by anyone but its target | Refused whether it pays the target or the signer | Covered (`test_a_release_signed_by_anyone_but_the_target_is_refused`) |

Y-01…Y-03, Y-22 and Y-12 run on every pull request that touches code and on every push to main,
as the `End-to-end` job of the `Tests` workflow; the full set runs nightly
([`e2e.yml`](../.github/workflows/e2e.yml)). Both pull the Nimiq node image from GHCR, tagged by
the PIN and a hash of its Dockerfile. A cold build of core-rs is 20–40 minutes, far too slow for a
pull-request job, so the first run that finds no image for its tag builds and publishes it and
every later run pulls it: a pull request that moves the PIN pays for the build once. The relayer
image is always built from the change under test, with its dependencies cached. A failed run
uploads the compose logs, those of every relayer the fixtures started included.
`pytest tests/e2e -m unit`, which needs no docker, runs in the tooling job.

**The sweep (Y-12).** Everything is recomputed from chain history after every scenario:

- **Mints** come from the EVM bridge's `Minted` logs. Each is paired, by the history-tree leaf it
  names, with the lock it pays (the leaf from the lock's history proof): it must pay that lock's
  value in wNIM, to the destination and with the nonce the lock names, and only a lock naming
  this chain and bridge. No leaf mints twice, and each destination's mint nonces run 1…N. This
  catches an unbacked mint well within the bridge's headroom, which the supply totals cannot.
- **Burns** come from the records the EVM bridge forwards through the EVM oracle, which are what
  the Nimiq oracle commits to and releases prove against. Records others forward are not burns,
  and only a burn naming this Nimiq bridge and chain can release here.
- **The Nimiq oracle** is replayed from its `Update` transactions under the ring rule and must
  reproduce its slots; every value written to it must be the root of a prefix of the records,
  and every release must pay a burn such a root covers.
- **Totals and custody**: `totalSupply == minted − burned`, `minted ≤ locked`,
  `released ≤ burned`, and the bridge account holds exactly `seed + locked − released`.

Cross-chain transfers are not atomic, so the chains legitimately disagree while one is in flight:
value is locked before it is minted, and burned before it is released. Both gaps put supply
*below* its backing, and the dangerous direction is never a valid intermediate state, so the
sweep asserts the directional guards rather than equality and reports the gaps as pending.

Each release is paired with the burn whose record it carries, by identity, as each mint is with
the lock whose leaf it names: it must pay that burn's amount to its target. Consensus only accepts
nonce `stored + 1` per target, so a target's releases prove exactly nonces `1..N` for its stored
nonce. A transfer not yet redeemed is *pending* while its nonce is above its redeemer's counter, and
*lost* once it can never redeem here: another transfer took its nonce, a loss architecture § 4.3
accepts, or a lock names another chain or bridge. A dust burn or lock at someone's nonce is
therefore lost once the victim redeems their own (Y-25), neither a violation nor in flight.

Quiescence is checked per transfer: a test may not leave in flight a transfer that was not in flight
before it, and one that means to carries `@pytest.mark.leaves_pending`. Nor may it lose one, as an
honest transfer stuck behind a reused nonce is, unless it carries `@pytest.mark.loses_transfers`, as
Y-23 and Y-25 do. Judging what a test added rather than absolute state stops a single mid-flight
failure from re-failing every later test in the module, and comparing transfers rather than total
value keeps a new strand from hiding behind an old one that lands. Y-14, Y-26 and R-04 carry
`oracle_compromise`, which turns the sweep's finding into the pass condition: I2 for Y-14 and R-04,
I1 for Y-26. The checker has its own unit tests
([`test_invariants_unit.py`](../tests/e2e/tests/test_invariants_unit.py)) that run without docker: a
wrong oracle either cries wolf or stays silent through a real violation, so both directions are
asserted, and removing any one check fails one of them. Pairing implies `minted ≤ locked` and
`released ≤ burned`, so their tests read the finding itself. The sweep reuses
`bridge_tool.burn_tree` and its leaf hash, so on the burn side it is not independent of the CLI.

**Defects the harness found.** All lived in the seams between components, invisible to the unit
suites; `tests/e2e/README.md` lists them. On the earlier design: a release-payload serialization
mismatch that made consensus reject every single-burn release, an unscoped relayer log query that
ingested other deployments' burns, the relayer's oracle-update crash window, ring positions used
as oracle indices, and burn nonces blind to burns in flight.

## 12. Priorities

**P0 — before any value at risk**

The end-to-end suite runs in CI: Y-01…Y-03, Y-22 and the sweep on every pull request, the full set
nightly (§ 11).

1. Run the `oracle-verifier` continuously against the deployment, with alerting proven by a
   deliberately injected bad root and header on a devnet (Y-14 and Y-19 do this locally).

**P1 — before mainnet**

2. Fuzz targets marked *Not found* or *Partial* in § 10, the lock parser and MMR verifier first.

**P2 — hardening**

None open.

## 13. Exit criteria

- Every **Gap** row above is either implemented or has an accepted, written risk rationale.
- I1–I6 asserted mechanically in the end-to-end harness, not merely argued, and the harness
  running in CI.
- Fuzz targets run continuously with zero panics and zero out-of-bounds findings.
- The `oracle-verifier` runs against the target network, with alerting proven by a deliberately
  injected bad root and header on a devnet.
- P0 and P1 complete before mainnet custody; no test in the suite is skipped or ignored.

*Rewritten for the implemented design on 2026-11-05, against this repository at the end of the
bridge re-architecture and core-rs `albatross-next` @ `5546ba6cb` (the end-to-end PIN).
Statuses come from the test sources at those revisions; re-check them when either side moves.
Re-reviewed the same day: every cited test was resolved by name and read against its row. On
2026-11-10 the PIN moved to core-rs `albatross-next` @ `1d6a5bd5f`, which keeps a drained
bridge (N-23). On 2026-11-17 it moved to core-rs `1d6e3d6dc` (PR #4092), which accepts only
canonically encoded releases (N-25), fixes CONS-3 and deletes the unused payload validators
(CONS-1). On 2026-11-26 it moved to core-rs `albatross-next` @ `d2b43f22e`, where those changes
were merged; the node's code is the same. On 2026-12-02 `albatross-next` was rewritten, which
left `d2b43f22e` on no branch, and the PIN moved to its new head `3a38f868b`. The bridge and
oracle code is the same. The upstream commits it also brings in reject duplicate leaves in MMR
proofs and small-order keys in the mempool. On 2026-12-04 C-09, D-12 and CONS-4 were marked from
core-rs `67de9e0cf` (PR #4141), which withdraws an oracle on a chain and lets a release that pays
more replace a pending one. That PR sits on the mempool's recheck of pending releases; the PIN
did not move. The same day the § 10 rows for oracle sequences, `MerklePath` folding and the nonce
store became Covered by property tests in core-rs `primitives/account/tests/`, in core-rs PR
#4142 (`ebbaaf08b`). It adds only tests, so the PIN did not move. On 2026-12-08 it moved to
core-rs `341e69c7e` (PR #4143), which keeps each oracle slot in a leaf of its own, caps an oracle
at 500 slots with a deposit of 1,000 NIM each, and has its owner withdraw it in steps that delete
at most 50 slots. N-26 and N-27 were added the same day; their tests, core-rs `eff71fb1c` and
`c0665f34c` (PR #4148), are in that PIN. On 2026-12-09 O-12 and CONS-5 were marked from core-rs
`362277dc6` (PR #4153), which refuses the signaling flag on an oracle's or a bridge's creation;
the PIN did not move.*
