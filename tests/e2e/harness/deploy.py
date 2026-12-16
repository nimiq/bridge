"""Layer 1: deploy and wire one bridge instance across both chains.

`bridge_tool.deploy` does it, in the order the contracts and the relayer's
startup checks require: the EVM oracle is anchored on a Nimiq election block,
the Nimiq bridge is created after that anchor and names the EVM bridge as its
source, and the relayer starts last, once every contract it checks exists. The
harness funds the operator, gives each role its devnet key and writes the
configs.
"""

import asyncio
from pathlib import Path

from web3 import Web3

from bridge_tool import deploy as tool_deploy
from bridge_tool.config import BridgeConfig
from bridge_tool.nimiq_release import ORACLE_SLOT_DEPOSIT
from bridge_tool.orchestrator import BridgeOrchestrator

from . import configgen, faucet, probes, stack
from .configgen import (
    EVM_DEPLOYER_KEY,
    EVM_RELAYER_KEY,
    NIMIQ_NETWORK_ID,
    NIMIQ_OPERATOR_KEY,
    Addresses,
)

# The oracle's ring-buffer size unless a module pins one. An oracle deposits
# `ORACLE_SLOT_DEPOSIT` per slot, which the harness never withdraws, and every
# module deploys its own, so this stays well below core's maximum to keep
# within the faucet's 10M NIM.
ORACLE_HASH_COUNT = 100

# Covers the bridge (1,000,000 luna) creation value and fees; the oracle's
# deposit is added per instance.
OPERATOR_FUNDING_LUNA = 10_000_00000  # 10,000 NIM


def _send(w3: Web3, key: str, tx: dict) -> dict:
    return tool_deploy.send(w3, key, tx)


def header_format() -> tuple:
    """The oracle's `HeaderFormat` for core-rs's layout, in ABI field order."""
    return tool_deploy.header_format(stack.REPO_ROOT)


def deploy_evm_oracle(
    w3: Web3, anchor_header: bytes, policy: dict, key: str = EVM_RELAYER_KEY
) -> str:
    """An EvmOracle anchored on `anchor_header`, owned by `key`: by default the
    relayer's, so the relayer owns submit(). The relayer checks the anchor, epoch
    length, header interval and network against its node, so the genesis and the
    lengths come from the node's `policy` too. It stores the headers the suite
    runs with."""
    return tool_deploy.deploy_evm_oracle(
        w3,
        key,
        stack.REPO_ROOT,
        anchor_header,
        policy,
        NIMIQ_NETWORK_ID,
        headers=stack.ORACLE_HEADERS,
    )


def deploy_evm_bridge(w3: Web3, oracle: str, key: str = EVM_DEPLOYER_KEY) -> str:
    """An EvmBridge owned by `key`, by default the deployer's, that mints
    against `oracle`."""
    return tool_deploy.deploy_evm_bridge(w3, key, stack.REPO_ROOT, oracle)


def deploy_bridge_instance(
    instance_dir: Path,
    oracle_hash_count: int = ORACLE_HASH_COUNT,
    headers: str = stack.ORACLE_HEADERS,
) -> Addresses:
    # The operator key signs the Nimiq contracts, so the relayer's oracle key owns
    # the oracle; it is funded from the faucet first. It never enters the node's
    # wallet, as on a production node.
    operator_address = faucet.address_of(NIMIQ_OPERATOR_KEY)
    faucet.fund(
        operator_address,
        OPERATOR_FUNDING_LUNA + oracle_hash_count * ORACLE_SLOT_DEPOSIT,
        wait=True,
    )

    deploy_config_path = instance_dir / "bridge-tool-deploy.toml"
    configgen.render_bridge_tool_config(
        deploy_config_path, NIMIQ_OPERATOR_KEY, EVM_RELAYER_KEY
    )
    config = BridgeConfig.from_file(str(deploy_config_path))

    async def _deploy() -> tool_deploy.Instance:
        async with BridgeOrchestrator(config) as orch:
            return await tool_deploy.deploy_instance(
                orch,
                stack.REPO_ROOT,
                oracle_owner_key=EVM_RELAYER_KEY,
                deployer_key=EVM_DEPLOYER_KEY,
                hash_count=oracle_hash_count,
                headers=headers,
            )

    instance = asyncio.run(_deploy())

    evm = probes.EvmProbe()
    oracle = evm.oracle(instance.evm_oracle)
    relayer_evm = evm.w3.eth.account.from_key(EVM_RELAYER_KEY).address
    assert (
        oracle.functions.owner().call() == relayer_evm
    ), "relayer must own EvmOracle.submit"
    assert oracle.functions.anchorHeight().call() == instance.anchor
    assert instance.headers.name == headers
    assert (
        evm.bridge(instance.evm_bridge).functions.oracle().call() == instance.evm_oracle
    )

    addresses = Addresses(
        nimiq_oracle=instance.nimiq_oracle,
        nimiq_bridge=instance.nimiq_bridge,
        evm_oracle=instance.evm_oracle,
        evm_bridge=instance.evm_bridge,
        evm_start_block=instance.evm_start_block,
        # The wiring is the deployment's last configuration change, done by now.
        evm_wired_block=evm.w3.eth.block_number,
    )

    # The final configs: relayer (container paths) and a reference operator config.
    configgen.render_relayer_config(instance_dir, addresses)
    configgen.render_bridge_tool_config(
        instance_dir / "bridge-tool-operator.toml",
        NIMIQ_OPERATOR_KEY,
        EVM_RELAYER_KEY,
        addresses,
    )
    return addresses
