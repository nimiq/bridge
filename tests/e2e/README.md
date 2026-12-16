# End-to-end harness

Runs the real system — Nimiq single-validator devnet, anvil, the relayer, and
the `bridge-tool` CLI — and asserts test plan §11 scenarios plus the I1–I4
invariant sweep (Y-12) after every test.

## Prerequisites

- Docker (compose v2), Node 22 or later with npm, and the repo venv at `./venv` (python ≥ 3.11, as CI runs it).

## Quickstart

```
python tests/e2e/run.py build   # docker images + hardhat compile + pip installs (slow once)
python tests/e2e/run.py test    # Y-01..Y-03, Y-22 + invariant sweep (~2 min)
python tests/e2e/run.py down    # tear down + wipe runtime state
```

Extra arguments go to pytest, so `run.py test -k Y-03` runs one scenario by its
test plan id.

`run.py test` selects the `happy_path` marker only; plain `pytest tests/e2e`
runs the full set. The burn direction's scenarios are in `tests/test_burn_*.py`,
the lock direction's in `tests/test_lock_*.py`, and the three that cross both
ways, the round trip (Y-03), concurrent users (Y-04) and the nonce front-run
(Y-25), in `tests/test_round_trip.py`, `tests/test_concurrency.py` and
`tests/test_front_run.py`.

| Marker | Scenarios |
|---|---|
| `happy_path` | Y-01 lock and mint, Y-02 burn and release, Y-03 round trip, Y-22 sponsored `mintWithSignature`, Y-29 a lock minted against its epoch's election block, with an EVM oracle of election blocks only, Y-30 the relayer's `GET /info` |
| `concurrency` | Y-04 concurrent users (both ways, and the lock half alone), Y-05 two burns to one address, Y-13 two relayers on one Nimiq oracle |
| `adversarial` | Y-06, Y-15 forged proofs, Y-08 self-relay, K1, K3 and a foreign signer's forged releases, K2 double and stale releases, Y-19 fabricated EVM oracle header, Y-23 misbound locks, Y-24 `init` before the anchor, Y-25 nonce front-run, Y-26 a mint against a fabricated header |
| `recovery` | Y-07 relayer crashes, Y-09 premature release, Y-10 proofs grown across rotations, Y-11, Y-18 source-chain reorgs, Y-16 far-behind restart, Y-17 RPC failures, Y-20 relayer outage over an epoch boundary, Y-27 lock-direction faults, Y-28 relayer halts |
| `oracle_compromise` | Y-14 compromised Nimiq oracle owner, Y-26 compromised EVM oracle owner, R-04 a relayer holding back and reordering burns |
| `evm_clock_jump` | Y-16, which mines EVM blocks faster than real time and so runs last: anvil's clock stays ahead of the Nimiq chain's for the rest of the session, and the oracle-verifier would see the Nimiq node as behind |

A release that would fail is dropped by the mempool without an answer, so the
scenarios that forge one wait out ten blocks and then assert nothing moved.
Y-06 and Y-15 are slower still: the CLI checks every served path against the
Nimiq oracle and refuses a forged one only after its oracle sync loop gives up.

`pytest tests/e2e` works directly for iteration — conftest owns the compose
lifecycle. `--keep-stack` leaves the stack running after the session for
debugging (`docker compose -f tests/e2e/docker/compose.yaml logs -f nimiq`).

`pytest tests/e2e -m unit` runs the harness's own logic tests with no docker at
all (the stack fixture resolves lazily, so tests that ask for no chain never
start one).

The relayer commits a record once anvil tags its block finalized, as it does
on every chain. anvil runs with one slot an epoch, so it finalizes the block two
below its tip (`configgen.FINALIZED_DEPTH`); the stack fixture checks that at
start, so the scenarios that wait for it fail there if the two disagree.

`E2E_EVM_CHAIN=ethereum-sepolia` runs the suite as an Ethereum Sepolia
deployment: anvil serves Sepolia's chain id, 11155111, `bridge-tool` deploys
the Nimiq bridge with Sepolia's chain config. The relayer waits for the
finalized block on either. The default is `polygon-amoy`.

