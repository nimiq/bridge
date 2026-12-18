# EVM Relayer

A bidirectional relayer for EVM/Nimiq interoperability:

- EVM -> Nimiq: tracks records forwarded through the EVM oracle, builds Merkle root, updates Nimiq Oracle
- Nimiq -> EVM: submits Nimiq macro headers to the EVM Oracle, in order: every one, only the election blocks, or one every few batches, as the oracle was deployed

## Overview

The monitor can run one or both relay directions in the same process, controlled via config toggles.

For EVM -> Nimiq, every `DataForwarded` log of the EVM oracle, from any source, is:

1. Stored undecoded as `source ++ data`, deduplicated by (tx hash, log index)
2. Added to a Blake2b Merkle tree with `blake2b(blake2b(record))` leaves, in block-then-log order
3. Written to the Nimiq oracle's ring buffer whenever the root changes, and recorded with its
   oracle index once a macro block finalizes the update

For Nimiq -> EVM, the EVM Oracle accepts only the macro block after the last one it holds. Each round, the monitor:

1. Reads the height the EVM Oracle holds and the Nimiq head
2. Fetches every newer macro header with `getRawMacroHeader`
3. Submits them: a single one with `submit`, a backlog after an outage in batches of up to `max_headers_per_submit` with `submitMany`

A rejected submission stores nothing, so the next round retries from the same height, unless the oracle refuses it for its parent election hash in a way no retry changes (see below); when the oracle rejects a header in a batch, the headers before it still go in. A submission not mined within two minutes is outbid at its nonce, by at least a fifth, when the market has moved past its bid or the higher bid stays within a fifth of the market; otherwise it is sent again at the same bid. The monitor records its pending submissions in the database, so a restarted monitor still replaces its own; behind any other pending transaction of the oracle owner it queues, and when that one vanishes it takes the nonce left free. The monitor never mints: users mint against a stored header themselves, with the bridge tool's `mint`.

Before it submits anything, the worker checks that the EVM Oracle stores headers of the Nimiq node's network, with the node's epoch length and a header interval that is a whole number of the node's batches dividing the epoch (one batch stores every macro block, one epoch only the election blocks), from one of the node's election blocks, and that the database was written for that chain. On a mismatch the monitor exits. A database that records another oracle on the same chain is taken over, with a warning.

**The Nimiq node must keep every epoch a backlog spans.** Every core-rs node, history nodes included, keeps only the election blocks of epochs older than its `[consensus] max_epochs_stored`, whatever core-rs's example configuration says about full nodes only (default 1: a macro block is pruned 12 to 24 hours after it is produced on mainnet). If an outage outlasts that, the next header is gone and the EVM Oracle cannot advance past it; the monitor exits with an error naming the block. Give the relayer's node a `max_epochs_stored` that covers the longest outage to ride out, at 12 hours per epoch. An EVM Oracle of election blocks needs none of this, as long as the node ran through the outage: a node never prunes an election block, but one that state-synced after an election never had the ones before it.

The tool also provides an HTTP API for EVM->Nimiq Merkle proofs, relay status and the bridge's contracts.

## Features

- **Continuous Monitoring**: Polls the EVM chain for forwarded records at configurable intervals
- **Nimiq->EVM Header Relay**: Submits the Nimiq macro headers the EVM Oracle stores, every one, only the election blocks or one every few batches, and catches up on the backlog after an outage
- **Merkle Tree Management**: Automatically builds and maintains a Merkle tree of all forwarded records
- **Oracle Updates**: Submits signed transactions to update the Nimiq Oracle contract with new Merkle roots
- **REST API**: Provides endpoints to query Merkle proofs, current Merkle root, relay status, and the bridge's contracts
- **Persistent Storage**: Uses LMDB database to store forwarded records and Merkle roots

## Usage

### Building

Build the tool with:

```bash
cargo build --release --bin evm-relayer
```

### Configuration

Create a configuration file (see `config.example.toml` for full bidirectional example):

Use shared top-level keys for chain endpoints and contract addresses:

- `evm_rpc_url`
- `nimiq_rpc_url`
- `evm_bridge_address`
- `nimiq_oracle_address`

Neither worker reads the bridges: `GET /info` serves them and the verifier checks them. The configured Nimiq bridge is `oracle_verifier.nimiq_bridge_address` or else `nimiq_to_evm.nimiq_bridge_address`; setting both to different addresses is refused. With `evm_bridge_address` set, `/info` serves the Nimiq bridge the EVM bridge names, and a configured one must be that one. The relayer starts without them and `/info` serves an unset one as `null`; the verifier requires both.

