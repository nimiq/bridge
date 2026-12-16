# Lock-direction golden vectors

The EVM contracts read data produced by Nimiq byte for byte: the oracle stores macro headers and
the bridge verifies history-tree proofs and parses historic transactions. A hand-written encoder
in the tests could share a misreading with the contracts, so this crate generates the test vectors
with core-rs itself. Passing them is what shows the contracts serialize, hash and parse exactly as
Nimiq does.

core-rs follows `albatross-next` in `Cargo.toml`, and the committed `Cargo.lock` pins the exact
commit: the one the end-to-end node runs, `tests/e2e/docker/nimiq-node/PIN`. Every vector file
records that commit in its `source` field. core-rs sets the oldest Rust it builds with as
`rust-version` in its `Cargo.toml`. If your default toolchain is older, cargo names that version:
run `cargo +<version> …` with it.

```
cd evm/vectors-gen
cargo run --release -- ../oracle/tests/vectors ../bridge/tests/vectors
```

The output is deterministic: rerunning writes byte-identical files. Commit the JSON together with
any generator change. When the PIN moves, move with it:

```
cargo update -p nimiq-block --precise "$(cat ../../tests/e2e/docker/nimiq-node/PIN)"
```

Then regenerate, the RPC vector below included, and commit `Cargo.lock` with the JSON. CI fails
while either generator's lock or any vector's `source` names another commit.

## Fixed values

The vectors are built for one setting, so tests can use these values as constants:

- **Nimiq:** testnet (`NetworkId::TestAlbatross`, id 5) with core-rs's testnet policy: 60 blocks
  per batch, 43,200 per epoch, genesis at 3,032,010. Headers are protocol version 3, except the
  version check below. Historic transactions are timestamped from a fixed base time.
- **EVM:** locks name Hardhat's chain id (31337) and
  `0x5fbdb2315678afecb367f032d93f642f64180aa3`, the address of the first contract the first
  account deploys on a fresh Hardhat network, so mint tests can satisfy the deployment binding.
  The mint destination is Hardhat's second account,
  `0x70997970c51812dc3a010c7d01b50e0d17dc79c8`.

## `evm/oracle/tests/vectors/macro-headers.json`

- `layout`: field offsets in the 371-byte header content serialization (v2+).
- `anchor`: a testnet election block (height 3,464,010 = genesis 3,032,010 + 10 epochs, which is
  not a multiple of the epoch length).
- `macroChain`: the first three checkpoints after the anchor, the last checkpoint before the next
  election, that election, and the checkpoint after it. Intermediate headers are omitted; tests
  that need a gap-free chain build it with a JS builder checked byte for byte against these.
- `versionCheck`: one header serialized as v1 (339 bytes, no `diff_root`), which the oracle must
  reject, and as v2 (371 bytes), which it accepts.

Headers are synthetic (placeholder roots, no validators), but core-rs serializes and hashes them:
`blockHash = blake2b256(content)`.

## `evm/bridge/tests/vectors/history-proofs.json`

- `historicTransactions`: leaf preimages with `accept` and the rejection `reason`: a lock and a
  second lock (Extended, recipient type Bridge, 56-byte data), the bridge's creation transaction,
  a reward inherent, a Basic-format transaction, a failed lock, a lock with the old 28-byte data,
  a transfer to the bridge address with recipient type Basic, and an unrelated transfer.
  `expected` holds the fields the parser must extract from accepted locks.
- `leaves`: the 16 leaves the trees are built from, in order.
- `trees`: MMRs of 1, 2, 3, 7, 8, 11 and 16 leaves with their roots, a proof for every leaf
  (`mmrSize` and `nodes` exactly as core-rs's `Proof`), and a header whose `history_root` is the
  tree's root.
- `checkpointProofs`: proofs from the 16-leaf tree against the 11-leaf root, built with that
  state's size, as a proof against an earlier checkpoint header would be.
- `largeTree`: an MMR of 1000 leaves, leaf `i` being `leaves[i % 16]`, whose peaks are up to 9
  levels high, with its root and proofs for the first and last leaf under each peak.
- `walletLocks`: locks to the same destination, with nonces 1 to 3, from wallets other than a
  single Ed25519 key: ES256, a WebAuthn passkey (ES256), and a 2-of-3 multisig signed with core-rs's
  MuSig2 wallet. core-rs verifies each, and the WebAuthn and multisig proofs are long enough that
  their length takes two LEB128 bytes; `proofLength` records it. They have a tree of their own,
  with a header and a proof for each lock. ES256 and WebAuthn signatures are deterministic
  (RFC 6979), and the MuSig2 nonces are derived from each signer's key and the message.

## `evm/bridge/tests/vectors/fuzz-corpus.json`

Mutants of the historic transactions and proofs above, each with core-rs's verdict, for the bridge
tests to check the parser and the verifier against core-rs on inputs nobody wrote by hand. A
mutant is its base and the edits that make it, applied in order, so the file stays small; the
tests apply them as the generator does. The edits come from a fixed-seed generator, so the file is
the same on every run.

- `locks`: 100 mutants of each of the nine `historicTransactions` and three `walletLocks`, by bytes
  set to random or edge values, inserted, deleted, appended or cut off. `verdict` is `lock` when
  core-rs decodes the bytes, serializes them back to the same bytes and finds a lock to the
  bridge, with what the parser must read in `lock`; `other` when it decodes and re-serializes
  them but they are no such lock; and `undecodable` otherwise. Every history-tree leaf is a
  transaction core-rs serialized, so no tree holds undecodable bytes. `NimiqHistory.corpus.test.js`
  pins, in `ADMITTED`, the undecodable mutants the parser still reads as locks; after a regeneration
  that moves them, its failure lists the new ones to copy there by hand.
- `proofs`: 12 mutants of each of the 67 proofs above, by nodes replaced, added, dropped, swapped
  or copied, and the tree size, leaf index or transaction changed. `accept` is whether core-rs's
  `HistoryTreeProof::verify` accepts it against the base's root. `txs` lists the 16 leaves and the
  three wallet locks the bases' `tx` index into.

## `evm/bridge/tests/vectors/rpc-history-proof.json`

The output of core-rs's own RPC handlers, recorded by `examples/rpc_history_proof.rs`. It builds a
chain with an oracle, a bridge and a 56-byte lock, then records what `getTransactionHistoryProof`
and `getRawMacroHeader` serve for the lock against two checkpoint blocks and the election block of
its epoch. `response` is the RPC result verbatim; `blockHash` and `historyRoot` are read from the
block. The chain uses core-rs's unit-test policy and network (`NetworkId::UnitAlbatross`, id 7), not
the testnet values above, so that it is short enough to produce in full. It is produced with a
seeded RNG, so the file is the same on every run.

```
cd evm/vectors-gen
cargo run --release --example rpc_history_proof -- ../bridge/tests/vectors
```
