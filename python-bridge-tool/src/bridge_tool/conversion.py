"""NIM amounts. wNIM has NIM's 5 decimals, so a wNIM base unit is a luna: locks, mints, burns and
releases all carry luna, and the only conversion is reading an amount given in NIM."""

from decimal import Context, Decimal, Inexact

NIM_DECIMALS = 5
LUNA_PER_NIM = 10**NIM_DECIMALS

# The most a Nimiq transaction carries: core-rs's Coin::MAX_SAFE_VALUE.
MAX_LUNA = 2**53 - 1

# Decimal's default precision, whatever the caller's context. A product too long for it would be
# rounded, sub-luna digits and all, so rounding raises. Malformed text reads as NaN.
_EXACT = Context(prec=28, traps=[Inexact])

# One luna past MAX_LUNA, in NIM, exactly.
_TRANSACTION_LIMIT_NIM = _EXACT.divide(MAX_LUNA + 1, LUNA_PER_NIM)


def is_luna_amount(value: object) -> bool:
    """Whether `value` is a whole number of luna that a Nimiq transaction can carry."""
    return isinstance(value, int) and not isinstance(value, bool) and 0 < value <= MAX_LUNA


def parse_nim_amount(text: str) -> int:
    """An amount in NIM as luna, exactly. Refuses fractions of a luna."""
    nim = Decimal(text, _EXACT)
    if nim.is_nan():
        raise ValueError(f"Invalid amount: {text!r}")
    refused = ValueError(
        f"Amount must be positive with at most {NIM_DECIMALS} decimals, got {text!r}"
    )
    if not nim.is_finite() or nim <= 0:
        raise refused
    if nim >= _TRANSACTION_LIMIT_NIM:
        raise ValueError(f"Amount {text!r} NIM does not fit in a Nimiq transaction")
    try:
        luna = _EXACT.multiply(nim, LUNA_PER_NIM)
    except Inexact:
        raise refused from None
    if luna != _EXACT.to_integral_value(luna):
        raise refused
    return int(luna)