Then use `[evm_to_nimiq]` and `[nimiq_to_evm]` for direction-specific toggles, private keys, polling/retry options and addresses. The EVM -> Nimiq worker's only EVM address is `evm_to_nimiq.evm_oracle_address`, which falls back to `nimiq_to_evm.evm_oracle_address`, the oracle the Nimiq -> EVM worker submits headers to.

A record is final, and committed to the Nimiq oracle, once the EVM node tags its block, or a later one, `finalized`: only a failure of the chain's finality reorgs such a block. Nothing configures this. The relayer knows the chains the bridge runs on by chain ID, Ethereum (1), Ethereum Sepolia (11155111), Polygon (137) and Polygon Amoy (80002), and the EVM->Nimiq worker refuses to start on any other. It also waits to start until the node tags a block finalized, so the node must serve the tag. A configuration that still sets `evm_to_nimiq.confirmation_blocks` or `evm_to_nimiq.finality` is refused.

The worker reads the tip, the finalized block and the logs in separate calls, and a final block sits only a few blocks below the tip on Polygon. Behind a load-balanced endpoint each call may reach another backend, and one that has not imported a block yet may answer a range query for it with no logs instead of an error. So the worker reads each of the newest 128 blocks with its header. If the header's bloom filter allows the oracle's logs, it asks for them by the block's hash, which geth and bor refuse for a block they do not have, and reads a refused block from its receipts. The cursor then waits for a backend that has the block. Older blocks are read in ranges. A backend more than 128 blocks behind the others is not caught, nor one that answers a query by an unknown block hash with no logs, as anvil does. So point `evm_rpc_url` at one node, or at a pool that drops backends that fall behind.

While a chain's finality stalls, its finalized block stops advancing and no burn after it is relayed. The worker warns each cycle once the finalized block trails the tip by more than the chain's finality does when it works: 128 blocks (four epochs) on Ethereum, 150 blocks (about five minutes) on Polygon. `/relay-status` shows the lag.

`nimiq_to_evm.start_block`, `oracle_retry_count` and `oracle_retry_delay_secs` are no longer read. A configuration that still sets them loads, with a warning.

### Running

```bash
./target/release/evm-relayer --config /path/to/config.toml
```

Or using `cargo run`:

```bash
cargo run --release --bin evm-relayer -- --config /path/to/config.toml
```

The workers retry whatever retrying can fix. When one stops anyway, the monitor exits non-zero and the other worker stops with it, so a halted header relay takes the burn relay down too; run the monitor under a supervisor that reports it. The Nimiq -> EVM worker stops on a mismatch between the chains, an oracle that holds another election block than the node's, a database written for another chain, an address that holds no EVM Oracle, a key that does not own it, a pruned header, or a header the oracle refuses because the format of its latest version, which the owner can no longer correct, reads the parent election hash at the wrong offset. The first header of a new version refused that way is retried instead, since the owner can still correct that version's header format. These halts need a human: a node and an oracle on different chains, a compromised owner, or a wrong header format. The EVM -> Nimiq worker stops on an address that holds no Nimiq oracle, a key that does not own it, or a database written for another EVM chain or oracle, or another Nimiq network or oracle; a new database records the ones it is for. One written before databases recorded them is taken over if its newest burn record is a `DataForwarded` log of the configured EVM Oracle on the configured chain, and with only a warning if it holds no burn records. Each worker also stops when a write fails after its oracle has changed hands.

Before either worker starts, the relayer checks that each configured EVM address holds a contract, and reads the EVM Oracle's network and header interval for `GET /info`, from the oracle the Nimiq -> EVM worker submits to or, without that worker, the one the EVM -> Nimiq worker reads. It retries what retrying can fix, as the workers do, and stops on the rest. It stops, as the Nimiq -> EVM worker would, on an address that holds no EVM Oracle, even when only the EVM -> Nimiq worker runs; an older oracle without `headerInterval()` is served with a `null` header interval. With the EVM -> Nimiq worker running, it stops when `network` is not the network the EVM Oracle stores headers of. With `evm_bridge_address` set, it stops on an address that holds no EVM Bridge; on a bridge that names no Nimiq bridge, which mints and burns nothing; on one whose oracle is not the one each running worker uses, since the bridge mints against its own oracle only and forwards burns to it only; on one that bridges to another Nimiq network than the EVM Oracle's; and on one that bridges to another Nimiq bridge than a configured one. `/info` would send users to contracts that do not belong together.

