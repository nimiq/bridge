"""Layer 1: the keyring and TOML config rendering for relayer and bridge-tool.

All keys below are throwaway devnet keys. The Nimiq faucet key is the published
unit-albatross genesis key; the EVM keys are anvil's well-known dev accounts.
"""

from dataclasses import dataclass
from pathlib import Path

import tomli_w

from . import stack

# --- Keyring -----------------------------------------------------------------

# unit-albatross genesis basic account, 10M NIM (core-rs genesis/unit-albatross.toml).
NIMIQ_FAUCET_KEY = "6c9320ac201caf1f8eaa5b05f5d67a9e77826f3f6be266a0ecccc20416dc6587"
NIMIQ_FAUCET_ADDRESS = "NQ46 U66M JNLD 0DJ7 0E9P Q7XR V9KV H976 813A"

# Operator: deploys the Nimiq oracle (becoming its owner) and signs the relayer's
# oracle updates — the two roles that must share one key.
NIMIQ_OPERATOR_KEY = "e2e0000000000000000000000000000000000000000000000000000000000001"

# anvil default dev accounts.
EVM_RELAYER_KEY = (
    "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"  # #0
)
EVM_RELAYER_ADDRESS = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"
EVM_DEPLOYER_KEY = (
    "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"  # #1
)
EVM_DEPLOYER_ADDRESS = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"

NIMIQ_NETWORK = "unit-albatross"
NIMIQ_NETWORK_ID = 7
WALLET_PASSPHRASE = "bridge_tool_default"

# How far behind its tip anvil tags a block finalized: compose.yaml runs it with
# one slot an epoch, and the stack fixture checks it. The relayer, and the
# oracle-verifier that shares its config, read the chain up to that block.
FINALIZED_DEPTH = 2


@dataclass
class Addresses:
    nimiq_oracle: str
    nimiq_bridge: str
    evm_oracle: str
    evm_bridge: str
    # No EVM contract of the instance has events before this block.
    evm_start_block: int = 0
    # Every configuration change the deployment itself made is at or before this block.
    evm_wired_block: int = 0


def render_relayer_config(
    instance_dir: Path,
    addresses: Addresses,
    suffix: str = "",
    evm_rpc_url: str | None = None,
    nimiq_rpc_url: str | None = None,
    evm_to_nimiq: dict | None = None,
    nimiq_to_evm: dict | None = None,
    with_evm_bridge: bool = True,
) -> Path:
    """Write the per-instance relayer TOML and copy it to the fixed mount path.

    Paths inside the config are container paths (/data = tests/e2e/docker/runtime).
    `suffix` ("2") renders the duplicate-deployment relayer Y-13 races: same
    keys and contracts, its own database and mount path (current2.toml).
    The RPC URL overrides let Y-17 and Y-27 route the relayer through a fault proxy;
    `evm_to_nimiq` and `nimiq_to_evm` add or replace settings of those
    sections, such as a shorter wait for an oracle update or smaller
    `submitMany` batches. Without `with_evm_bridge` the config names no EVM bridge,
    so the relayer does not check the workers' EVM oracles against the bridge's.
    """
    instance_dir.mkdir(parents=True, exist_ok=True)
    (instance_dir / f"db{suffix}").mkdir(exist_ok=True)
    container_dir = f"/data/instances/{instance_dir.name}"
    config = {
        "database_path": f"{container_dir}/db{suffix}",
        "evm_rpc_url": evm_rpc_url or stack.EVM_HTTP_INTERNAL,
        "nimiq_rpc_url": nimiq_rpc_url or stack.NIMIQ_WS_INTERNAL,
        "nimiq_oracle_address": addresses.nimiq_oracle,
        "api_port": 8080,
        "api_bind_address": "0.0.0.0",
        # Records forwarded through the EVM oracle -> roots in the Nimiq oracle.
        "evm_to_nimiq": {
            "enabled": True,
            "nimiq_oracle_private_key": NIMIQ_OPERATOR_KEY,
            "evm_oracle_address": addresses.evm_oracle,
            "network": NIMIQ_NETWORK,
            "polling_interval": 1,
            "start_block": 0,
            **(evm_to_nimiq or {}),
        },
        # Every Nimiq macro header -> the EVM oracle, from its anchor on.
        "nimiq_to_evm": {
            "enabled": True,
            "evm_oracle_address": addresses.evm_oracle,
            "evm_private_key": EVM_RELAYER_KEY,
            "polling_interval": 1,
            **(nimiq_to_evm or {}),
        },
        "oracle_verifier": {
            "nimiq_bridge_address": addresses.nimiq_bridge,
            # The deployment's own wiring, known to the harness that made it.
            "reviewed_evm_configuration_block": addresses.evm_wired_block,
        },
    }
    if with_evm_bridge:
        config["evm_bridge_address"] = addresses.evm_bridge
    config_path = instance_dir / f"config{suffix}.toml"
    config_path.write_bytes(tomli_w.dumps(config).encode())
    # The compose service always reads /data/current{suffix}.toml.
    current = stack.RUNTIME_DIR / f"current{suffix}.toml"
    current.write_bytes(config_path.read_bytes())
    return config_path


def render_bridge_tool_config(
    path: Path,
    nimiq_private_key: str,
    evm_private_key: str,
    addresses: Addresses | None = None,
    bridge_monitor_url: str | None = None,
) -> Path:
    """Write a bridge-tool config.toml. The deploy config has no `addresses`, so
    no [contracts]: `deploy` sets them as it creates the contracts.
    `bridge_monitor_url` overrides the relayer endpoint, so a test can point a
    user at a hostile proxy instead."""
    config: dict = {
        "network": {
            "nimiq_rpc_url": stack.NIMIQ_WS,
            "evm_rpc_url": stack.EVM_HTTP,
            "bridge_monitor_url": bridge_monitor_url or stack.RELAYER_URL,
            "network_id": "devnet",
            "evm_chain": stack.EVM_CHAIN,
        },
        "keys": {
            "nimiq_private_key": nimiq_private_key,
            "evm_private_key": evm_private_key,
        },
        "retry": {
            "max_retries": 5,
            "initial_retry_delay": 1.0,
            "max_retry_delay": 10.0,
        },
        "logging": {"log_level": "INFO"},
    }
    if addresses is not None:
        config["contracts"] = {
            "nimiq_oracle_address": addresses.nimiq_oracle,
            "nimiq_bridge_address": addresses.nimiq_bridge,
            "evm_oracle_address": addresses.evm_oracle,
            "evm_bridge_address": addresses.evm_bridge,
            "evm_bridge_start_block": addresses.evm_start_block,
            "evm_oracle_start_block": addresses.evm_start_block,
        }
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(tomli_w.dumps(config).encode())
    return path
