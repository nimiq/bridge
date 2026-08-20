"""Tests for server-side request validation."""

import pytest

from bridge_web.validation import (
    MAX_BURN_LUNA,
    MAX_BURN_NIM,
    RequestValidationError,
    to_luna,
    validate_burn_request,
    validate_mint_request,
)

ETH_ADDRESS = "0x" + "ab" * 20
NIMIQ_ADDRESS = "NQ56 QEK4 75PF DAYC 9G6H RJGQ 4VSQ 6TKF Y69M"


def test_the_burn_ceiling_matches_the_u64_limit():
    # A single burn's amount is read as a u64 of wNIM base units (10^13 per luna).
    assert MAX_BURN_LUNA == (2**64 - 1) // 10**13
    assert MAX_BURN_NIM == pytest.approx(18.44674, abs=1e-5)


def test_to_luna_truncates_like_the_flows_do():
    assert to_luna(1.0) == 100_000
    assert to_luna(0.00001) == 1
    assert to_luna(0.000009) == 0


def test_valid_mint_request():
    assert validate_mint_request({"eth_address": ETH_ADDRESS, "amount": 0.5}) == {
        "eth_address": ETH_ADDRESS,
        "amount": 0.5,
    }


def test_mint_trims_the_address():
    result = validate_mint_request({"eth_address": f"  {ETH_ADDRESS}  ", "amount": 1})
    assert result["eth_address"] == ETH_ADDRESS


def test_mint_rejects_a_bad_address():
    with pytest.raises(RequestValidationError, match="Invalid Ethereum address"):
        validate_mint_request({"eth_address": "0xnope", "amount": 1.0})


def test_valid_burn_request_keeps_the_address_spacing():
    # bridge_tool normalizes spacing itself; the API should not second-guess it.
    result = validate_burn_request({"nimiq_address": NIMIQ_ADDRESS, "amount": 1.0})
    assert result["nimiq_address"] == NIMIQ_ADDRESS


def test_burn_rejects_a_bad_address():
    with pytest.raises(RequestValidationError, match="Invalid Nimiq address"):
        validate_burn_request({"nimiq_address": "NQ00 BAD", "amount": 1.0})


@pytest.mark.parametrize("field", ["eth_address", "amount"])
def test_missing_fields_are_rejected(field):
    payload = {"eth_address": ETH_ADDRESS, "amount": 1.0}
    del payload[field]
    with pytest.raises(RequestValidationError):
        validate_mint_request(payload)


@pytest.mark.parametrize("amount", [0, -1, 0.000009])
def test_amounts_below_one_luna_are_rejected(amount):
    with pytest.raises(RequestValidationError):
        validate_mint_request({"eth_address": ETH_ADDRESS, "amount": amount})


def test_the_smallest_valid_amount_is_one_luna():
    assert validate_mint_request({"eth_address": ETH_ADDRESS, "amount": 0.00001})


def test_numeric_strings_are_accepted():
    result = validate_mint_request({"eth_address": ETH_ADDRESS, "amount": "1.5"})
    assert result["amount"] == 1.5


def test_non_numeric_amounts_are_rejected():
    with pytest.raises(RequestValidationError, match="must be a number"):
        validate_mint_request({"eth_address": ETH_ADDRESS, "amount": "lots"})


def test_boolean_amounts_are_rejected():
    # bool is an int subclass, so True would otherwise pass as 1 NIM.
    with pytest.raises(RequestValidationError, match="must be a number"):
        validate_mint_request({"eth_address": ETH_ADDRESS, "amount": True})


def test_burn_rejects_amounts_above_the_ceiling():
    with pytest.raises(RequestValidationError, match="per-burn ceiling"):
        validate_burn_request({"nimiq_address": NIMIQ_ADDRESS, "amount": MAX_BURN_NIM + 1})


def test_burn_accepts_the_ceiling_itself():
    assert validate_burn_request({"nimiq_address": NIMIQ_ADDRESS, "amount": MAX_BURN_NIM})


def test_mint_has_no_burn_ceiling():
    # The ceiling comes from the Nimiq release program, which mint does not use.
    assert validate_mint_request({"eth_address": ETH_ADDRESS, "amount": MAX_BURN_NIM * 10})
