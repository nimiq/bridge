"""Reading NIM amounts as luna, exactly."""

from decimal import Context, Decimal, localcontext

import hypothesis.strategies as st
import pytest
from hypothesis import given

from bridge_tool.conversion import (
    LUNA_PER_NIM,
    MAX_LUNA,
    NIM_DECIMALS,
    is_luna_amount,
    parse_nim_amount,
)

LUNA = st.integers(min_value=1, max_value=MAX_LUNA)


def as_wnim(luna: int) -> Decimal:
    """`luna` base units of wNIM, which has NIM's decimals, as a wallet shows them."""
    return Decimal(luna).scaleb(-NIM_DECIMALS)


class TestParseNimAmount:
    def test_converts_exactly(self):
        assert parse_nim_amount("1") == LUNA_PER_NIM
        assert parse_nim_amount("0.29") == 29_000
        assert parse_nim_amount("0.00001") == 1
        assert parse_nim_amount("1.000010") == 100_001

    def test_every_amount_up_to_two_nim_is_exact(self):
        # As floats, about one in twenty of these is a luna short.
        for luna in range(1, 2 * LUNA_PER_NIM + 1):
            assert parse_nim_amount(f"{luna // LUNA_PER_NIM}.{luna % LUNA_PER_NIM:05d}") == luna

    def test_the_largest_amount_is_what_a_transaction_holds(self):
        assert parse_nim_amount("90071992547.40991") == MAX_LUNA == 2**53 - 1
        with pytest.raises(ValueError, match="does not fit"):
            parse_nim_amount("90071992547.40992")

    @pytest.mark.parametrize("text", ["1e20", "123456789012345678901234567890"])
    def test_an_amount_beyond_a_transaction_says_so(self, text):
        with pytest.raises(ValueError, match="does not fit"):
            parse_nim_amount(text)

    @pytest.mark.parametrize(
        "text",
        ["0", "-1", "0.000001", "1.0000000000000000000000000001", "abc", "nan", "inf"],
    )
    def test_refuses_what_is_not_a_whole_luna_amount(self, text):
        with pytest.raises(ValueError):
            parse_nim_amount(text)

    @pytest.mark.parametrize("text", ["abc", "nan", "1.2.3", ""])
    def test_malformed_text_is_an_invalid_amount(self, text):
        with pytest.raises(ValueError, match="Invalid amount"):
            parse_nim_amount(text)

    def test_the_callers_decimal_context_changes_nothing(self):
        with localcontext(Context(prec=6, traps=[])):
            assert parse_nim_amount("128.15001") == 12_815_001
            assert parse_nim_amount("90071992547.40991") == MAX_LUNA
            with pytest.raises(ValueError, match="at most 5 decimals"):
                parse_nim_amount("1.0000000000000000000000000001")
            with pytest.raises(ValueError, match="Invalid amount"):
                parse_nim_amount("abc")


class TestRoundTrip:
    @given(LUNA, st.integers(min_value=0, max_value=30))
    def test_luna_to_wnim_and_back_is_exact(self, luna, trailing_zeros):
        wnim = as_wnim(luna)
        for text in (
            str(wnim),
            str(wnim.normalize()),
            f"{luna}e-{NIM_DECIMALS}",
            f"{wnim}{'0' * trailing_zeros}",
        ):
            assert parse_nim_amount(text) == luna, text

    @given(
        st.integers(min_value=0, max_value=MAX_LUNA),
        st.text("0123456789", min_size=1, max_size=30).filter(lambda d: d.strip("0")),
    )
    def test_a_fraction_of_a_luna_is_refused_never_rounded(self, luna, sub_luna_digits):
        with pytest.raises(ValueError, match="at most 5 decimals"):
            parse_nim_amount(f"{as_wnim(luna):f}{sub_luna_digits}")


class TestIsLunaAmount:
    @pytest.mark.parametrize("value", [1, LUNA_PER_NIM, MAX_LUNA])
    def test_accepts_a_whole_number_of_luna(self, value):
        assert is_luna_amount(value)

    @pytest.mark.parametrize("value", [0, -1, MAX_LUNA + 1, True, 1.0, 1.5, "1", Decimal(1)])
    def test_refuses_anything_else(self, value):
        assert not is_luna_amount(value)
