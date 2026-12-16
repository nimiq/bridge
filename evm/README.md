# EVM contracts

The bridge's EVM side: three Hardhat projects, and the generator of the golden vectors they are
tested against. [Architecture § 6](../docs/bridge-architecture.md#6-evm-implementation) describes
the contracts.

| Path | Contents |
|---|---|
| [`blake2b/`](blake2b/) | `@nimiq/blake2b`: Blake2b-256 on the EIP-152 `blake2f` precompile, imported by the other two |
| [`oracle/`](oracle/) | `EvmOracle`: stores validated Nimiq macro headers and forwards burn records to the relayer |
| [`bridge/`](bridge/) | `EvmBridge`, the wNIM token: mints locks proven against the oracle's headers, with its lock parser and MMR verifier |
| [`vectors-gen/`](vectors-gen/) | Generates the vectors in `oracle/tests/vectors` and `bridge/tests/vectors` with core-rs itself |

## Build and test

Node 22 or later. Each project installs on its own; `oracle` and `bridge` link the sibling
packages they import (`file:../blake2b`, `file:../oracle`).

```bash
(cd blake2b && npm install && npm test)
(cd oracle && npm install && npm test)
(cd bridge && npm install && npm test)
```

`bridge/fuzz/` holds the fuzz and invariant tests, which run with [Foundry](https://getfoundry.sh)
from `bridge/` after `npm install`:

```bash
forge test
```

CI runs them with `FOUNDRY_PROFILE=ci`, which takes ten times as many fuzz inputs.

## Deploy

`bridge-tool deploy` deploys the contracts from a checkout's compiled artifacts and wires them to
the Nimiq side: see [docs/ethereum-sepolia.md](../docs/ethereum-sepolia.md).
