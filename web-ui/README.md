# Bridge Web UI

An internal web UI for the bridge between Nimiq and an EVM chain: Polygon or Ethereum, or
their testnets. It runs the `lock`, `mint`, `burn` and `release` flows of
[`python-bridge-tool`](../python-bridge-tool) and streams their steps live, so a transfer
that takes half an hour shows what it is waiting on.

Transaction building, signing and serialization all stay in `bridge_tool` — this package
is a thin `aiohttp` server over `BridgeOrchestrator`. Nothing is re-implemented in
JavaScript, and the browser never handles a private key.

## Install

```bash
./install.sh
```

Installs the sibling `python-bridge-tool` and this package, both editable. Python 3.10+.

`aiohttp` is already a dependency of the bridge tool, so the server adds no new
third-party packages.

## Run

```bash
bridge-web --config ../python-bridge-tool/config.toml
```

Then open <http://127.0.0.1:8080>.

`--config` is optional — without it the server still starts, and the endpoints and keys
can be supplied from the UI's settings panel. Minting needs `evm_oracle_start_block`.

| Flag | Default | Notes |
|---|---|---|
| `--config PATH` | *(none)* | A bridge-tool `config.toml` |
| `--host HOST` | `127.0.0.1` | Only widen on a trusted network — see below |
| `--port PORT` | `8080` | |
| `--history PATH` | `data/history.jsonl` | The record of what was sent — see below |
| `--log-level LEVEL` | `INFO` | `DEBUG`, `INFO`, `WARNING`, `ERROR` |

## How a transfer runs

A transfer has two halves, each a transaction on its own chain:

| Direction | Sends | Redeems |
|---|---|---|
| Nimiq → EVM | `lock` | `mint` |
| EVM → Nimiq | `burn` | `release` |

**Only the destination's own key can redeem.** To this server's own address, the second half
follows the first by itself. To any other address the server sends the first half and stops,
after asking; the owner of that address redeems it with their own key and the hash.

**Redeeming can be a long wait.** A release waits for the EVM chain's finality, minutes on
Ethereum. On Ethereum the oracle stores only Nimiq's election blocks, so a mint can be up to
12 hours away. The transfer then ends as *waiting*: come back and press *Mint now*. It does
not retry by itself. A full Nimiq node prunes the proof after about a day, so do not leave it
much longer.

**One unredeemed transfer per destination.** The bridge numbers transfers by destination, and
a new one takes the number after the last *redeemed* one. Two unredeemed transfers to one
address share a number, and only one of them can ever be redeemed. So the server refuses a
second one until the first is finished. It knows only the transfers it sent itself: do not
send to the same address with `bridge-tool` in between.

The server writes each hash to the history file the moment the transaction is sent, so an
unfinished transfer is still listed after a crash. Keep that file. Without it, a transfer can
still be finished by its hash, under *Finish a transfer by its hash*.

Not offered here: sponsored mints and fees. Use `bridge-tool` for those.

## Security

The server signs with the private keys from `config.toml`, so **anything that can reach
it can move funds**. It binds `127.0.0.1` by default; keep it there unless you have a
specific reason not to. Private keys are never sent to the browser — the settings view
shows them redacted, and overrides are held in server memory only, never written back to
`config.toml`. The history file holds addresses, amounts and hashes, but no keys.

## Test

```bash
pip install -e '.[dev]'
pytest
```

Lint and format, matching the sibling package and CI:

```bash
ruff check .
black --check .
```
