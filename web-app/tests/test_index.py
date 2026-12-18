"""The index: which transfers it finds, and how little it reads to do so."""

import pytest

from bridge_web_app import index as index_module
from bridge_web_app.index import (
    BURN_CHUNK,
    EVM_OVERLAP,
    MAX_BEHIND,
    IndexNotReadyError,
    TransferIndex,
)

from .conftest import OTHER_EVM, OTHER_NIMIQ, USER_EVM, USER_NIMIQ
from .fakes import FakeBridge, burn, lock


@pytest.fixture
def bridge(config):
    return FakeBridge(config)


async def ready(bridge, path=None) -> TransferIndex:
    index = TransferIndex("scope", path)
    while not await index.refresh(bridge):
        pass
    return index


async def open_transfers(index, bridge):
    assert await index.refresh(bridge)
    found = await index.open_transfers(bridge, USER_NIMIQ, USER_EVM)
    return [(t["kind"], t["nonce"], t["own"]) for t in found]


async def test_finds_what_is_not_redeemed_and_whose_it_is(bridge):
    bridge.minted, bridge.released = 1, 2
    bridge.locks = [
        lock(1, name="01"),
        lock(2, name="02"),
        lock(2, sender=OTHER_NIMIQ, name="03"),
        lock(2, to=OTHER_EVM, name="04"),
        lock(2, ok=False, name="05"),
    ]
    bridge.burns = [
        burn(2, name="11"),
        burn(3, name="12"),
        burn(3, name="13"),
        burn(9, target=OTHER_NIMIQ, name="14"),
    ]
    bridge.burners["13" * 32] = OTHER_EVM
    assert await open_transfers(await ready(bridge), bridge) == [
        ("lock", 2, True),
        ("lock", 2, False),
        ("burn", 3, True),
        ("burn", 3, False),
    ]


async def test_addresses_match_however_they_are_spaced(bridge):
    bridge.locks = [lock(sender=USER_NIMIQ.replace(" ", ""))]
    assert await open_transfers(await ready(bridge), bridge) == [("lock", 1, True)]


async def test_does_not_answer_before_it_has_read_everything(bridge):
    bridge.evm_client.web3.eth.block_number = 200 * BURN_CHUNK - 1
    index = TransferIndex("scope")
    assert not await index.refresh(bridge)
    with pytest.raises(IndexNotReadyError, match="25 %"):
        index.require_caught_up()


async def test_a_failing_node_does_not_undo_what_was_read(bridge):
    bridge.evm_client.web3.eth.block_number = 100 * BURN_CHUNK
    index, read, calls = TransferIndex("scope"), bridge.list_burns, []

    def flaky(start, end):
        calls.append(start)
        if len(calls) % 7 == 0:
            raise ConnectionError("429 Too Many Requests")
        return read(start, end)

    bridge.list_burns = flaky
    for _ in range(100):
        try:
            if await index.refresh(bridge):
                break
        except ConnectionError:
            pass
    assert index.progress()["complete"]
    assert len(calls) < 130


async def test_reads_only_what_is_new_and_what_a_reorg_could_replace(bridge):
    index = await ready(bridge)
    bridge.log_calls.clear()
    bridge.evm_client.web3.eth.block_number = 600
    await open_transfers(index, bridge)
    assert bridge.log_calls == [(501 - EVM_OVERLAP, 600)]


async def test_forgets_a_burn_that_a_reorg_removed_only_once_it_cannot_come_back(bridge):
    bridge.burns = [burn(1, block=100), burn(2, block=495, name="b2")]
    index = await ready(bridge)
    bridge.burns = bridge.burns[:1]
    bridge.evm_client.web3.eth.block_number = 510
    assert await open_transfers(index, bridge) == [("burn", 1, True), ("burn", 2, True)]
    bridge.evm_client.web3.eth.block_number = 495 + EVM_OVERLAP
    assert len(await open_transfers(index, bridge)) == 2
    bridge.evm_client.web3.eth.block_number += 2
    await open_transfers(index, bridge)
    assert await open_transfers(index, bridge) == [("burn", 1, True)]


async def test_a_burn_that_moved_to_another_block_stays(bridge):
    bridge.burns = [burn(1, block=495)]
    index = await ready(bridge)
    for block, head in ((None, 500), (505, 510), (505, 700), (505, 900)):
        bridge.burns = [burn(1, block=block)] if block else []
        bridge.evm_client.web3.eth.block_number = head
        assert await open_transfers(index, bridge) == [("burn", 1, True)]


@pytest.mark.parametrize("behind", [1, 20, 300])
async def test_a_node_that_lags_takes_nothing_away(bridge, behind, monkeypatch):
    bridge.burns = [burn(1, block=490)]
    index = await ready(bridge)
    bridge.log_calls.clear()
    bridge.burns, bridge.evm_client.web3.eth.block_number = [], 500 - behind
    assert await open_transfers(index, bridge) == [("burn", 1, True)]
    assert bridge.log_calls == []
    # But not for long: it would miss what was burned since.
    monkeypatch.setattr(index_module, "MAX_LAG_SECONDS", -1.0)
    with pytest.raises(IndexNotReadyError, match="behind the chain"):
        await index.refresh(bridge)


