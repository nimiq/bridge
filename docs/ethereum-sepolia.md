# Running the bridge on Ethereum Sepolia

This deploys a bridge instance between the Nimiq testnet and Ethereum Sepolia (chain id 11155111)
and runs it. The contracts, the relayer and `bridge-tool` are the ones the Polygon Amoy deployment
uses; [architecture § 6.5](bridge-architecture.md#65-ethereum-sepolia) lists what differs. The
local equivalent is the e2e suite under `E2E_EVM_CHAIN=ethereum-sepolia`
([tests/e2e/README.md](../tests/e2e/README.md)), which deploys with the same command.

## What it needs

- **A Nimiq testnet node** (TestAlbatross, network id 5) reachable over RPC:
  - a history node (`sync_mode = "history"`) with the history index, which `mint` and the
    `oracle-verifier` need;
  - a `[consensus] max_epochs_stored` that covers the longest relayer outage to ride out, at 12
    hours an epoch (relayer README).
- **The operator's Nimiq key**, with a little over 10 NIM plus the oracle's deposit: the bridge
  account is created with 10 NIM, and the oracle deposits 1,000 NIM per slot, 500,000 NIM for
  the default and largest size of 500 slots (`--hash-count` sets fewer). Withdrawing the oracle
  returns the deposit, in steps of at most 50 slots, but stops the bridge for good. It creates and owns
  the Nimiq oracle, so the relayer must sign oracle updates with it. `bridge-tool` imports it into
  the node's wallet over RPC.
- **A Sepolia RPC endpoint** that serves:
  - the `finalized` block tag;
  - `eth_getLogs` over 1,000 blocks;
  - `eth_getBlockReceipts`, or `eth_getTransactionReceipt`, for a block whose logs it refuses
    (relayer README).
- **Two funded Sepolia keys:**
  - The relayer's. It deploys and owns the EvmOracle and submits its Nimiq headers. On Sepolia
    the oracle stores only the election blocks: two headers a day at 108,396 gas on average,
    about 217,000 gas a day. Keep it topped up from a faucet. A relayer that runs dry stores no
    header until it is funded again, then catches up, as long as its Nimiq node ran meanwhile: a
    node never prunes an election block, but one that state-synced since has none before it.
  - The deployer's. It deploys and owns the EvmBridge and its lock parser, and wires them.
- **A checkout** with the contracts compiled, and `bridge-tool` installed from it:

  ```bash
  (cd evm/oracle && npm install && npx hardhat compile)
  (cd evm/bridge && npm install && npx hardhat compile)
  pip install -e python-bridge-tool
  ```

## 1. Configure the tool

Start from `python-bridge-tool/config.example.toml`, with:

```toml
[network]
nimiq_rpc_url = "ws://<nimiq node>:8648/ws"
evm_rpc_url = "https://<sepolia rpc>"
bridge_monitor_url = "http://<relayer>:8080"
network_id = "testnet"
evm_chain = "ethereum-sepolia"

[keys]
nimiq_private_key = "<operator key>"
evm_private_key = "<deployer key>"
```

`evm_chain` makes locks name chain 11155111 and has `init` create the Nimiq bridge with Sepolia's
chain config. The `evm_*` settings name Sepolia's RPC, key and contracts here.

## 2. Deploy

```bash
export RELAYER_EVM_KEY=0x...
bridge-tool --config sepolia.toml deploy --repo . --oracle-owner-key-env RELAYER_EVM_KEY
```

It refuses an RPC that serves another chain than the configured one. In order, it:

1. deploys the EvmOracle, anchored on the latest Nimiq election block, from the relayer's key.
   It stores only the election blocks. `--headers macro` makes it store every macro block: one
   header a minute, some 156 million gas a day, and mints within a minute or two.
   `--headers <batches>` makes it store one macro block in that many batches, which must divide
   the epoch's 720. The choice is fixed once it is deployed;
2. deploys the EvmBridge and the lock parser for the anchor's header version, from the
   deployer's key;
3. runs `init`, which creates the Nimiq oracle and the bridge;
4. wires the EvmBridge to the Nimiq bridge and network, and reads the wiring back.

It prints the `[contracts]` section for `sepolia.toml` and the addresses the relayer needs.

## 3. Run the relayer

Start from `evm-relayer/config.example.toml` and fill in the printed addresses. For
Sepolia:

- `evm_rpc_url` is the Sepolia endpoint;
- `[evm_to_nimiq]` takes:
  - `network = "test-albatross"`;
  - `nimiq_oracle_private_key`, the operator's key;
  - `start_block`, the printed one;
- `[nimiq_to_evm]` takes `enabled = true`, which the example leaves off, and `evm_private_key`,
  the relayer's Sepolia key. Without it no header reaches the EvmOracle, and no lock mints.

```bash
cargo run --release --bin evm-relayer -- --config sepolia-relayer.toml
```

## 4. Watch it

The `oracle-verifier` reads the same file, so `[oracle_verifier]` needs only the Nimiq bridge's
address and, to keep watching, a `watch_interval`:

```bash
cargo run --release --bin oracle-verifier -- --config sepolia-relayer.toml
```

It must run against the history node. Anything an oracle attests that does not match the chains
is an `ALARM` in its log, and a single run then exits 1.

## 5. Move NIM

```bash
bridge-tool --config sepolia.toml lock 0x<destination> 1
bridge-tool --config sepolia.toml mint <nimiq tx hash>
bridge-tool --config sepolia.toml burn 'NQ…' 1
```

- **A mint** waits for the election block that closes the lock's Nimiq epoch and for the relayer
  to submit its header: up to 12 hours on testnet, as on mainnet. `lock` says which block that
  is. `mint` first checks the lock's bridge, destination and nonce, then waits for that block if
  it is at most about ten minutes away. Otherwise it exits with status 75 and says how long to
  wait before running it again, and until when a full node still serves the proof: 12 hours
  after that block with the default `max_epochs_stored`. With `--headers macro`, a mint waits
  only for the macro block that finalizes the lock: a minute or two.
- **A release** waits for Sepolia to finalize the burn's block, 13 to 19 minutes, then for the
  relayer's oracle update to be finalized on Nimiq.

## Not covered

- **Ethereum mainnet** has its chain config in `bridge-tool` (`evm_chain = "ethereum"`, with
  `network_id = "mainnet"`), and `deploy` makes its EvmOracle store only the election blocks, but
  it has not been deployed.
- **CI** runs neither this deployment nor the e2e suite under `E2E_EVM_CHAIN=ethereum-sepolia`.
