# Bridge Orchestrator Documentation

The `BridgeOrchestrator` is the main component that coordinates all bridge operations between an EVM chain and Nimiq.

## Overview

The orchestrator manages three client components:
- **EvmClient**: Handles EVM chain interactions
- **NimiqClient**: Handles Nimiq blockchain interactions  
- **BridgeMonitorClient**: Handles bridge monitor API interactions

## Usage

### Basic Setup

```python
import asyncio
from bridge_tool import BridgeConfig, BridgeOrchestrator

async def main():
    # Load configuration
    config = BridgeConfig.from_file("config.toml")
    
    # Create orchestrator using context manager
    async with BridgeOrchestrator(config) as orchestrator:
        # Use orchestrator methods here
        status = await orchestrator.get_status()
        print(status)

asyncio.run(main())
```

### Manual Initialization

If you prefer manual resource management:

```python
orchestrator = BridgeOrchestrator(config)
await orchestrator.initialize()

try:
    # Use orchestrator
    status = await orchestrator.get_status()
finally:
    await orchestrator.cleanup()
```

## Methods

### `initialize_bridge()`

Deploys Oracle and Bridge contracts to Nimiq blockchain.

Refuses, deploying nothing, before the EVM oracle's anchor election block or for an
EvmBridge whose wNIM does not have 5 decimals.

**Parameters:**
- `oracle_hash_count` (int, optional): How many history roots the Nimiq oracle retains, from
  1 to 500 (the default). The oracle deposits 1,000 NIM per slot; withdrawing it returns the
  deposit, in steps of at most 50 slots, but stops its bridge for good.
- `reuse` (bool, keyword-only, optional): Keep both configured Nimiq contracts when they
  already exist (`init --reuse`), if the bridge names the configured oracle and chain. Without
  it, `init` refuses them: a bridge's account shows neither its source contract nor its
  program, so only the operator can vouch that this version of the tool created them for this
  EvmBridge.

**Returns:**
```python
{
    "oracle_address": "NQ...",
    "bridge_address": "NQ..."
}
```

**Example:**
```python
result = await orchestrator.initialize_bridge()
print(f"Oracle: {result['oracle_address']}")
print(f"Bridge: {result['bridge_address']}")
```

### `execute_complete_burn_flow()`

Executes the complete burn flow from the EVM chain to Nimiq.

**Parameters:**
- `nimiq_address` (str): Target Nimiq address
- `amount_luna` (int, keyword-only): Amount in luna, wNIM's base unit (1 NIM = 100,000 luna)
- `fee_luna` (int, keyword-only, optional): Release fee in luna, taken from the burned amount
- `on_sent` (callable, keyword-only, optional): Called with the burn's hash once it is sent

**Returns:**
```python
{
    "evm_tx_hash": "0x...",
    "evm_block_number": 12345,
    "nimiq_tx_hash": "...",
    "nimiq_block_number": 67890,
    "nonce": 1,
    "amount_luna": 100000,
    "fee_luna": 0,
    "value_luna": 100000,
    "target_address": "NQ...",
    "oracle_index": 42,
    "proof_source": "bridge-monitor",
    "status": "completed"
}
```

**Example:**
```python
result = await orchestrator.execute_complete_burn_flow(
    nimiq_address="NQ07 0000 0000 0000 0000 0000 0000 0000 0000 0000",
    amount_luna=100_000,
)
print(f"Transfer completed: {result['status']}")
```

### `get_status()`

Queries bridge status and configuration.

**Returns:**
```python
{
    "network_id": "testnet",
    "nimiq_rpc_url": "wss://...",
    "evm_rpc_url": "https://...",
    "bridge_monitor_url": "http://...",
    "oracle_address": "NQ..." or None,
    "bridge_address": "NQ..." or None,
    "evm_account": "0x...",
    "evm_balance": 1000000000000000000,
    "connections": {
        "nimiq": True,
        "evm": True,
        "monitor": True
    }
}
```

**Example:**
```python
status = await orchestrator.get_status()
print(f"Network: {status['network_id']}")
print(f"Connections: {status['connections']}")
```

## Workflow Details

### Complete Burn Flow

The `execute_complete_burn_flow()` method orchestrates these steps:

1. **Validation**
   - Validates Nimiq address format
   - Validates amount (> 0, fits a Nimiq transaction)

2. **EVM Burn**
   - Reads the target's next release nonce
   - Creates and sends burn transaction on the EVM chain
   - Waits for confirmation

3. **Monitoring**
   - Polls bridge monitor for burn detection
   - Retrieves merkle proof
   - Validates proof structure

4. **Oracle Sync**
   - Polls Oracle for latest synced height
   - Waits until Oracle syncs to burn block
   - Queries Oracle for block index

5. **Nimiq Bridge**
   - Submits bridge transaction with proof and index
   - Waits for Nimiq confirmation
   - Verifies transaction inclusion

## Error Handling

All methods raise `BridgeOrchestratorError` on failure. The error message includes details about which step failed.

```python
from bridge_tool import BridgeOrchestratorError

try:
    result = await orchestrator.execute_complete_burn_flow(...)
except BridgeOrchestratorError as e:
    print(f"Burn flow failed: {e}")
```

## Logging

The orchestrator uses Python's logging module. Configure logging to see detailed progress:

```python
import logging

logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s - %(name)s - %(levelname)s - %(message)s'
)
```

Log levels:
- **INFO**: Major steps and confirmations
- **DEBUG**: Detailed operation info (polling attempts, etc.)
- **WARNING**: Non-critical issues (retries, etc.)
- **ERROR**: Failures and exceptions

## Requirements

The orchestrator requires:
- Valid configuration (see `config.example.toml`)
- Active connections to:
  - Nimiq RPC endpoint (WebSocket)
  - EVM RPC endpoint (HTTP)
  - Bridge monitor API (HTTP)
- Sufficient balance on the EVM chain for gas fees
- Valid private keys for both chains

## See Also

- [Examples](../examples/)

## Transfers signed by somebody else

With `BridgeConfig.from_file(path, require_keys=False)` the orchestrator holds no key: it reads the
chains, and a user's own wallet signs. `wallet_flow.py` splits the transfers into single steps for
that, which answer at once instead of waiting:

| Method | |
|---|---|
| `prepare_lock`, `prepare_release` | What the Nimiq Hub's `signBridgeLock` and `signBridgeRelease` take |
| `prepare_mint`, `prepare_burn` | The EVM call the wallet sends |
| `send_lock`, `send_release` | Push the signed Nimiq transaction |
| `lock_state`, `burn_state` | How far a transfer is: one of `LOCK_PHASES` or `BURN_PHASES` |
| `list_locks`, `list_burns` | The bridge's transfers, whoever made them |

They run the same checks as the flows, but they do not know what a user has signed and not redeemed
yet. The caller has to keep two open transfers to one destination apart: they would share a nonce.
[`web-app`](../../web-app) is such a caller.
