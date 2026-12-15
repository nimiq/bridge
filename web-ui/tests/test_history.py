"""Tests for the job records, and the unfinished transfers derived from them."""

import json

import pytest

from bridge_web.history import FAILED, RUNNING, SUCCEEDED, WAITING, History

from .conftest import OTHER_EVM, OWN_EVM, OWN_NIMIQ

SCOPE = {"network_id": "testnet", "evm_chain_id": 80002, "evm_bridge": "0xb", "nimiq_bridge": "NQ"}
HASH = "ab" * 32


def lock(id="a", status=FAILED, *, tx_hash=HASH, redeem=True, address=OWN_EVM, **fields):
    return {
        "id": id,
        "kind": "lock",
        "params": {"evm_address": address, "amount_luna": 1, "redeem": redeem},
        "scope": SCOPE,
        "sent_hash": tx_hash,
        "void": False,
        "status": status,
        "error": None,
        "started_at": 1.0,
        **fields,
    }


def mint(id="m", status=SUCCEEDED, tx_hash=HASH, **fields):
    fields = {"kind": "mint", "params": {"tx_hash": tx_hash}, **fields}
    return lock(id, status, tx_hash=None, **fields)


@pytest.fixture
def path(tmp_path):
    return tmp_path / "data" / "history.jsonl"


def pending_ids(history, scope=SCOPE):
    return [record["id"] for record in history.pending(scope)]


@pytest.mark.parametrize(
    "record, unfinished",
    [
        (lock(status=FAILED), True),
        (lock(status=WAITING), True),
        (lock(status=SUCCEEDED, redeem=False), True),
        (lock(status=SUCCEEDED), False),
        (lock(status=RUNNING), False),
        (lock(tx_hash=None), False),
        (lock(void=True), False),
    ],
)
def test_which_transfers_are_unfinished(record, unfinished):
    history = History()
    history.save(record)
    assert bool(history.pending(SCOPE)) is unfinished


def test_a_successful_mint_settles_the_lock():
    history = History()
    history.save(lock())
    history.save(mint("m1", FAILED))
    assert pending_ids(history) == ["a"]
    history.save(mint("m2", SUCCEEDED))
    assert pending_ids(history) == []


def test_a_mint_that_finds_the_lock_failed_settles_it_too():
    history = History()
    history.save(lock())
    history.save(mint(status=FAILED, void=True))
    assert pending_ids(history) == []


def test_a_release_settles_a_burn_whatever_the_prefix():
    history = History()
    burn = {"nimiq_address": OWN_NIMIQ, "amount_luna": 1, "redeem": True}
    history.save(lock(kind="burn", params=burn, tx_hash="0x" + HASH))
    history.save(mint(kind="release"))
    assert pending_ids(history) == []


def test_another_bridge_has_its_own_nonces():
    history = History()
    history.save(lock())
    other = {**SCOPE, "evm_bridge": "0xc"}
    assert history.pending(other) == []
    assert history.blocking("lock", lock()["params"], other) is None
    assert history.blocking("lock", lock()["params"], SCOPE)["id"] == "a"


def test_only_the_same_destination_is_blocked():
    history = History()
    history.save(lock())
    assert history.blocking("lock", {"evm_address": OWN_EVM.lower()}, SCOPE)
    assert history.blocking("lock", {"evm_address": OTHER_EVM}, SCOPE) is None
    assert history.blocking("mint", {"tx_hash": HASH}, SCOPE) is None


def test_records_survive_a_restart(path):
    history = History(path)
    history.save(lock(status=RUNNING))
    history.save(lock(status=WAITING))

    reopened = History(path)
    assert [r["status"] for r in reopened.recent(10)] == [WAITING]
    assert pending_ids(reopened) == ["a"]


def test_a_transfer_the_server_died_during_is_unfinished(path):
    History(path).save(lock(status=RUNNING))

    [record] = History(path).pending(SCOPE)
    assert record["status"] == FAILED and "server stopped" in record["error"]


def test_a_dismissal_survives_a_restart(path):
    history = History(path)
    history.save(lock())
    assert history.dismiss("0x" + HASH.upper(), SCOPE) is True
    assert pending_ids(history) == pending_ids(History(path)) == []


def test_only_an_unfinished_transfer_can_be_dismissed():
    assert History().dismiss(HASH, SCOPE) is False


def test_a_half_written_line_is_skipped(path):
    History(path).save(lock())
    with path.open("a") as file:
        file.write(json.dumps(lock("b"))[:40])
    assert pending_ids(History(path)) == ["a"]


def test_a_write_error_does_not_stop_the_transfer(tmp_path):
    blocked = tmp_path / "file"
    blocked.write_text("")
    history = History(blocked / "history.jsonl")
    history.save(lock())
    assert pending_ids(history) == ["a"]
