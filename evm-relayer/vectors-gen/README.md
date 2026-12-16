# Burn-direction golden vectors

The relayer commits forwarded records to a Merkle tree and publishes its roots to the Nimiq oracle,
and the tool builds releases that Nimiq consensus checks byte for byte. Both must hash, fold and
serialize exactly as core-rs does, so this crate generates their test vectors with core-rs itself
(`docs/bridge-architecture.md` § 4.1, § 4.2, § 6.2).

core-rs follows `albatross-next` in `Cargo.toml`, and the committed `Cargo.lock` pins the exact
commit: the one the end-to-end node runs, `tests/e2e/docker/nimiq-node/PIN`. The JSON records it
in its `source` field. core-rs sets the oldest Rust it builds with as `rust-version` in its
`Cargo.toml`. If your default toolchain is older, cargo names that version: run
`cargo +<version> …` with it. This is a standalone crate rather than an example of the relayer,
with its own `Cargo.lock`, so it moves to the PIN without the relayer.

```
cd evm-relayer/vectors-gen
cargo run --release -- ../tests/vectors ../../python-bridge-tool/tests/vectors
```

The output is deterministic: rerunning writes byte-identical files. Commit the JSON together with
any generator change. When the PIN moves, move with it:

```
cargo update -p nimiq-transaction --precise "$(cat ../../tests/e2e/docker/nimiq-node/PIN)"
```

Then regenerate, and commit `Cargo.lock` with the JSON. CI fails while either generator's lock or
any vector's `source` names another commit. The relayer's and the tool's tests both check that
their copies are identical.

While generating, core-rs checks everything it emits. The oracle and the bridge are created with
core-rs's transaction builder and committed through `Accounts`. Every oracle update is an
owner-signed transaction. After each update, the bridge's `verify_burn_proof` checks every record
of every published root. The mempool admits the release (`reserve_balance`), and the next block
applies it.

## Fixed values

- **Nimiq:** testnet (network id 5), protocol version 3.
- **Records:** the `EvmBridge` is `0xb2…b2`, the stand-in address that core-rs's pinned Amoy blob
  carries, so that blob is exactly this bridge's `ChainConfig`. Another forwarding contract is
  `0xc3…c3`, and another Nimiq bridge `0xd4…d4`.
- **Oracle:** 4 slots, so that a few updates rotate the buffer (Amoy's has 1000), Blake2b.
- **Keys** are derived from labels, so addresses and signatures are reproducible. The release's
  private key is in the JSON.

## `burn-vectors.json`

- `recordLayout`: field offsets in the 156-byte record.
- `records`: 18 records in the relayer's order. Each has `record`, `inner = blake2b(record)`,
  `leaf = blake2b(inner)`, the fields the Amoy program extracts (`parsed`, null if it rejects the
  record), and whether this bridge may release it (`releasable`, `reason`). Besides burns, there are
  records the tree commits but nobody can release:
  - a burn-shaped record from another contract;
  - the 64-byte K1 record;
  - burns naming another Nimiq bridge or another chain;
  - a one-byte record;
  - a record with no data, and one with the 3,584 bytes `forward` takes at most. They come last,
    and no update writes a tree that holds them.
- `trees`: trees over the first 1, 2, 3, 4, 5, 7, 8, 11, 16 and 18 records, with the root and
  every leaf's path. A path is leaf level first, and `left` means the sibling is the left operand.
- `chainConfig`: the Amoy blob, byte-identical to core-rs's `chain_config_golden_test.rs`, with its
  decoded fields and its 23-op program.
- `sepoliaChainConfig`: the Ethereum Sepolia blob. It differs from Amoy's only in the chain id,
  11155111, and the block time, 12 s.
- `ethereumChainConfig`: the Ethereum mainnet blob, Sepolia's but for the chain id, 1.
- `crossChain`: a second Nimiq bridge, created with the Sepolia blob, and four burns: one for each
  chain and its bridge, and two that name one chain and the other's bridge. Each bridge releases
  only the burn naming its own chain and itself; the generator fails otherwise.
- `oracle.updates`: six updates that write the trees' roots. The fourth writes four at once and wraps
  around the buffer. Each update lists:
  - its `writes`: index, slot, value, and the slot's value `before` and `after`;
  - the `slots` after it;
  - for every index written so far, the buffer `levels`: the slot's value before that index, then
    each value written to the slot since.
- `proofs`: complete paths (tree levels, then buffer levels), the slot value each ends in, and its
  serialized `AnyMerkleProof::Blake2bPath`.
- `rejectedProofs`: a proof that missed a rotation, and the K1 forgery. Consensus refuses both.
- `release`: record 0, released against the newest root with a fee of 1,000 luna. It includes the
  key, the path, the signed message, the signature, `senderData`, the full transaction and its hash.