`E2E_ORACLE_HEADERS` sets the Nimiq headers the EVM oracle stores: `macro`,
every macro block, or `election`, only the election blocks. By default it is
what `bridge-tool deploy` picks for the chain: election blocks on Sepolia,
every macro block on Amoy. With election blocks, Y-20 and Y-27's relayer killed
during a backlog, which need a backlog of headers within an epoch, are skipped.
Y-29 deploys its instance with election blocks either way.

## CI

[`.github/workflows/e2e.yml`](../../.github/workflows/e2e.yml) runs the suite. The `Tests`
workflow calls it with the happy path on every pull request that touches code and every push to
main; on its own it runs the full set nightly, and either suite on demand (Run workflow on its
Actions page), where `oracle_headers` sets `E2E_ORACLE_HEADERS`: `chain`, the default, keeps the
chain's own.

The node image is pulled from `ghcr.io/nimiq/bridge/e2e-nimiq-node`, tagged
`<PIN>-<first 12 hex digits of the Dockerfile's sha256>`. When no image has that tag, the run
builds and publishes it first, which takes the cold core-rs build. The relayer image is built from
the checkout every time, with its dependencies cached as their own layer. A failed or timed-out run
uploads `compose.log`, the logs of every container the run started, relayers included, as the
artifact `e2e-logs-<suite>-<attempt>`.

## The invariant sweep

`invariant_sweep` is autouse: after every scenario it recomputes I1–I4 from
chain state. It reads mints from the EVM bridge's `Minted` logs and pairs each
with the lock it pays by the history-tree leaf the log names, so a mint must pay
its lock's value to the destination and with the nonce the lock names, once. It
reads burns from the records the bridge forwards through the EVM oracle, and
replays the Nimiq oracle under the ring rule: every value written to it must be
the root of a prefix of those records, and every release must pay the burn
whose record it carries, which such a root covers. Two things to know before
writing a test against it.

**In-flight transfers are legal.** A transfer is committed on one chain before
it lands on the other, so supply legitimately sits below its backing in the
meantime. The sweep asserts the directional guards that hold at every instant
(`minted ≤ locked`, `released ≤ burned`) and reports each transfer not yet
redeemed as pending, or as lost once it never can be, as when another transfer
took its nonce (Y-25), rather than treating them as violations.

**Quiescence is judged per transfer.** A test may not leave in flight a
transfer that was not before it; one that deliberately ends mid-flight must
say so with `@pytest.mark.leaves_pending`. Nor may it lose one, as a transfer
stuck behind a reused nonce is, unless it carries `@pytest.mark.loses_transfers`
(Y-23, Y-25). Blaming what a test added rather than absolute state keeps one
failure from cascading into every test after it in the module.

## Topology

