# EVM ↔ Nimiq Bridge Tool

A Python CLI for operating the bridge between an EVM chain and Nimiq Albatross.
It coordinates the three sides of the system — the `EvmBridge` contract on the
EVM chain, the Nimiq `BridgeContract` account, and the `evm-relayer`
relayer — through a single `bridge-tool` command.

## Install

```bash
./install.sh
```

This pip-installs the runtime dependencies from `requirements.txt` and the
package in editable mode (`pip install -e .`). Python 3.10+.

The package used to be `polygon-nimiq-bridge-tool`. `install.sh` uninstalls it
first; if you install by hand into an environment that has it, run
`pip uninstall polygon-nimiq-bridge-tool` before `pip install -e .`, never
after: both claim the same files, `bridge-tool` included, so uninstalling the
old one afterwards removes the new one's too.

## Configure

Copy `config.example.toml` to `config.toml` and fill in the RPC endpoints,
private keys, and contract addresses. **Never commit `config.toml` — it
contains private keys.**

`network.network_id` picks the Nimiq network: `mainnet`, `testnet`,
`bridge-devnet` (the bridge's public devnet, network id 6) or `devnet` (the
local one of [`tests/e2e`](../tests/e2e), network id 7).

`network.evm_chain` picks the EVM chain: `polygon-amoy` (the default on the
devnets and testnet) or `ethereum-sepolia` with those, `polygon` (the
default on mainnet) or `ethereum` with mainnet. The `evm_*` settings name
that chain's RPC, key and contracts, whichever it is.

## Use

```bash
# One-time bootstrap: deploy Oracle + Bridge accounts on Nimiq.
bridge-tool --config config.toml init

# Or deploy a whole instance, on the EVM chain and on Nimiq: the EVM oracle, the
# EvmBridge and its lock parser from a checkout's compiled contracts, then init,
# then the wiring (docs/ethereum-sepolia.md). --repo is the checkout's root.
# --headers macro|election|BATCHES picks what the EVM oracle stores: by default
# only the election blocks on Ethereum and Sepolia, every macro block elsewhere,
# or one macro block in a number of batches that divides the epoch.
bridge-tool --config config.toml deploy --repo .. --oracle-owner-key-env RELAYER_EVM_KEY

# Show status of configured contracts.
bridge-tool --config config.toml status

# Burn wrapped NIM on the EVM chain and release native NIM on Nimiq.
bridge-tool --config config.toml burn 'NQ71 …' 0.01

# Lock NIM on Nimiq for an EVM address, then mint its wNIM on the EVM chain from
# that address (the configured EVM key).
bridge-tool --config config.toml lock 0x742d…bEb0 0.01
bridge-tool --config config.toml mint <nimiq tx hash>

# Or let a sponsor pay the gas: the destination signs an authorization,
# and the sponsor submits it.
bridge-tool --config config.toml mint <nimiq tx hash> --authorize
bridge-tool --config sponsor.toml mint <nimiq tx hash> --signature 0x…
```

The tool runs one transfer at a time and keeps no record of it. A lock takes
its destination's next mint nonce, so mint each lock before locking to the
same address again: a second lock would take the same nonce, and only one of
the two can mint. `lock` prints the lock's hash once it is sent; if the lock
is not final, finish it with `mint` instead of locking again.

`mint` fetches the lock's proof from the Nimiq node, and both commands need a
node with the history index. A full node prunes a lock's epoch after about a
day, so a later mint needs a history node.

`lock` and `release` send with the node's `pushTransaction`, which puts the
transaction into the node's own mempool first: one that cannot succeed, such as
a lock larger than the balance, is refused with the reason and never sent. Only
full and history nodes have a mempool. If yours limits its `allowed_methods`,
add `pushTransaction`.

Where the EVM oracle stores only some macro blocks, `mint` proves a lock against
the next one it stores. Where it stores only the election blocks, as `deploy`
makes it on Ethereum and Sepolia, that is the election block that closes the
lock's epoch, up to 12 hours after the lock; `lock` says which block it is.
`mint` first checks the lock's bridge, destination and nonce. It then waits for
that block if it is at most about ten minutes away. Otherwise it exits with
status 75 and says how long to wait before running it again, and until when a
full node still serves the proof.

See [docs/ORCHESTRATOR.md](docs/ORCHESTRATOR.md) for the bridge orchestrator
internals.

## Test

```bash
pip install -e '.[dev]'
pytest
```

The ABI test compares `abis/` with the compiled contracts, and skips unless
`npm run compile` has run in `../evm/bridge` and `../evm/oracle`.
