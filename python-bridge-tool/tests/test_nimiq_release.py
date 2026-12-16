"""The release side of the Nimiq client: oracle reads, and its history for self-relay."""

from unittest.mock import AsyncMock

import pytest

from bridge_tool.errors import NimiqClientError
from bridge_tool.nimiq_release import NimiqReleaseMixin, parse_oracle_update
from bridge_tool.nimiq_rpc_wallet_ws import NimiqWalletRPC, NimiqWalletRPCError

ORACLE = "NQ42 6C4K QKAV BARP KHVQ BCJM 72T2 U2JL X1GK"
OWNER = "NQ89 4K8G Y6PD 8VCJ 2FCC L0H3 53NH QCNB X76H"
A, B, C = (bytes([k]) * 32 for k in (0x11, 0x22, 0x33))

# core-rs `IncomingOracleTransactionData::Update { hashes: [A, B], proof: default }`.
UPDATE_A_B = bytes.fromhex("0002" + "01" + "11" * 32 + "01" + "22" * 32 + "00" * 98)


def update(*hashes: bytes) -> bytes:
    return bytes([0, len(hashes)]) + b"".join(b"\x01" + h for h in hashes) + bytes(98)


def client(**rpc) -> NimiqReleaseMixin:
    c = NimiqReleaseMixin()
    c.oracle_contract = ORACLE
    c.bridge_contract = ORACLE
    c.rpc_wallet = NimiqWalletRPC("ws://unused")
    for name, value in rpc.items():
        setattr(c.rpc_wallet, name, value)
    return c


def tx(hash_: str, data: bytes, to: str = ORACLE, ok: bool = True, flags: int = 0) -> dict:
    return {
        "hash": hash_,
        "from": OWNER,
        "to": to,
        "recipientData": data.hex(),
        "executionResult": ok,
        "flags": flags,
    }


class TestParseUpdate:
    def test_the_core_rs_encoding(self):
        assert parse_oracle_update(UPDATE_A_B) == [A, B]
        assert update(A, B) == UPDATE_A_B

    def test_a_change_of_owner_writes_nothing(self):
        assert parse_oracle_update(bytes([1]) + bytes(20) + bytes(98)) is None

    def test_only_blake2b_hashes(self):
        with pytest.raises(ValueError, match="non-Blake2b"):
            parse_oracle_update(bytes([0, 1, 5]) + A)

    def test_truncated(self):
        with pytest.raises(ValueError, match="truncated"):
            parse_oracle_update(bytes([0, 2, 1]) + A)


class TestOracleWrites:
    async def test_updates_replay_oldest_first(self):
        newest_first = [
            tx("t3", update(C)),
            tx("t2", update(B), ok=False),
            tx("t1", update(A, B)),
            tx("t0", bytes(20) + bytes([0, 4, 1]), flags=1),  # creation
        ]
        c = client(get_transactions_by_address=AsyncMock(return_value=newest_first))
        assert await c.get_oracle_writes() == [A, B, C]

    async def test_transactions_from_the_oracle_are_not_writes(self):
        c = client(
            get_transactions_by_address=AsyncMock(
                return_value=[tx("t1", update(A)), tx("t0", update(B), to=OWNER)]
            )
        )
        assert await c.get_oracle_writes() == [A]

    async def test_history_is_read_page_by_page(self, monkeypatch):
        monkeypatch.setattr("bridge_tool.nimiq_release._HISTORY_PAGE", 2)
        pages = [[tx("t3", update(C)), tx("t2", update(B))], [tx("t1", update(A))]]
        fetch = AsyncMock(side_effect=pages)
        assert await client(get_transactions_by_address=fetch).get_oracle_writes() == [A, B, C]
        assert [call.args[2] for call in fetch.await_args_list] == [None, "t2"]


class TestOracleReads:
    async def test_an_entry_is_the_slot_value(self):
        get = AsyncMock(return_value={"algorithm": "blake2b", "hash": A.hex()})
        assert await client(get_oracle_entry=get).get_oracle_entry(9) == A
        get.assert_awaited_once_with(ORACLE, 9)

    async def test_an_unwritten_index_has_no_entry(self):
        error = NimiqWalletRPCError("Index 9 has not been written yet, the latest index is 8")
        c = client(get_oracle_entry=AsyncMock(side_effect=error))
        assert await c.get_oracle_entry(9) is None

    async def test_other_errors_are_not_swallowed(self):
        c = client(get_oracle_entry=AsyncMock(side_effect=NimiqWalletRPCError("boom")))
        with pytest.raises(NimiqWalletRPCError):
            await c.get_oracle_entry(9)

    async def test_the_state_reads_every_slot_and_the_latest_index(self):
        account = {"type": "oracle", "hashCount": 2, "latestIndex": 5}
        slots = AsyncMock(return_value=[{"hash": A.hex()}, B.hex()])
        c = client(get_account=AsyncMock(return_value=account), get_oracle_slots=slots)
        state = await c.get_oracle_state()
        assert (state.hash_count, state.slots, state.latest_index) == (2, [A, B], 5)
        slots.assert_awaited_once_with(ORACLE, 0, 2)

    async def test_a_never_written_oracle_has_zero_slots_and_no_latest_index(self):
        account = {"type": "oracle", "hashCount": 2, "latestIndex": None}
        zero = bytes(32)
        c = client(
            get_account=AsyncMock(return_value=account),
            get_oracle_slots=AsyncMock(return_value=[zero.hex(), zero.hex()]),
        )
        state = await c.get_oracle_state()
        assert (state.slots, state.latest_index) == ([zero, zero], None)

    async def test_the_slots_are_read_in_chunks_of_the_node_limit(self):
        account = {"type": "oracle", "hashCount": 2500, "latestIndex": 7}
        slots = AsyncMock(side_effect=lambda _, start, count: [A.hex()] * count)
        c = client(get_account=AsyncMock(return_value=account), get_oracle_slots=slots)
        assert len((await c.get_oracle_state()).slots) == 2500
        assert [call.args[1:] for call in slots.await_args_list] == [
            (0, 1000),
            (1000, 1000),
            (2000, 500),
        ]

    async def test_a_write_during_the_read_reads_again(self):
        moving = [
            {"type": "oracle", "hashCount": 1, "latestIndex": 5},
            {"type": "oracle", "hashCount": 1, "latestIndex": 6},
            {"type": "oracle", "hashCount": 1, "latestIndex": 6},
            {"type": "oracle", "hashCount": 1, "latestIndex": 6},
        ]
        slots = AsyncMock(side_effect=[[A.hex()], [B.hex()]])
        c = client(get_account=AsyncMock(side_effect=moving), get_oracle_slots=slots)
        state = await c.get_oracle_state()
        assert (state.slots, state.latest_index) == ([B], 6)

    async def test_an_oracle_that_keeps_changing_is_an_error(self):
        headers = [{"type": "oracle", "hashCount": 1, "latestIndex": i} for i in range(6)]
        c = client(
            get_account=AsyncMock(side_effect=headers),
            get_oracle_slots=AsyncMock(return_value=[A.hex()]),
        )
        with pytest.raises(NimiqClientError, match="kept changing"):
            await c.get_oracle_state()

    async def test_another_account_type_is_refused(self):
        c = client(get_account=AsyncMock(return_value={"type": "basic"}))
        with pytest.raises(NimiqClientError, match="not an oracle"):
            await c.get_oracle_state()