These checks cover the EVM side only. Nothing checks that the Nimiq bridge exists, or that it is wired to `nimiq_oracle_address` and to this EVM chain and bridge. A mismatch there stalls funds rather than sending them elsewhere.

The bridge's owner can rewire its oracle, Nimiq bridge and Nimiq network while the relayer runs. So the relayer reads them again every polling interval of the worker whose oracle `/info` serves. While the bridge is wired in a way the start would refuse, `/info` answers 503 with the reason, and the relayer logs the error; it serves the bridge again once it is wired back. A Nimiq bridge rewired while none is configured is served as the bridge names it. The workers keep running, since burns made through the old wiring still need releasing. After a rewire, configure the relayer for the new wiring and restart it. A relayer restarted before then refuses to start. To keep one releasing the burns made through an oracle the bridge no longer uses, run it without `evm_bridge_address`, and send no users to its `/info`, which still names the old contracts.

### Docker

The `Dockerfile` builds an image holding `evm-relayer` and `oracle-verifier`, run as uid 1001. It reads its configuration from `/etc/relayer/config.toml` and keeps its database in `/data`, where the default `database_path` puts it. A `database_path` set elsewhere must be on a volume too.

```bash
docker build -t evm-relayer .
```

`compose.yaml` runs it with this directory's `config.toml` mounted read-only, the database on a named volume and the API on port 8080:

```bash
cp config.example.toml config.toml   # fill in endpoints, addresses and keys
chmod 400 config.toml
sudo chown 1001 config.toml          # on Linux, so the container's user can read it
docker compose up -d --build
docker compose logs -f relayer
```

In the container:

- `localhost` is the container itself. Reach a node on the host as `host.docker.internal` (on Linux, add `extra_hosts: ["host.docker.internal:host-gateway"]` to the service), and one in the same compose project by its service name.
- Keep `api_bind_address` at its default, `0.0.0.0`: bound to `127.0.0.1`, the API is unreachable from outside the container.
- A halt exits non-zero, compose restarts the relayer, and it halts again. Alert on restarts (`docker inspect -f '{{.RestartCount}}' <container>`), not only on a stopped container.
- `docker compose up -d --build` upgrades in place and keeps the database volume.
- `RUST_LOG`, set in the service's `environment`, overrides `log_level`.

To run the verifier once from the same image and configuration:

```bash
docker compose run --rm --entrypoint oracle-verifier relayer --config /etc/relayer/config.toml
```

The e2e harness builds the image's `e2e` target, which adds the `oracle-attest` fixture, so the tests run the binaries this image ships.

## API Endpoints

The tool exposes a REST API, whichever workers are enabled, on port 8080 (configurable via `api_port`) and bind address `0.0.0.0` (configurable via `api_bind_address`) with the following endpoints:

**Authentication**: If `api_username` and `api_password` are configured in the config file, the API requires Basic Authentication. Set both or neither: the relayer refuses to start with one alone. Include the credentials in your requests:

```bash
curl -u username:password http://localhost:8080/root
```

**CORS**: CORS is enabled by default. Configure `api_cors_origins` in the config file to restrict allowed origins (use `*` for all origins, or provide a comma-separated list).

### Get Merkle Proof

Retrieve proofs for the records a transaction forwarded, one per log index, against the newest
published root.

**Endpoint**: `GET /proof/:tx_hash`

**Parameters**:
- `tx_hash`: The EVM transaction hash (hex encoded, with or without `0x` prefix)
- `from_log_index` (query, optional, default 0): the first log index the answer may hold

**Response**: `record` is `source ++ data` and `leaf` is `blake2b(blake2b(record))`. `merkle_path`
goes from the leaf to the current value of the oracle slot of `oracle_index`: the tree levels,
leaf level first, then the buffer level, the slot's value before the root was written (left).
Returns 404 until a published root covers the record. An answer holds at most 64 entries, in log
order; a full one may be followed by more, asked for with `from_log_index` set to the log index
after its last. An answer past the transaction's last record is empty.
```json
[
  {
    "record": {
      "tx_hash": "...",
      "block_number": 12345,
      "log_index": 0,
      "record": "...",
      "leaf": "..."
    },
    "merkle_path": [
      {
        "hash": "...",
        "left": false
      }
    ],
    "merkle_root": "...",
    "oracle_index": 8
  }
]
```

