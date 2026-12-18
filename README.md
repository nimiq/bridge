# bridge

Nimiq interoperability primitives and their first integration: a lock-and-mint,
burn-and-release bridge between Nimiq and an EVM chain, verified on chain on both
sides. [docs/bridge-architecture.md](docs/bridge-architecture.md) describes the
design, and [docs/bridge-test-plan.md](docs/bridge-test-plan.md) what is tested
and what is not. The bridge was built on Polygon Amoy; the same contracts,
relayer and tool also run on Ethereum Sepolia ([docs/ethereum-sepolia.md](docs/ethereum-sepolia.md)).

The Nimiq side, the bridge and oracle account types, lives in
[core-rs-albatross](https://github.com/nimiq/core-rs-albatross) on
`albatross-next`. This repository holds the rest:

| Path | Contents |
|---|---|
| [`evm/bridge/`](evm/bridge/) | `EvmBridge`, the wNIM token that mints locks and forwards burns, and its lock parser and MMR verifier |
| [`evm/oracle/`](evm/oracle/) | `EvmOracle`: the store of Nimiq macro headers, and the forwarder burns go through |
| [`evm/blake2b/`](evm/blake2b/) | The Blake2b library both contract projects import |
| [`evm/vectors-gen/`](evm/vectors-gen/) | The generator of the contracts' golden vectors, built on core-rs ([evm/README.md](evm/README.md)) |
| [`evm-relayer/`](evm-relayer/) | The relayer, which carries headers to the EVM oracle and record-tree roots to the Nimiq oracle, and `oracle-verifier`, which checks both oracles and the wrapped supply |
| [`python-bridge-tool/`](python-bridge-tool/) | `bridge-tool`, the CLI that deploys the Nimiq accounts and runs `lock`, `mint`, `burn` and `release` |
| [`web-app/`](web-app/) | `bridge-web-app`, a web app for the bridge: users connect the Nimiq Hub and an EVM wallet and sign with their own accounts, and its server holds no keys |
| [`tests/e2e/`](tests/e2e/) | The end-to-end suite: a Nimiq devnet, anvil, the relayer and the CLI, driven from pytest |

## Tests

| Suite | Run | In CI |
|---|---|---|
| Contracts | `npm install && npm test` in `evm/blake2b`, `evm/bridge` and `evm/oracle`, on Node 22 or later; the bridge's fuzz and invariant tests with `forge test` in `evm/bridge` ([Foundry](https://getfoundry.sh)) | yes |
| Relayer and verifier | `cargo test --manifest-path evm-relayer/Cargo.toml` | yes, with clippy and `cargo +nightly fmt --check` |
| Bridge tool | `pip install -e '.[dev]' && pytest` in `python-bridge-tool`, after compiling the contracts | yes, with ruff and black |
| Web app | `pip install -e ../python-bridge-tool -e '.[dev]' && pytest` in `web-app`, and its page with `pnpm install && pnpm check && pnpm test` ([README](web-app/README.md)) | yes, with ruff and black, and the built page in Chrome |
| End to end | `python tests/e2e/run.py build`, then `python tests/e2e/run.py test` | no |

The end-to-end suite needs Docker and a virtualenv at `./venv`; its
[README](tests/e2e/README.md) covers the stack, the scenarios and the invariant
sweep that runs after each of them. `run.py test` runs the happy path, and
`pytest tests/e2e` every scenario.

## Security

Please report vulnerabilities privately, as [SECURITY.md](SECURITY.md) describes, never in a
public issue.

## License

Apache-2.0, see [LICENSE.md](LICENSE.md).