| Service         | Image                     | Host port | Notes |
|-----------------|---------------------------|-----------|-------|
| nimiq-validator | interop-e2e/nimiq-node    | —         | unit-albatross, single validator, produces all blocks |
| nimiq           | interop-e2e/nimiq-node    | 8648      | RPC-facing node peered with the validator; WS at `/ws` |
| anvil           | ghcr.io/foundry-rs/foundry| 8545      | `--chain-id 80002` (or the `E2E_EVM_CHAIN` profile's) `--block-time 1 --slots-in-an-epoch 1`: finalized two blocks behind the tip |
| relayer         | interop-e2e/relayer       | 8080      | started per bridge instance by the fixture, never with the base stack |
| relayer2        | interop-e2e/relayer       | 8081      | duplicate deployment (own database, same keys), started only by Y-13 |

Two Nimiq nodes because gossipsub cannot publish with zero peers: a lone node
produces blocks but rejects every RPC-submitted transaction
(`NoPeersSubscribedToTopic`). The image also patches the baked genesis to
protocol version 3 — upstream genesis is v1 and the validator only proposes a
bump when `current+1 == max_supported` (5 on unit-albatross), so a fresh chain
could otherwise never activate the bridge (block version ≥ 3).

The relayer validates deployed contract code at startup, so it only runs after
the bridge-instance fixture deploys and wires both chains. Its config and LMDB
database live under `tests/e2e/docker/runtime/instances/<id>/` (gitignored);
the active config is copied to `runtime/current.toml`, which the container
reads.

## Devnet keys

All keys in `harness/configgen.py` are throwaway devnet keys: the Nimiq faucet
is the published unit-albatross genesis account (10M NIM), EVM keys are anvil's
well-known dev accounts. Nothing here is a secret.

## Bumping the Nimiq node

`docker/nimiq-node/PIN` holds the core-rs-albatross commit (branch
`albatross-next`). Update the hash, rerun `run.py build` (a full
rebuild, 20–40 min cold), and rerun the suite. In CI, the pull request's
first run builds and publishes the image for the new PIN, so expect it
to take that much longer. Move both golden-vector generators
(`evm/vectors-gen`, `evm-relayer/vectors-gen`) to the same
commit and regenerate their vectors, as their READMEs describe: CI fails
until both locks and every vector name the PIN.

## Bugs this harness has already caught

All were invisible to the unit suites — each lives in the seam between two
components. All are fixed:

- **Empty Merkle path serialization** (`bridge_tool/bridge_tx_builder.py`). Rust's
  `MerklePath` serializes a zero-node path as `nodes_len` alone; the tool also
  emitted an empty compressed bitset and node vector. The two extra bytes shifted
  the trailing `SignatureProof`, so consensus rejected every single-burn release
  with `InvalidSerialization(DeserializeUnexpectedEnd)` — and because rejection
  happens in the mempool, the CLI just hung until timeout with nothing in the
  node logs. Regression test: `python-bridge-tool/tests/test_bridge_tx_builder.py`.
- **Unscoped burn-event query** (`evm_to_nimiq.rs`). `Contract::event` builds
  its filter from an unscoped `Filter::new()`, so the relayer matched
  `TokensBurned` from *every* contract on the chain and ingested burns belonging
  to other bridge deployments. Regression test:
  `burn_event_filter_is_scoped_to_the_bridge_address`. (The fix itself dropped
  the event topic from the rebuilt filter, so the query also returned the
  bridge's wiring events, failed to decode them, and pinned the cursor at the
  first such block — unnoticed until the relayer image was rebuilt for Y-07.
  The topic is back and the regression test now asserts it.)
- **Oracle-update crash window** (`evm_to_nimiq.rs`). The relayer recorded a
  new merkle root *before* submitting its oracle update, so a crash in between
  made the restart skip the update ("root unchanged") and strand the root until
  the next burn happened to move it. Found by Y-07's SIGKILL injection. The root
  is now recorded only after on-chain confirmation, and a post-crash re-run
  checks the oracle head (waiting out an in-flight update) before submitting, so
  the same root is never chained twice either.
- **Burn nonces blind to in-flight burns** (`bridge_tool/orchestrator.py`). The
  CLI derived a burn's nonce as the Nimiq bridge's stored nonce + 1, which only
  counts *released* burns. Two outstanding `burn --no-release` from one wallet
  thus embedded the same nonce, and once the first released, the second could
  never — burned funds permanently unreleasable. Found by Y-10's rotation burns.
  The tool now runs one transfer at a time and takes `getBridgeNonce` + 1, so
  each burn is released before the next (architecture § 6.4).
- **Ring positions used as oracle indices** (`bridge_tool/orchestrator.py`). The
  CLI derived the release's oracle index from the position of a hash in
  `getAccount`'s raw ring buffer. The bridge contract expects the *global* index;
  the two diverge as soon as the window wraps, stranding every release until the
  positions happened to realign. Found by Y-10 on a 3-entry window; the CLI now
  reconstructs the chronological window anchored on `getLatestIndex`.