**Example**:
```bash
curl http://localhost:8080/proof/0x1234...
curl 'http://localhost:8080/proof/0x1234...?from_log_index=130'
```

### Get Merkle Root

Get the newest published root, the number of records it commits to and its oracle index (`null`
root and index before the first publish).

**Endpoint**: `GET /root`

**Response**:
```json
{
  "merkle_root": "...",
  "record_count": 42,
  "oracle_index": 8
}
```

**Example**:
```bash
curl http://localhost:8080/root
```

### Get Bridge Info

The bridge the relayer serves, so that users and apps can find its contracts: on the EVM chain, its ID, the bridge, which is the wNIM token users mint and burn, and the oracle; on Nimiq, the network, the bridge users lock NIM in, and the oracle. `header_interval` is the Nimiq blocks from one header the EVM Oracle stores to the next, a whole number of batches that divides the epoch: a batch if it stores every macro block, an epoch (12 hours on mainnet) if only the election blocks. A lock mints once the oracle stores the first header at or after it. It is `null` for an older oracle, which does not report it. EVM addresses are checksummed and Nimiq ones user-friendly. A bridge or Nimiq oracle that is not configured is `null`; with an EVM bridge configured, the Nimiq bridge is the one it names. The chain ID and the oracle's network and header interval are read at startup. The EVM bridge's wiring is read again every polling interval, and while it is wired in a way the relayer refuses, `/info` answers `503 Service Unavailable` with the reason.

**Endpoint**: `GET /info`

**Response**:
```json
{
  "evm": {
    "chain_id": 11155111,
    "bridge": "0x5FbDB2315678afecb367f032d93F642f64180aa3",
    "oracle": "0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512",
    "header_interval": 43200
  },
  "nimiq": {
    "network": "TestAlbatross",
    "bridge": "NQ52 ...",
    "oracle": "NQ19 ..."
  }
}
```

**Example**:
```bash
curl http://localhost:8080/info
```

### Get Relay Status

Get the status of both directions: the Nimiq->EVM relay's progress, the EVM->Nimiq worker's progress, and the deep-reorg alarms that worker raised that are not yet reconciled.

The progress is as of the Nimiq->EVM worker's last check: the height of the last macro header the EVM Oracle holds, the newest Nimiq macro height of those it stores, how many headers between them are still to submit, and `header_interval`, the blocks from one header the EVM Oracle stores to the next. `nimiq_macro_height` trails the Nimiq head by up to one header interval: for an EVM Oracle of election blocks, 43,200 blocks, 12 hours on mainnet. An alert on that gap should allow for it. All four are `null` before the first check, and on a relayer that runs only the EVM->Nimiq worker.

The EVM->Nimiq worker's progress: `evm_scanned_block` is the last EVM block it has fully scanned. As of the last cycle that could read them, at `evm_finality_read_at` (seconds since the Unix epoch), `evm_latest_block` is the EVM tip, `evm_final_block` the block the node tagged finalized, `evm_finality_lag` the blocks between them, and `evm_finality_stalled` whether that lag means the chain's finality has stalled. A worker whose `evm_scanned_block` stays put while `evm_finality_stalled` is `true` waits for finality, and is not idle; one whose `evm_finality_read_at` falls behind cannot read the EVM node. Each is `null` until an EVM->Nimiq worker first sets it in this database.

`deep_reorg_alarms` lists every reorg of a finalized block that the EVM->Nimiq worker found at a block it had already processed, oldest block first, with the hash the block had then and the one it has now. Burns relayed from that block, or from any block back to the reorg's fork point, may no longer exist, and NIM may already have been released against them. An alarm stays listed, across restarts, until an operator has reconciled the released NIM against the current chain, checking each stored record's `tx_hash` there, and listed the alarm's `current_hash` in `evm_to_nimiq.reconciled_deep_reorgs`. Another rewrite of the same block raises it again.

**Endpoint**: `GET /relay-status`

**Response**:
```json
{
  "submitted_height": 3456210,
  "nimiq_macro_height": 3456390,
  "backlog": 3,
  "header_interval": 60,
  "evm_scanned_block": 50001072,
  "evm_finality_read_at": 1764892800,
  "evm_latest_block": 50001080,
  "evm_final_block": 50001076,
  "evm_finality_lag": 4,
  "evm_finality_stalled": false,
  "deep_reorg_alarms": [
    {
      "block": 50001072,
      "processed_hash": "0x5c1e...",
      "current_hash": "0x9a3f..."
    }
  ]
}
```

