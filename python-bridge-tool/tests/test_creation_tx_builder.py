"""`init`'s oracle and bridge creations, byte for byte as core-rs builds and signs them (§ 6.4)."""

import pytest

from bridge_tool.creation_tx_builder import (
    ACCOUNT_BRIDGE,
    ACCOUNT_ORACLE,
    bridge_creation_data,
    build_signed_creation,
    oracle_creation_data,
)

from .burn_fixtures import unhex, vectors

CREATIONS = vectors()["creations"]["transactions"]


def creation_data(creation: dict) -> bytes:
    if creation["kind"] == "oracle":
        return oracle_creation_data(
            unhex(creation["owner"]), creation["hashCount"], creation["hashAlgorithm"]
        )
    return bridge_creation_data(
        unhex(creation["owner"]),
        unhex(creation["oracle"]),
        creation["sourceChainId"],
        unhex(creation["chainConfig"]),
    )


@pytest.mark.parametrize(
    "creation", CREATIONS, ids=[f"{c['kind']}-{c['validityStartHeight']}" for c in CREATIONS]
)
def test_the_creation_is_core_rs_s(creation):
    data = creation_data(creation)
    assert data == unhex(creation["recipientData"])
    signed = build_signed_creation(
        sender_private_key_hex=creation["privateKey"],
        recipient_type=ACCOUNT_ORACLE if creation["kind"] == "oracle" else ACCOUNT_BRIDGE,
        recipient_data=data,
        value_luna=creation["value"],
        fee_luna=creation["fee"],
        validity_start_height=creation["validityStartHeight"],
        network_id=creation["networkId"],
    )
    assert signed.contract == unhex(creation["contract"])
    assert signed.hash == unhex(creation["hash"])
    assert signed.transaction == unhex(creation["transaction"])


def test_the_vectors_contracts_are_these_creations():
    addresses = vectors()["addresses"]
    contracts = [unhex(c["contract"]) for c in CREATIONS]
    assert contracts[:2] == [unhex(addresses["oracle"]), unhex(addresses["nimiqBridge"])]


def test_the_vectors_cover_inits_parameters():
    """A two-byte hash count and a fee, as `init` creates its oracle."""
    assert any(c["hashCount"] >= 128 and c["fee"] for c in CREATIONS if c["kind"] == "oracle")


OWNER = b"\x01" * 20
DATA = oracle_creation_data(OWNER, 1000, "blake2b")


@pytest.mark.parametrize(
    "args",
    [
        (b"\x01" * 19, 1000, "blake2b"),
        (OWNER, 0, "blake2b"),
        (OWNER, 2**16, "blake2b"),
        (OWNER, 1000, "md5"),
    ],
)
def test_an_oracle_consensus_would_refuse_is_not_built(args):
    with pytest.raises(ValueError):
        oracle_creation_data(*args)


@pytest.mark.parametrize(
    "args",
    [
        (OWNER, b"\x02" * 19, 80002, b"\x00"),
        (OWNER, b"\x02" * 20, 0, b"\x00"),
        (OWNER, b"\x02" * 20, 2**32, b"\x00"),
        (OWNER, b"\x02" * 20, 80002, b""),
    ],
)
def test_a_bridge_consensus_would_refuse_is_not_built(args):
    with pytest.raises(ValueError):
        bridge_creation_data(*args)


@pytest.mark.parametrize(
    "change",
    [
        {"recipient_type": 0},
        {"value_luna": 0},
        {"value_luna": 2**64},
        {"fee_luna": -1},
        {"value_luna": 2**63, "fee_luna": 2**63},
        {"validity_start_height": 2**32},
        {"network_id": 256},
        {"recipient_data": bytes(2**16)},
    ],
)
def test_a_creation_that_does_not_fit_is_not_built(change):
    args = {
        "sender_private_key_hex": "0x" + "5a" * 32,
        "recipient_type": ACCOUNT_ORACLE,
        "recipient_data": DATA,
        "value_luna": 1000,
        "fee_luna": 1,
        "validity_start_height": 1,
        "network_id": 5,
    }
    with pytest.raises(ValueError):
        build_signed_creation(**{**args, **change})
