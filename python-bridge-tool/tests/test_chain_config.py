"""The ChainConfig blobs against core-rs's.

The goldens come from `tests/vectors/burn-vectors.json`, whose generator asserts the Amoy blob
equals core-rs `primitives/transaction/tests/amoy/mod.rs`, builds both with core-rs, and checks
that each chain's bridge releases its own chain's burns only.
"""

import json
from pathlib import Path

import pytest

from bridge_tool.chain_config import (
    ETHEREUM_MAINNET_CHAIN_CONFIG,
    ETHEREUM_MAINNET_CHAIN_ID,
    ETHEREUM_SEPOLIA_CHAIN_CONFIG,
    ETHEREUM_SEPOLIA_CHAIN_ID,
    POLYGON_AMOY_CHAIN_CONFIG,
    POLYGON_AMOY_CHAIN_ID,
    POLYGON_MAINNET_CHAIN_ID,
    chain_config,
)

VECTORS = json.loads((Path(__file__).parent / "vectors" / "burn-vectors.json").read_text())
GOLDENS = {
    POLYGON_AMOY_CHAIN_ID: (VECTORS["chainConfig"], POLYGON_AMOY_CHAIN_CONFIG),
    ETHEREUM_SEPOLIA_CHAIN_ID: (VECTORS["sepoliaChainConfig"], ETHEREUM_SEPOLIA_CHAIN_CONFIG),
    ETHEREUM_MAINNET_CHAIN_ID: (VECTORS["ethereumChainConfig"], ETHEREUM_MAINNET_CHAIN_CONFIG),
}
EVM_BRIDGE = "0x" + "4f" * 20


@pytest.mark.parametrize("chain_id", GOLDENS)
def test_pinned_blob_is_the_core_rs_golden(chain_id):
    golden, blob = GOLDENS[chain_id]
    assert golden["chainId"] == chain_id
    assert golden["hashFunction"] == "Blake2b"
    assert golden["maxProofDepth"] == 32
    assert len(golden["program"]) == 23
    assert blob == golden["blob"].removeprefix("0x")


def test_the_chains_differ_only_in_id_and_block_time():
    amoy, sepolia = VECTORS["chainConfig"], VECTORS["sepoliaChainConfig"]
    ethereum = VECTORS["ethereumChainConfig"]
    assert (amoy["blockTimeSeconds"], sepolia["blockTimeSeconds"]) == (2, 12)
    differing = {key for key in amoy if amoy[key] != sepolia[key]}
    assert differing == {"blob", "chainId", "blockTimeSeconds"}
    assert {key for key in sepolia if sepolia[key] != ethereum[key]} == {"blob", "chainId"}


@pytest.mark.parametrize("chain_id", GOLDENS)
def test_deployment_blob_for_the_stand_in_is_the_golden(chain_id):
    golden, blob = GOLDENS[chain_id]
    assert chain_config(chain_id, golden["sourceContract"]) == blob


@pytest.mark.parametrize("chain_id", GOLDENS)
def test_deployment_blob_differs_only_in_source_contract(chain_id):
    deployed = bytes.fromhex(chain_config(chain_id, EVM_BRIDGE))
    golden = bytes.fromhex(GOLDENS[chain_id][1])
    assert deployed[:-20] == golden[:-20]
    assert deployed[-21] == 20, "source_contract's length byte"
    assert deployed[-20:] == bytes.fromhex(EVM_BRIDGE[2:])


def test_each_chains_bridge_releases_only_its_own_chains_burns():
    released = {
        record["note"]: {
            name for name, verdict in record["bridges"].items() if verdict["releasable"]
        }
        for record in VECTORS["crossChain"]["records"]
    }
    assert released == {
        "Amoy burn": {"amoy"},
        "Sepolia burn": {"sepolia"},
        "Sepolia burn naming the Amoy bridge": set(),
        "Amoy burn naming the Sepolia bridge": set(),
    }


def test_refuses_a_chain_without_a_blob():
    with pytest.raises(ValueError, match="no Nimiq chain config for EVM chain 137"):
        chain_config(POLYGON_MAINNET_CHAIN_ID, EVM_BRIDGE)


@pytest.mark.parametrize("address", ["0x", "0x" + "4f" * 19, "0x" + "4f" * 21])
def test_rejects_an_address_that_is_not_20_bytes(address):
    with pytest.raises(ValueError):
        chain_config(POLYGON_AMOY_CHAIN_ID, address)