## Verifier Metrics

The `oracle-verifier` serves what it found as Prometheus metrics, at `GET /metrics`, with both of these set in `[oracle_verifier]`:

```toml
watch_interval = 300
metrics_port = 9464
```

It has no authentication, and listens on `127.0.0.1` unless `metrics_bind_address` names another IP address. Nothing is reported until the first round finishes, which reads every log since `burns_from_block`.

| Metric | Value |
|---|---|
| `oracle_verifier_alarm` | 1 while any check alarms |
| `oracle_verifier_check_alarm{check="..."}` | 1 if the check alarmed when it last came to a conclusion; absent until it has come to one |
| `oracle_verifier_check_findings{check="..."}` | How many things it alarmed on then; absent until it has come to a conclusion |
| `oracle_verifier_round_complete` | 1 if the last round could complete every check |
| `oracle_verifier_check_complete{check="..."}` | 1 if the last round could complete the check |
| `oracle_verifier_check_unverified{check="..."}` | How many things the check could not judge in the last round, which does not make it incomplete; absent if the last round did not run it |
| `oracle_verifier_warnings{kind="..."}` | How many things the last round reported without alarming; absent if it could not look for them |
| `oracle_verifier_last_round_timestamp_seconds` | When the last round finished |
| `oracle_verifier_wrapped_supply_luna` | The wNIM in circulation; absent if the last round could not read it |
| `oracle_verifier_bridge_balance_luna` | The NIM the Nimiq bridge holds, read with it |

An alarm stays up until its check completes without finding anything, so a node that goes away does not clear it, nor lower the number of findings. The log says what a check found, in its `ALARM` lines, and what it could not judge or only warns about.

These are not judged, and count in `oracle_verifier_check_unverified`:

| `check` | What it could not judge |
|---|---|
| `EVM oracle headers` | A stored header whose block the Nimiq node has pruned, or does not have yet; every header, if the oracle stores another chain's |
| `header formats` | The header format of a protocol version this verifier does not know: a newer one needs a newer verifier |
| `lock liveness` | A lock the Nimiq node cannot prove, whose nonce has minted |
| `mint backing` | A mint that may pay a lock the Nimiq node cannot prove or did not show |

**A restart forgets every alarm**, and the first round after it raises again only what can still be judged. A fabricated header whose block the node has pruned since cannot: it leaves `oracle_verifier_alarm` at 0 and `oracle_verifier_round_complete` at 1, and only counts as unverified. So after a restart, take a 0 as clean only if the round is complete, nothing is unverified that you cannot explain, and no alarm was up before. Prometheus still has that: `max_over_time(oracle_verifier_alarm[7d])`. A node with a larger `max_epochs_stored` leaves fewer headers unverified.

The kinds of warning:

| `kind` | What it counts |
|---|---|
| `missing upcoming lock parser` | Protocol versions about to activate that the bridge has no lock parser for: set one before they do |
| `nominated owner` | Contracts with an account nominated to take them over, reviewed or not |
| `shrunk Nimiq oracle root` | Nimiq oracle roots over fewer records than an earlier one, as a second relayer writes |
| `reviewed Nimiq oracle finding` | Findings silenced by `reviewed_nimiq_oracle_indices` |
| `used lock nonce` | Locks that can never mint, as another mint took their nonce |

The last three count what is written for good, so they stay up once they are: alert on their growth, if at all.

Alert on an alarm, on a new finding behind an old one, on what needs someone before it becomes an alarm, on rounds that cannot complete or judge everything, and on a verifier that is stuck or gone. A pruning node always leaves old headers unverified, so those are left out here:

```yaml
groups:
  - name: oracle-verifier
    rules:
      - alert: OracleVerifierAlarm
        expr: oracle_verifier_alarm == 1
        labels: { severity: critical }
      - alert: OracleVerifierNewFinding
        expr: delta(oracle_verifier_check_findings[30m]) > 0
        labels: { severity: critical }
      - alert: OracleVerifierActionNeeded
        expr: oracle_verifier_warnings{kind=~"missing upcoming lock parser|nominated owner"} > 0
        labels: { severity: warning }
      - alert: OracleVerifierIncomplete
        expr: oracle_verifier_round_complete == 0
        for: 30m
        labels: { severity: warning }
      - alert: OracleVerifierUnverified
        expr: oracle_verifier_check_unverified{check!="EVM oracle headers"} > 0
        for: 1h
        labels: { severity: warning }
      - alert: OracleVerifierStale
        expr: time() - oracle_verifier_last_round_timestamp_seconds > 1800
        labels: { severity: warning }
      - alert: OracleVerifierMissing
        expr: absent(oracle_verifier_last_round_timestamp_seconds)
        for: 30m
        labels: { severity: warning }
```

