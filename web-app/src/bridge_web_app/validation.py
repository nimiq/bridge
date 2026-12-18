"""Request validation.

Mirrors the checks the UI makes, because a browser guard is a convenience and not a control.
Address and amount rules come from ``bridge_tool``.
"""

from __future__ import annotations

import re
from collections.abc import Mapping
from typing import Any

from bridge_tool.address import format_nimiq_address, validate_eth_address, validate_nimiq_address
from bridge_tool.conversion import parse_nim_amount
from web3 import Web3

_TX_HASH = re.compile(r"(0x)?[0-9a-fA-F]{64}")

#: A release is the largest transaction sent here: a record and up to 255 path nodes.
MAX_TRANSACTION_BYTES = 10_000

#: Others' transfers that a user can wave aside at once. A body has room for more than 900.
MAX_HASHES = 500


class RequestValidationError(ValueError):
    """Raised when a request is malformed or out of range."""


def _string(payload: Mapping[str, Any], field: str) -> str:
    value = payload.get(field)
    if not isinstance(value, str) or not value.strip():
        raise RequestValidationError(f"'{field}' is required and must be a non-empty string")
    return value.strip()


def amount_luna(payload: Mapping[str, Any]) -> int:
    """The amount in luna. Taken as a string: a JSON number is a float by the time it gets here,
    and the bridge moves exact luna."""
    raw = payload.get("amount")
    if not isinstance(raw, str):
        raise RequestValidationError("'amount' must be a string: an amount in NIM, like \"1.5\"")
    try:
        return int(parse_nim_amount(raw.strip()))
    except ValueError as exc:
        raise RequestValidationError(str(exc)) from exc


def canonical_hash(raw: str) -> str:
    """A transaction hash in the one form used here: lowercase, without ``0x``."""
    if not _TX_HASH.fullmatch(raw.strip()):
        raise RequestValidationError("A transaction hash is 64 hex characters")
    return raw.strip().lower().removeprefix("0x")


def tx_hash(payload: Mapping[str, Any]) -> str:
    return canonical_hash(_string(payload, "tx_hash"))


def tx_hashes(payload: Mapping[str, Any], field: str) -> set[str]:
    """An optional list of transaction hashes."""
    values = payload.get(field, [])
    if not isinstance(values, list) or len(values) > MAX_HASHES:
        raise RequestValidationError(f"'{field}' must be a list of at most {MAX_HASHES} hashes")
    if not all(isinstance(value, str) for value in values):
        raise RequestValidationError("A transaction hash is 64 hex characters")
    return {canonical_hash(value) for value in values}


def evm_address(payload: Mapping[str, Any], field: str = "evm") -> str:
    """A checksummed EVM address."""
    return checksummed(_string(payload, field))


def checksummed(address: str) -> str:
    """``address``, an EVM one, as wallets show it.

    Raises:
        RequestValidationError: If it is none, or carries a wrong checksum.
    """
    if not validate_eth_address(address):
        raise RequestValidationError(f"Invalid EVM address: {address}")
    digits = address[2:]
    # Mixed case carries a checksum. The bridge ignores it, but nothing else catches a typo.
    if digits not in (digits.lower(), digits.upper()) and not Web3.is_checksum_address(address):
        raise RequestValidationError(f"EVM address has a wrong checksum: {address}")
    return str(Web3.to_checksum_address(address))


def nimiq_address(payload: Mapping[str, Any], field: str = "nimiq") -> str:
    """A Nimiq address in groups of four."""
    address = _string(payload, field).upper()
    if not validate_nimiq_address(address):
        raise RequestValidationError(f"Invalid Nimiq address: {address}")
    return str(format_nimiq_address(address))


def transaction(payload: Mapping[str, Any]) -> bytes:
    """A serialized, signed Nimiq transaction."""
    raw = _string(payload, "transaction").removeprefix("0x")
    if len(raw) > 2 * MAX_TRANSACTION_BYTES:
        raise RequestValidationError("The transaction is too large")
    try:
        return bytes.fromhex(raw)
    except ValueError:
        raise RequestValidationError("'transaction' must be hex") from None
