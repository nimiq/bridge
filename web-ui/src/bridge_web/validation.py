"""Request validation for the mint and burn endpoints.

Mirrors the checks the UI makes, because a browser guard is a convenience and
not a control. Address and amount rules come from ``bridge_tool``; the burn
ceiling comes from the Nimiq side of the bridge.
"""

from __future__ import annotations

from typing import Any

from bridge_tool.address import validate_eth_address, validate_nimiq_address
from bridge_tool.conversion import validate_amount

#: Luna per NIM. Amounts are truncated to whole luna, exactly as
#: ``conversion.nim_to_erc20`` does, so a burn is always a multiple of 10^13
#: wNIM units and the contract's whole-luna rule is satisfied for free.
LUNA_PER_NIM = 100_000

#: Smallest transferable amount: one luna.
MIN_AMOUNT_NIM = 1 / LUNA_PER_NIM

#: Nimiq's burn-release validation program loads the 32-byte amount word with
#: ``LoadEvmU64``, so a single burn cannot exceed what fits in a u64 of wNIM
#: base units. Larger transfers have to be split.
MAX_BURN_LUNA = (2**64 - 1) // 10**13
MAX_BURN_NIM = MAX_BURN_LUNA / LUNA_PER_NIM


class RequestValidationError(ValueError):
    """Raised when a request body is malformed or out of range."""


def _require_string(payload: dict[str, Any], field: str) -> str:
    value = payload.get(field)
    if not isinstance(value, str) or not value.strip():
        raise RequestValidationError(f"'{field}' is required and must be a non-empty string")
    return value.strip()


def _require_amount(payload: dict[str, Any]) -> float:
    raw = payload.get("amount")
    # bool is an int subclass, and True would otherwise sail through as 1 NIM.
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        if isinstance(raw, str):
            try:
                raw = float(raw)
            except ValueError:
                raise RequestValidationError("'amount' must be a number") from None
        else:
            raise RequestValidationError("'amount' must be a number")

    amount = float(raw)
    ok, message = validate_amount(amount)
    if not ok:
        raise RequestValidationError(message)

    if to_luna(amount) < 1:
        raise RequestValidationError(
            f"Amount {amount} NIM rounds to 0 luna — the minimum is {MIN_AMOUNT_NIM:.5f} NIM"
        )
    return amount


def to_luna(amount_nim: float) -> int:
    """Convert to whole luna the same way the bridge flows do (truncating)."""
    return int(amount_nim * LUNA_PER_NIM)


def validate_mint_request(payload: dict[str, Any]) -> dict[str, Any]:
    """Validate a Nimiq → Polygon request.

    Returns:
        ``{"eth_address": str, "amount": float}`` ready to hand to the runner.

    Raises:
        RequestValidationError: If the address or amount is unusable.
    """
    eth_address = _require_string(payload, "eth_address")
    if not validate_eth_address(eth_address):
        raise RequestValidationError(f"Invalid Ethereum address: {eth_address}")
    return {"eth_address": eth_address, "amount": _require_amount(payload)}


def validate_burn_request(payload: dict[str, Any]) -> dict[str, Any]:
    """Validate a Polygon → Nimiq request.

    Returns:
        ``{"nimiq_address": str, "amount": float}`` ready to hand to the runner.

    Raises:
        RequestValidationError: If the address is invalid, or the amount is out
            of range for a single burn.
    """
    nimiq_address = _require_string(payload, "nimiq_address")
    if not validate_nimiq_address(nimiq_address):
        raise RequestValidationError(f"Invalid Nimiq address: {nimiq_address}")

    amount = _require_amount(payload)
    if to_luna(amount) > MAX_BURN_LUNA:
        raise RequestValidationError(
            f"Amount {amount} NIM exceeds the per-burn ceiling of {MAX_BURN_NIM:.5f} NIM "
            "(the Nimiq release program reads the amount as a u64 of wNIM units). "
            "Split it into several burns."
        )
    return {"nimiq_address": nimiq_address, "amount": amount}
