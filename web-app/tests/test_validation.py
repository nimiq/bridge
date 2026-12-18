"""Tests for request validation."""

import pytest
from bridge_tool.conversion import LUNA_PER_NIM, MAX_LUNA

from bridge_web_app import validation
from bridge_web_app.validation import RequestValidationError

from .conftest import USER_EVM, USER_NIMIQ


@pytest.mark.parametrize(
    ("text", "luna"), [("1", LUNA_PER_NIM), ("0.00001", 1), ("0.29", 29_000), (" 1.5 ", 150_000)]
)
def test_an_amount_is_exact(text, luna):
    assert validation.amount_luna({"amount": text}) == luna


@pytest.mark.parametrize("amount", [None, 1.5, 1, "", "abc", "0", "-1", "0.000001", str(MAX_LUNA)])
def test_an_unusable_amount_is_refused(amount):
    with pytest.raises(RequestValidationError):
        validation.amount_luna({"amount": amount})


def test_addresses_are_brought_into_one_form():
    assert validation.evm_address({"evm": USER_EVM.lower()}) == USER_EVM
    compact = USER_NIMIQ.replace(" ", "").lower()
    assert validation.nimiq_address({"nimiq": compact}) == USER_NIMIQ


@pytest.mark.parametrize(
    "address", [None, "", "0x12", USER_NIMIQ, USER_EVM[:-1] + "9", USER_EVM.replace("D", "d", 1)]
)
def test_a_wrong_evm_address_is_refused(address):
    with pytest.raises(RequestValidationError):
        validation.evm_address({"evm": address})


@pytest.mark.parametrize("address", [None, "", USER_EVM, USER_NIMIQ[:-1] + "E"])
def test_a_wrong_nimiq_address_is_refused(address):
    with pytest.raises(RequestValidationError):
        validation.nimiq_address({"nimiq": address})


def test_a_hash_is_canonical():
    assert validation.canonical_hash(" 0x" + "AB" * 32) == "ab" * 32
    for wrong in ("", "ab" * 31, "zz" * 32, "0x" + "ab" * 33):
        with pytest.raises(RequestValidationError):
            validation.canonical_hash(wrong)


def test_a_transaction_is_hex_and_not_endless():
    assert validation.transaction({"transaction": "0x01ff"}) == b"\x01\xff"
    for wrong in ("xyz", "0", "00" * (validation.MAX_TRANSACTION_BYTES + 1), None):
        with pytest.raises(RequestValidationError):
            validation.transaction({"transaction": wrong})