async def test_tells_whether_a_number_was_used_twice(bridge):
    bridge.locks = [lock(1, name="01"), lock(1, sender=OTHER_NIMIQ, name="02"), lock(2, name="03")]
    bridge.burns = [burn(1, name="11"), burn(2, name="12"), burn(2, name="13")]
    index = await ready(bridge)
    assert index.rivals("lock", USER_EVM, 1, "01" * 32)
    assert not index.rivals("lock", USER_EVM, 2, "03" * 32)
    assert not index.rivals("burn", USER_NIMIQ, 1, "11" * 32)
    assert index.rivals("burn", USER_NIMIQ.replace(" ", ""), 2, "12" * 32)


async def test_marks_those_that_take_the_next_number(bridge):
    bridge.locks = [lock(1, name="01"), lock(2, name="02")]
    index = await ready(bridge)
    found = await index.open_transfers(bridge, USER_NIMIQ, USER_EVM)
    assert [t["next"] for t in found] == [True, False]


async def test_continues_from_its_file(bridge, tmp_path):
    path = tmp_path / "data" / "index.json"
    bridge.burns = [burn()]
    await ready(bridge, path)
    bridge.log_calls.clear()
    restarted = await ready(bridge, path)
    assert bridge.log_calls == [(501 - EVM_OVERLAP, 500)]
    assert await open_transfers(restarted, bridge) == [("burn", 1, True)]


@pytest.mark.parametrize("content", ["", "{", "[]", '{"scope": "scope"}', '{"scope": "other"}'])
async def test_starts_over_from_a_file_it_cannot_use(bridge, tmp_path, content):
    path = tmp_path / "index.json"
    path.write_text(content)
    bridge.burns = [burn()]
    assert await open_transfers(await ready(bridge, path), bridge) == [("burn", 1, True)]


async def test_pages_through_the_locks_once(bridge, monkeypatch):
    monkeypatch.setattr(index_module, "LOCK_PAGE", 2)
    bridge.locks = [lock(n, block=200 * n, name=f"{n:02x}") for n in range(1, 8)]
    index = await ready(bridge)
    assert len(await open_transfers(index, bridge)) == 7
    bridge.lock_pages = 0
    bridge.locks.append(lock(8, block=1600, name="08"))
    assert len(await open_transfers(index, bridge)) == 8
    assert bridge.lock_pages == 2


async def test_progress(bridge):
    index = TransferIndex("scope")
    assert index.progress() == {"complete": False, "percent": 0}
    await index.refresh(bridge)
    assert index.progress() == {"complete": True, "percent": 100}


def accepts(index) -> bool:
    """Whether a request would be let through to wait for the last blocks."""
    try:
        index.require_caught_up()
    except IndexNotReadyError:
        return False
    return True


async def test_a_new_block_does_not_make_it_incomplete(bridge):
    index, read, seen = await ready(bridge), bridge.list_burns, []

    def watched(start, end):
        seen.append((index.progress(), accepts(index)))
        return read(start, end)

    bridge.list_burns = watched
    bridge.evm_client.web3.eth.block_number = 501
    assert await index.refresh(bridge)
    assert seen == [({"complete": True, "percent": 100}, True)]


async def test_a_failed_look_at_new_blocks_does_not_make_it_incomplete(bridge):
    index = await ready(bridge)
    bridge.evm_client.web3.eth.block_number = 501
    bridge.error = ConnectionError("429 Too Many Requests")
    with pytest.raises(ConnectionError):
        await index.refresh(bridge)
    assert index.progress() == {"complete": True, "percent": 100}
    assert accepts(index)


@pytest.mark.parametrize("missing, complete", [(MAX_BEHIND, True), (MAX_BEHIND + 1, False)])
async def test_is_complete_exactly_when_it_lets_requests_through(bridge, missing, complete):
    # Long enough for the missing blocks to be less than one percent.
    head = 3_000 * BURN_CHUNK
    index = TransferIndex("scope")
    bridge.evm_client.web3.eth.block_number = head - missing - 1
    while not await index.refresh(bridge):
        assert index.progress()["complete"] is accepts(index)
        assert index.progress()["complete"] or index.progress()["percent"] <= 99
    bridge.evm_client.web3.eth.block_number = head
    bridge.error = ConnectionError("429 Too Many Requests")
    with pytest.raises(ConnectionError):
        await index.refresh(bridge)
    assert accepts(index) is complete
    assert index.progress() == {"complete": complete, "percent": 100 if complete else 99}


async def test_is_not_complete_before_it_knows_the_chain(bridge, tmp_path):
    path = tmp_path / "index.json"
    bridge.burns = [burn()]
    await ready(bridge, path)
    for index in (TransferIndex("scope"), TransferIndex("scope", path)):
        assert index.progress() == {"complete": False, "percent": 0}
        assert not accepts(index)
    # It knows how long the chain is, but could read nothing of it.
    index, bridge.error = TransferIndex("scope"), ConnectionError("429 Too Many Requests")
    with pytest.raises(ConnectionError):
        await index.refresh(bridge)
    assert index.progress() == {"complete": False, "percent": 0}
    assert not accepts(index)
