"""Tests for server-side request validation."""

import pytest
from bridge_tool.conversion import MAX_LUNA

from bridge_web.validation import (
    RequestValidationError,
    canonical_hash,
    validate_burn_request,
    validate_lock_request,
    validate_mint_request,
    validate_release_request,
)

from .conftest import OWN_EVM, OWN_NIMIQ

HASH = "ab" * 32


def lock(**fields):
    return validate_lock_request({"evm_address": OWN_EVM, "amount": "1", **fields})


def burn(**fields):
    return validate_burn_request({"nimiq_address": OWN_NIMIQ, "amount": "1", **fields})


def test_a_lock_request():
    assert lock(amount="0.5") == {"evm_address": OWN_EVM, "amount_luna": 50_000, "redeem": True}
    assert lock(redeem=False)["redeem"] is False


def test_a_burn_request():
    assert burn(amount="2") == {"nimiq_address": OWN_NIMIQ, "amount_luna": 200_000, "redeem": True}


def test_addresses_are_brought_to_one_form():
    assert lock(evm_address=f"  {OWN_EVM.lower()} ")["evm_address"] == OWN_EVM
    unspaced = OWN_NIMIQ.replace(" ", "").lower()
    assert burn(nimiq_address=unspaced)["nimiq_address"] == OWN_NIMIQ


def test_a_bad_evm_address_is_rejected():
    with pytest.raises(RequestValidationError, match="Invalid EVM address"):
        lock(evm_address="0xnope")


def test_a_mistyped_evm_checksum_is_rejected():
    # The bridge would accept it, and lock the NIM for an address nobody holds.
    swapped = OWN_EVM[:-1] + ("9" if OWN_EVM[-1] != "9" else "8")
    with pytest.raises(RequestValidationError, match="wrong checksum"):
        lock(evm_address=swapped)


def test_a_bad_nimiq_address_is_rejected():
    with pytest.raises(RequestValidationError, match="Invalid Nimiq address"):
        burn(nimiq_address=OWN_NIMIQ[:-1] + "0")


@pytest.mark.parametrize("field", ["evm_address", "amount"])
def test_missing_fields_are_rejected(field):
    payload = {"evm_address": OWN_EVM, "amount": "1"}
    del payload[field]
    with pytest.raises(RequestValidationError):
        validate_lock_request(payload)


def test_amounts_are_exact():
    # 1.1 NIM as a float is 110000.00000000001 luna.
    assert lock(amount="1.1")["amount_luna"] == 110_000
    assert lock(amount="0.00001")["amount_luna"] == 1
    assert lock(amount="90071992547.40991")["amount_luna"] == MAX_LUNA


@pytest.mark.parametrize("amount", ["0", "-1", "0.000009", "1.000001", "90071992547.40992", "lots"])
def test_unusable_amounts_are_rejected(amount):
    with pytest.raises(RequestValidationError):
        lock(amount=amount)


@pytest.mark.parametrize("amount", [1, 1.5, True, None])
def test_amounts_that_are_not_text_are_rejected(amount):
    with pytest.raises(RequestValidationError, match="must be a string"):
        lock(amount=amount)


def test_redeem_must_be_a_boolean():
    # "false" is truthy, and would redeem what was not to be.
    with pytest.raises(RequestValidationError, match="true or false"):
        lock(redeem="false")


def test_hashes_are_brought_to_one_form():
    assert canonical_hash("0x" + HASH.upper()) == HASH
    assert validate_mint_request({"tx_hash": "0x" + HASH}) == {"tx_hash": HASH}
    assert validate_release_request({"tx_hash": HASH, "self_relay": True}) == {
        "tx_hash": HASH,
        "self_relay": True,
    }


@pytest.mark.parametrize("tx_hash", ["", "0x1234", "zz" * 32, HASH + "ab"])
def test_bad_hashes_are_rejected(tx_hash):
    with pytest.raises(RequestValidationError):
        validate_mint_request({"tx_hash": tx_hash})