## How It Works

1. **Event Monitoring**: The tool polls the EVM RPC endpoint for new blocks and filters logs for `Burn` events from the specified bridge contract.

2. **Event Storage**: Each burn event is stored in the database with:
   - Account address
   - Burn amount
   - Transaction hash
   - Block number
   - Log index
   - Event hash is computed on-demand using `SerializeContent` (used as Merkle tree leaf)

3. **Merkle Tree**: When new events are detected, a Merkle tree is built from all stored events. The Merkle root is computed using Keccak256 hashing.

4. **Oracle Updates**: When the Merkle root changes, the tool signs an oracle update writing it at the next index `i`, which turns slot `i mod n` into `H(slot ++ root)`, and submits it via the configured `nimiq_rpc_url`. It waits until a macro block has finalized the block containing the update; inclusion in a micro block alone can still be reverted. While the update is not included it is resubmitted (the same bytes, so the node de-duplicates) every 30 seconds, up to `oracle_transaction_retry_count` times, and a lost RPC connection is reconnected. After `oracle_transaction_wait_secs` per allowed attempt (10 minutes by default, and at least a minute, so that every resubmission goes out) the cycle fails and the block range is retried, first checking whether the root landed anyway and recording it only once a macro block has finalized it. The `MerkleRoot` table then records the root with its index, record count and the slot value it overwrote.

5. **Proof Generation**: `GET /proof` serves, for every published record, a path through the tree and the ring buffer to the slot's current value.

## Dependencies

This tool depends on Nimiq crates from the `core-rs-albatross` repository. The `Cargo.toml` uses Git dependencies that fetch the required crates directly from the GitHub repository:

- All `nimiq-*` dependencies are fetched from `https://github.com/nimiq/core-rs-albatross.git`
- The `albatross-next` branch is used for all Nimiq dependencies, pinned
  to an exact commit by `Cargo.lock` (build with `--locked` to honour it)
- No local workspace setup is required - Cargo will automatically fetch and build the dependencies

The tool also uses:
- **ethers** (v2.0) for EVM blockchain interactions
- **nimiq-rpc-client** for Nimiq blockchain interactions
- **actix-web** for the HTTP API server
- **actix-cors** for CORS support

## Security Considerations

- **Private Key**: The `evm_to_nimiq.nimiq_oracle_private_key` must be kept secure. This key must be the owner of the Oracle contract on Nimiq. The key is wrapped in `Sensitive` to prevent accidental logging.
- **API Authentication**: If exposing the API publicly, configure both `api_username` and `api_password` to protect the endpoints.
- **CORS**: Configure `api_cors_origins` appropriately to restrict which origins can access the API.
- **Bridge info**: `GET /info` names the addresses users send funds to, so whoever controls the relayer's API, or the connection to it, controls what it names; nothing else the relayer serves can misdirect funds. Serve it behind HTTPS. An app that moves funds should pin the bridge's addresses from a source it trusts, and use `/info` to find or cross-check them, not trust it alone.
- **Database**: The database stores all burn events. Ensure the database path is secure and backed up regularly.
- **RPC Endpoints**: Use secure RPC endpoints (HTTPS) and consider rate limiting for production use.

## Testing

The project includes comprehensive integration tests. Run all tests with:

```bash
cargo test
```

To run tests with output:

```bash
cargo test -- --nocapture
```

The tests are located in the `tests/` directory and cover:
- Burn event data creation and validation
- Merkle tree generation and consistency
- API endpoints (Merkle proof and root retrieval)
- Configuration validation
- Transaction retry logic

## Troubleshooting

- **No events detected**: Verify the bridge contract address is correct and that burn events are being emitted.
- **Oracle updates failing**: Check that the private key matches the Oracle contract owner and that the Nimiq RPC endpoint is accessible.
- **API not responding**: Ensure the API port is not already in use and check firewall settings.

## License

This tool is part of the Nimiq project and follows the same license as the main repository.
