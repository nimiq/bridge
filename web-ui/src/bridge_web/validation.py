"""Request validation for the transfer endpoints.

Mirrors the checks the UI makes, because a browser guard is a convenience and
not a control. Address and amount rules come from ``bridge_tool``.
"""

from __future__ import annotations

import re
from typing import Any

from bridge_tool.address import format_nimiq_address, validate_eth_address, validate_nimiq_address
from bridge_tool.conversion import LUNA_PER_NIM, MAX_LUNA, parse_nim_amount
from web3 import Web3

__all__ = ["LUNA_PER_NIM", "MAX_LUNA", "RequestValidationError"]

_TX_HASH = re.compile(r"(0x)?[0-9a-fA-F]{64}")


class RequestValidationError(ValueError):
    """Raised when a request body is malformed or out of range."""


def _require_string(payload: dict[str, Any], field: str) -> str:
    value = payload.get(field)
    if not isinstance(value, str) or not value.strip():
        raise RequestValidationError(f"'{field}' is required and must be a non-empty string")
    return value.strip()


def _optional_bool(payload: dict[str, Any], field: str, default: bool) -> bool:
    value = payload.get(field, default)
    if not isinstance(value, bool):
        raise RequestValidationError(f"'{field}' must be true or false")
    return value


def _require_amount(payload: dict[str, Any]) -> int:
    """The amount in luna. Taken as a string: a JSON number is a float by the time it gets here,
    and the bridge moves exact luna."""
    raw = payload.get("amount")
    if not isinstance(raw, str):
        raise RequestValidationError("'amount' must be a string: an amount in NIM, like \"1.5\"")
    try:
        return parse_nim_amount(raw.strip())
    except ValueError as exc:
        raise RequestValidationError(str(exc)) from exc


def canonical_hash(tx_hash: str) -> str:
    """A transaction hash in the one form used to compare them: lowercase, without ``0x``."""
    return tx_hash.strip().lower().removeprefix("0x")


def _require_tx_hash(payload: dict[str, Any]) -> str:
    raw = _require_string(payload, "tx_hash")
    if not _TX_HASH.fullmatch(raw):
        raise RequestValidationError("'tx_hash' must be a transaction hash: 64 hex characters")
    return canonical_hash(raw)


def _require_evm_address(payload: dict[str, Any]) -> str:
    address = _require_string(payload, "evm_address")
    if not validate_eth_address(address):
        raise RequestValidationError(f"Invalid EVM address: {address}")
    digits = address[2:]
    # Mixed case carries a checksum. The bridge ignores it, but nothing else catches a typo
    # before the NIM is locked for that address.
    if digits not in (digits.lower(), digits.upper()) and not Web3.is_checksum_address(address):
        raise RequestValidationError(f"EVM address has a wrong checksum: {address}")
    return Web3.to_checksum_address(address)


def validate_lock_request(payload: dict[str, Any]) -> dict[str, Any]:
    """Validate a Nimiq → EVM transfer.

    ``redeem`` says whether to mint once the lock is final, which is the default.

    Raises:
        RequestValidationError: If a field is unusable.
    """
    return {
        "evm_address": _require_evm_address(payload),
        "amount_luna": _require_amount(payload),
        "redeem": _optional_bool(payload, "redeem", True),
    }


def validate_burn_request(payload: dict[str, Any]) -> dict[str, Any]:
    """Validate an EVM → Nimiq transfer.

    ``redeem`` says whether to release once the burn is proven, which is the default.

    Raises:
        RequestValidationError: If a field is unusable.
    """
    nimiq_address = _require_string(payload, "nimiq_address").upper()
    if not validate_nimiq_address(nimiq_address):
        raise RequestValidationError(f"Invalid Nimiq address: {nimiq_address}")
    return {
        "nimiq_address": format_nimiq_address(nimiq_address),
        "amount_luna": _require_amount(payload),
        "redeem": _optional_bool(payload, "redeem", True),
    }


def validate_mint_request(payload: dict[str, Any]) -> dict[str, Any]:
    """Validate a request to mint an earlier lock, named by its Nimiq transaction hash."""
    return {"tx_hash": _require_tx_hash(payload)}


def validate_release_request(payload: dict[str, Any]) -> dict[str, Any]:
    """Validate a request to release an earlier burn, named by its EVM transaction hash.

    ``self_relay`` rebuilds the proof from the EVM chain instead of asking the relayer.
    """
    return {
        "tx_hash": _require_tx_hash(payload),
        "self_relay": _optional_bool(payload, "self_relay", False),
    }
