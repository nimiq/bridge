"""Tests for the invariant checker itself — no chains, no docker.

The sweep is the harness's oracle: if it is wrong it either cries wolf or, far
worse, stays silent through a real violation. Both directions are asserted
here against hand-built chain states, including the in-flight states that the
D-class scenarios will produce.
"""

import hashlib
from types import SimpleNamespace

import pytest

from bridge_tool.address import bytes_to_nimiq_address, nimiq_address_to_bytes
from bridge_tool.bridge_tx_builder import sender_data
from bridge_tool.burn_tree import (
    Burn,
    ForwardedRecord,
    OracleRing,
    RecordTree,
    compute_root,
    record_leaf,
)

from harness import invariants
from harness.configgen import Addresses

pytestmark = pytest.mark.unit

SEED = invariants.BRIDGE_CREATION_SEED_LUNA
CHAIN_ID = 80002
HASH_COUNT = 4
BRIDGE = bytes_to_nimiq_address(bytes(20))
OTHER_BRIDGE = bytes_to_nimiq_address(bytes([9] * 20))
EVM_BRIDGE = bytes([0x22] * 20)
ALICE = bytes(range(20))
BOB = bytes(range(20, 40))
CAROL_EVM = bytes([0xCA] * 20)
DAVE_EVM = bytes([0xDA] * 20)

ADDRESSES = Addresses(
    nimiq_oracle="NQ07 ORACLE",
    nimiq_bridge=BRIDGE,
    evm_oracle="0x" + "11" * 20,
    evm_bridge="0x" + EVM_BRIDGE.hex(),
)


def nq(target: bytes) -> str:
    return bytes_to_nimiq_address(target)


def lock(
    value, destination=CAROL_EVM, nonce=1, chain_id=CHAIN_ID, evm_bridge=EVM_BRIDGE
):
    """A lock of `value` luna, its recipient data naming a mint."""
    data = (
        nonce.to_bytes(8, "big")
        + destination
        + chain_id.to_bytes(8, "big")
        + evm_bridge
    )
    tx_hash = hashlib.sha256(data + value.to_bytes(8, "big")).hexdigest()
    return SimpleNamespace(
        hash=tx_hash,
        block_number=300,
        value=value,
        fee=0,
        recipient=BRIDGE,
        sender="NQ07 USER",
        is_creation=False,
        recipient_data=data,
    )


def leaf(lock_tx) -> bytes:
    return hashlib.sha256(bytes.fromhex(lock_tx.hash)).digest()


def mint(lock_tx, amount=None, destination=None, nonce=None, leaf_of=None):
    """The `Minted` log of `lock_tx`, with any field overridden."""
    data = lock_tx.recipient_data
    return SimpleNamespace(
        args=SimpleNamespace(
            destination="0x" + (destination or data[8:28]).hex(),
            nonce=nonce if nonce is not None else int.from_bytes(data[:8], "big"),
            leaf=leaf(leaf_of or lock_tx),
            amount=amount if amount is not None else lock_tx.value,
        )
    )


def burn(
    target, nonce, luna, nimiq_bridge=BRIDGE, chain_id=CHAIN_ID, source=EVM_BRIDGE
):
    """The record a `burn` forwards."""
    return (
        source
        + target
        + nonce.to_bytes(32, "big")
        + luna.to_bytes(32, "big")
        + chain_id.to_bytes(32, "big")
        + nimiq_address_to_bytes(nimiq_bridge)
    )


def release(record, fee=0, value=None, to=None, data=None):
    """A release proving `record`: its amount less `fee`, to its target, unless
    `value`, `to` or the sender `data` say otherwise."""
    parsed = Burn.parse(record)
    return SimpleNamespace(
        value=parsed.amount_luna - fee if value is None else value,
        fee=fee,
        recipient=nq(to or parsed.target),
        sender=BRIDGE,
        is_creation=False,
        sender_data=sender_data(record, [], 0, bytes(98)) if data is None else data,
    )


class FakeNimiq:
    """Bridge-account history, per-target nonces and the oracle, as the probes expose them.

    A release is a record, released whole to its target, or a `release(...)`. `written`
    defaults to what an honest relayer writes: one root over every record."""

    def __init__(self, locks=(), releases=(), nonces=None, balance=None, written=None):
        self._locks = list(locks)
        self._releases = [
            r if isinstance(r, SimpleNamespace) else release(r) for r in releases
        ]
        self._nonces = {nq(t).replace(" ", ""): n for t, n in (nonces or {}).items()}
        self._balance = (
            balance
            if balance is not None
            else SEED
            + sum(t.value for t in locks)
            - sum(r.value + r.fee for r in self._releases)
        )
        self.written = written
        self.slots = None

    def bridge_locks_and_releases(self, _address):
        return self._locks, self._releases

    def bridge_nonce(self, _bridge, target):
        return self._nonces.get(target.replace(" ", ""), 0)

    def balance(self, _address):
        return self._balance

    def lock_leaf(self, tx_hash, _block_number):
        return hashlib.sha256(bytes.fromhex(tx_hash)).digest()

    def oracle_hash_count(self, _address):
        return HASH_COUNT

    def oracle_writes(self, _address):
        return self.written

    def oracle_hashes(self, _address):
        if self.slots is not None:
            return self.slots
        return OracleRing(HASH_COUNT, self.written).slots


class FakeEvm:
    """Supply, `Minted` logs and forwarded records, in luna."""

    def __init__(self, records=(), mints=(), supply=None, blocks=None):
        """Each record in a block of its own, unless `blocks` names each one's."""
        blocks = range(len(records)) if blocks is None else blocks
        self.records = [
            ForwardedRecord(record=r, tx_hash=f"{k:064x}", block_number=b, log_index=k)
            for k, (r, b) in enumerate(zip(records, blocks, strict=True))
        ]
        self._mints = list(mints)
        burned = sum(
            int.from_bytes(r[72:104], "big") for r in records if r[:20] == EVM_BRIDGE
        )
        self._supply = (
            supply
            if supply is not None
            else sum(int(m.args.amount) for m in mints) - burned
        )

    def block_number(self):
        return 1000

    def chain_id(self):
        return CHAIN_ID

    def wnim_total_supply(self, _address, _block):
        return self._supply

    def mint_events(self, _address, _block):
        return self._mints

    def forwarded_records(self, _oracle, _from_block, _to_block):
        return self.records


def sweep(nimiq, evm):
    if nimiq.written is None:
        nimiq.written = [RecordTree(evm.records).root()] if evm.records else []
    return invariants.sweep(nimiq, evm, ADDRESSES)


def codes(result):
    return sorted(v.invariant for v in result.violations)


def details(result):
    return " | ".join(v.detail for v in result.violations)


def separate_blocks(records):
    return [
        ForwardedRecord(record=r, tx_hash=f"{k:064x}", block_number=k, log_index=0)
        for k, r in enumerate(records)
    ]


TEN = lock(10)
A1 = burn(ALICE, 1, 4)  # Alice's first burn


class TestQuiescentState:
    def test_empty_bridge_is_clean(self):
        result = sweep(FakeNimiq(), FakeEvm())
        assert result.violations == []
        assert not result.pending

    def test_completed_round_trip_is_clean(self):
        # Locked 10, minted 10, burned 4, released 4 to Alice at nonce 1.
        result = sweep(
            FakeNimiq(locks=[TEN], releases=[A1], nonces={ALICE: 1}),
            FakeEvm(records=[A1], mints=[mint(TEN)]),
        )
        assert result.violations == []
        assert not result.pending
        assert not result.lost

    def test_a_fee_paid_from_the_burned_amount_is_clean(self):
        # Burned 4; Alice gets 3 and the block producer 1, both out of custody.
        result = sweep(
            FakeNimiq(locks=[TEN], releases=[release(A1, fee=1)], nonces={ALICE: 1}),
            FakeEvm(records=[A1], mints=[mint(TEN)]),
        )
        assert result.violations == []
        assert not result.pending

    def test_records_others_forward_are_not_burns(self):
        # Anyone may forward; a record from another source burns nothing.
        junk = bytes([0x33] * 20) + A1[20:]
        result = sweep(
            FakeNimiq(locks=[TEN], releases=[A1], nonces={ALICE: 1}),
            FakeEvm(records=[junk, A1, b"\x44" * 64], mints=[mint(TEN)]),
        )
        assert result.violations == []
        assert not result.pending

    def test_roots_of_shorter_prefixes_and_rotations_are_clean(self):
        records = [burn(ALICE, k, 1) for k in range(1, 7)]
        tree = RecordTree(separate_blocks(records))
        written = [tree.root(k) for k in (1, 2, 2, 4, 5, 6)]  # one root written twice
        result = sweep(
            FakeNimiq(
                locks=[lock(6)],
                releases=records,
                nonces={ALICE: 6},
                written=written,
            ),
            FakeEvm(records=records, mints=[mint(lock(6))]),
        )
        assert result.violations == []


class TestInFlightIsNotAViolation:
    """The false positives that made the old equality check unusable."""

    def test_burn_awaiting_release_is_pending_not_a_violation(self):
        result = sweep(
            FakeNimiq(locks=[TEN], nonces={ALICE: 0}),
            FakeEvm(records=[burn(ALICE, 1, 4)], mints=[mint(TEN)]),
        )
        assert result.violations == []
        assert result.pending.burns_luna == 4

    def test_burn_no_root_covers_yet_is_pending_not_a_violation(self):
        result = sweep(
            FakeNimiq(locks=[TEN], nonces={ALICE: 0}, written=[]),
            FakeEvm(records=[burn(ALICE, 1, 4)], mints=[mint(TEN)]),
        )
        assert result.violations == []
        assert result.pending.burns_luna == 4

    def test_lock_awaiting_mint_is_pending_not_a_violation(self):
        result = sweep(FakeNimiq(locks=[TEN]), FakeEvm(mints=[]))
        assert result.violations == []
        assert result.pending.locks_luna == 10

    def test_holding_back_the_smaller_burn_is_clean(self):
        # The old sorted-prefix comparison demanded that the outstanding burn be
        # the largest, so this exact shape produced a bogus I2 violation.
        result = sweep(
            FakeNimiq(locks=[TEN], releases=[A1], nonces={ALICE: 1}),
            FakeEvm(records=[A1, burn(ALICE, 2, 3)], mints=[mint(TEN)]),
        )
        assert result.violations == []
        assert result.pending.burns_luna == 3

    def test_a_burn_naming_another_bridge_or_chain_is_not_pending_here(self):
        result = sweep(
            FakeNimiq(locks=[TEN]),
            FakeEvm(
                records=[
                    burn(ALICE, 1, 4, nimiq_bridge=OTHER_BRIDGE),
                    burn(BOB, 1, 2, chain_id=1),
                ],
                mints=[mint(TEN)],
            ),
        )
        assert result.violations == []
        assert not result.pending


class TestRealViolations:
    def test_unbacked_mint_is_caught(self):
        # Lock 5, mint 9: more than was ever locked, in total and against its lock.
        five = lock(5)
        result = sweep(FakeNimiq(locks=[five]), FakeEvm(mints=[mint(five, amount=9)]))
        assert codes(result) == ["I1", "I1"]
        assert "exceeds locked 5 by 4" in details(result)
        assert "of 5 luna" in details(result)

    def test_a_mint_naming_no_lock_is_caught_within_custody(self):
        # Locked 10, minted 3 against a leaf no lock has: well within custody, so
        # only pairing the mint with its lock shows it is unbacked.
        fabricated = lock(3, destination=DAVE_EVM)
        result = sweep(FakeNimiq(locks=[TEN]), FakeEvm(mints=[mint(fabricated)]))
        assert codes(result) == ["I1"]
        assert "no lock's" in result.violations[0].detail

    def test_a_mint_for_more_than_its_lock_is_caught(self):
        two, eight = lock(2), lock(8, destination=DAVE_EVM)
        result = sweep(
            FakeNimiq(locks=[two, eight]),
            FakeEvm(mints=[mint(two, amount=3)]),
        )
        assert codes(result) == ["I1"]

    def test_a_mint_crediting_another_destination_is_caught(self):
        result = sweep(
            FakeNimiq(locks=[TEN]),
            FakeEvm(mints=[mint(TEN, destination=DAVE_EVM)]),
        )
        assert codes(result) == ["I1"]
        assert "which names" in result.violations[0].detail

    def test_a_mint_of_a_lock_naming_another_bridge_is_caught(self):
        misbound = lock(10, evm_bridge=bytes([0x99] * 20))
        result = sweep(FakeNimiq(locks=[misbound]), FakeEvm(mints=[mint(misbound)]))
        assert codes(result) == ["I1"]

    def test_a_mint_of_a_lock_naming_another_chain_is_caught(self):
        misbound = lock(10, chain_id=137)
        result = sweep(FakeNimiq(locks=[misbound]), FakeEvm(mints=[mint(misbound)]))
        assert codes(result) == ["I1"]
        assert "names chain 137" in details(result)

    def test_a_mint_taking_another_nonce_than_its_lock_is_caught(self):
        # Two locks to one destination, each minted at the other's nonce.
        first, second = lock(5, nonce=1), lock(5, nonce=2)
        result = sweep(
            FakeNimiq(locks=[first, second]),
            FakeEvm(mints=[mint(first, nonce=2), mint(second, nonce=1)]),
        )
        assert codes(result) == ["I1", "I1"]
        assert "at nonce 2 pays lock" in details(result)

    def test_a_lock_minted_twice_is_caught(self):
        five, other = lock(5), lock(5, nonce=2)
        result = sweep(
            FakeNimiq(locks=[five, other]),
            FakeEvm(mints=[mint(five), mint(five, nonce=2)]),
        )
        assert "I3" in codes(result)

    def test_mint_nonces_out_of_sequence_are_caught(self):
        second = lock(5, nonce=2)
        result = sweep(FakeNimiq(locks=[second]), FakeEvm(mints=[mint(second)]))
        assert codes(result) == ["I3"]

    def test_over_release_is_caught(self):
        # Burned 4, released 7: more than was ever burned, in total and against its burn.
        result = sweep(
            FakeNimiq(locks=[TEN], releases=[release(A1, value=7)], nonces={ALICE: 1}),
            FakeEvm(records=[A1], mints=[mint(TEN)]),
        )
        assert codes(result) == ["I2", "I2"]
        assert "exceeds burned 4 by 3" in details(result)
        assert "release of 7 luna" in details(result)

    def test_supply_drifting_from_mint_and_burn_logs_is_caught(self):
        result = sweep(FakeNimiq(locks=[TEN]), FakeEvm(mints=[mint(TEN)], supply=8))
        assert "I1" in codes(result)

    def test_release_of_a_burn_never_made_is_caught(self):
        result = sweep(
            FakeNimiq(locks=[TEN], releases=[A1], nonces={ALICE: 1}),
            FakeEvm(records=[], mints=[mint(TEN)]),
        )
        assert codes(result) == ["I2", "I2"]  # and paid 4 of 0
        assert "with no burn behind it" in details(result)

    def test_release_of_a_burn_naming_another_bridge_is_caught(self):
        elsewhere = burn(ALICE, 1, 4, nimiq_bridge=OTHER_BRIDGE)
        result = sweep(
            FakeNimiq(locks=[TEN], releases=[elsewhere], nonces={ALICE: 1}),
            FakeEvm(records=[elsewhere], mints=[mint(TEN)]),
        )
        assert codes(result) == ["I2", "I2"]  # and paid 4 of 0
        assert "with no burn behind it" in details(result)

    def test_a_release_carrying_no_record_is_caught(self):
        garbled = release(A1, data=bytes([0x05, 0xAB]))
        result = sweep(
            FakeNimiq(locks=[TEN], releases=[garbled], nonces={ALICE: 1}),
            FakeEvm(records=[A1], mints=[mint(TEN)]),
        )
        assert "proves no burn record" in details(result)

    def test_release_paying_other_than_its_burn_is_caught(self):
        # Totals match and counts match; only the amounts are swapped. Alice's
        # burn was 3, but she was paid 5, and Bob 3 for his burn of 5.
        alice, bob = burn(ALICE, 1, 3), burn(BOB, 1, 5)
        result = sweep(
            FakeNimiq(
                locks=[TEN],
                releases=[release(alice, value=5), release(bob, value=3)],
                nonces={ALICE: 1, BOB: 1},
            ),
            FakeEvm(records=[alice, bob], mints=[mint(TEN)]),
        )
        assert codes(result) == ["I2", "I2"]

    def test_release_to_another_target_is_caught(self):
        result = sweep(
            FakeNimiq(locks=[TEN], releases=[release(A1, to=BOB)], nonces={BOB: 1}),
            FakeEvm(records=[A1], mints=[mint(TEN)]),
        )
        assert codes(result) == ["I2"]
        assert f"to {nq(BOB)} proves a burn of 4 luna to {nq(ALICE)}" in details(result)

    def test_double_release_of_one_burn_is_caught(self):
        result = sweep(
            FakeNimiq(locks=[TEN], releases=[A1, A1], nonces={ALICE: 1}),
            FakeEvm(records=[A1], mints=[mint(TEN)]),
        )
        assert codes(result) == ["I2", "I3"]  # and paid 8 of 4
        assert "released nonces [1, 1] but its bridge nonce is 1" in details(result)

    def test_both_burns_of_one_nonce_released_is_caught(self):
        dust = burn(ALICE, 1, 1)
        result = sweep(
            FakeNimiq(locks=[TEN], releases=[dust, A1], nonces={ALICE: 2}),
            FakeEvm(records=[dust, A1], mints=[mint(TEN)]),
        )
        assert codes(result) == ["I3"]

    def test_a_release_out_of_nonce_order_is_caught(self):
        second = burn(ALICE, 2, 3)
        result = sweep(
            FakeNimiq(locks=[TEN], releases=[second], nonces={ALICE: 1}),
            FakeEvm(records=[A1, second], mints=[mint(TEN)]),
        )
        assert codes(result) == ["I3"]
        assert "released nonces [2] but its bridge nonce is 1" in details(result)

    def test_a_record_from_the_bridge_that_is_no_burn_is_caught(self):
        result = sweep(
            FakeNimiq(locks=[TEN]),
            FakeEvm(records=[EVM_BRIDGE + bytes(10)], mints=[mint(TEN)]),
        )
        assert codes(result) == ["I2"]
        assert "record 0 from the bridge is not a burn" in details(result)

    def test_non_sequential_burn_nonces_are_caught(self):
        result = sweep(
            FakeNimiq(locks=[TEN], nonces={ALICE: 0}),
            FakeEvm(records=[burn(ALICE, 1, 2), burn(ALICE, 3, 2)], mints=[mint(TEN)]),
        )
        assert "I3" in codes(result)

    def test_custody_drift_is_caught(self):
        result = sweep(
            FakeNimiq(locks=[TEN], balance=SEED + 9),
            FakeEvm(mints=[mint(TEN)]),
        )
        assert "I4" in codes(result)


class TestTheOracleRing:
    def test_a_root_no_record_prefix_produces_is_caught(self):
        # The compromised owner of Y-14: a written value no records explain.
        forged = hashlib.sha256(b"forged").digest()
        result = sweep(
            FakeNimiq(locks=[TEN], nonces={ALICE: 0}, written=[forged]),
            FakeEvm(records=[burn(ALICE, 1, 4)], mints=[mint(TEN)]),
        )
        assert codes(result) == ["I2"]
        assert "the root of no prefix" in result.violations[0].detail

    def test_a_root_over_part_of_a_block_is_caught(self):
        # A relayer stores a block's records at once, so it never writes this root.
        nimiq = FakeNimiq(locks=[TEN], nonces={ALICE: 0})
        evm = FakeEvm(
            records=[burn(ALICE, 1, 4), burn(ALICE, 2, 4)],
            mints=[mint(TEN)],
            blocks=[5, 5],
        )
        nimiq.written = [RecordTree(evm.records).root(1)]
        result = sweep(nimiq, evm)
        assert codes(result) == ["I2"]
        assert "the root of no prefix of whole blocks" in result.violations[0].detail

    def test_slots_that_do_not_replay_from_the_writes_are_caught(self):
        nimiq = FakeNimiq(locks=[TEN], nonces={ALICE: 0})
        evm = FakeEvm(records=[burn(ALICE, 1, 4)], mints=[mint(TEN)])
        nimiq.written = [RecordTree(evm.records).root()]
        nimiq.slots = [hashlib.sha256(b"rewritten").digest()] + [bytes(32)] * 3
        assert codes(sweep(nimiq, evm)) == ["I2"]

    def test_a_release_no_root_covers_is_caught(self):
        records = [burn(BOB, 1, 2), burn(ALICE, 1, 4)]
        tree = RecordTree(
            [
                ForwardedRecord(
                    record=r, tx_hash=f"{k:064x}", block_number=k, log_index=0
                )
                for k, r in enumerate(records)
            ]
        )
        result = sweep(
            FakeNimiq(
                locks=[TEN],
                releases=[A1],
                nonces={ALICE: 1},
                written=[tree.root(1)],  # covers Bob's burn only
            ),
            FakeEvm(records=records, mints=[mint(TEN)]),
        )
        assert codes(result) == ["I2"]
        assert "no oracle root covers" in result.violations[0].detail

    def test_a_release_under_a_forged_root_flags_only_i2(self):
        # Y-14: the owner writes the root of a burn nobody made and releases it.
        result = sweep(
            FakeNimiq(
                locks=[TEN],
                releases=[A1],
                nonces={ALICE: 1},
                written=[record_leaf(A1)],
            ),
            FakeEvm(mints=[mint(TEN)]),
        )
        assert set(codes(result)) == {"I2"}
        assert "with no burn behind it" in details(result)

    def test_releases_under_a_reordered_root_flag_only_the_root(self):
        # R-04: a relayer commits two burns in the reverse of the chain's order.
        second = burn(ALICE, 2, 3)
        evm = FakeEvm(records=[A1, second], mints=[mint(TEN)])
        reordered = compute_root([record_leaf(second), record_leaf(A1)])
        result = sweep(
            FakeNimiq(
                locks=[TEN],
                releases=[A1, second],
                nonces={ALICE: 2},
                written=[reordered, RecordTree(evm.records).root()],
            ),
            evm,
        )
        assert codes(result) == ["I2"]
        assert "oracle index 0" in details(result)


class TestCollidingNonces:
    """Y-25: dust takes a redeemer's next nonce; the redeemer releases their own."""

    @pytest.mark.parametrize("dust_first", [True, False])
    def test_a_dust_burn_at_the_victims_nonce_is_lost(self, dust_first):
        dust = burn(ALICE, 1, 1)
        records = [dust, A1] if dust_first else [A1, dust]
        result = sweep(
            FakeNimiq(locks=[TEN], releases=[A1], nonces={ALICE: 1}),
            FakeEvm(records=records, mints=[mint(TEN)]),
        )
        assert result.violations == []
        assert not result.pending
        assert result.lost.burns_luna == 1

    def test_a_dust_burn_is_pending_until_the_victim_releases(self):
        dust = burn(ALICE, 1, 1)
        result = sweep(
            FakeNimiq(locks=[TEN], nonces={ALICE: 0}),
            FakeEvm(records=[dust, A1], mints=[mint(TEN)]),
        )
        assert result.violations == []
        assert result.pending.burns_luna == 5
        assert not result.lost

    def test_an_identical_burn_at_the_victims_nonce_is_lost(self):
        result = sweep(
            FakeNimiq(locks=[TEN], releases=[A1], nonces={ALICE: 1}),
            FakeEvm(records=[A1, A1], mints=[mint(TEN)]),
        )
        assert result.violations == []
        assert result.lost.burns_luna == 4

    def test_a_dust_lock_at_the_victims_nonce_is_lost(self):
        dust = lock(1)
        result = sweep(FakeNimiq(locks=[dust, TEN]), FakeEvm(mints=[mint(TEN)]))
        assert result.violations == []
        assert not result.pending
        assert result.lost.locks == {dust.hash: 1}


class TestPendingAndLost:
    def test_a_lock_naming_another_chain_or_bridge_is_lost(self):
        chain, bridge = lock(3, chain_id=137), lock(4, evm_bridge=bytes([0x99] * 20))
        result = sweep(FakeNimiq(locks=[chain, bridge]), FakeEvm())
        assert result.violations == []
        assert not result.pending
        assert result.lost.locks == {chain.hash: 3, bridge.hash: 4}

    def test_a_lock_without_recipient_data_is_lost(self):
        donation = SimpleNamespace(**{**vars(lock(3)), "recipient_data": b""})
        result = sweep(FakeNimiq(locks=[donation]), FakeEvm())
        assert result.violations == []
        assert result.lost.locks == {donation.hash: 3}

    def test_a_lock_above_its_destinations_nonce_is_pending(self):
        second = lock(5, nonce=2)
        result = sweep(FakeNimiq(locks=[TEN, second]), FakeEvm(mints=[mint(TEN)]))
        assert result.violations == []
        assert result.pending.locks == {second.hash: 5}

    def test_a_new_strand_shows_though_an_old_one_lands(self):
        # As much value in flight before as after, but not the same transfer.
        old, new = lock(5, nonce=1), lock(5, nonce=2)
        before = sweep(FakeNimiq(locks=[old]), FakeEvm()).pending
        after = sweep(FakeNimiq(locks=[old, new]), FakeEvm(mints=[mint(old)])).pending
        assert before.locks_luna == after.locks_luna
        assert (after - before).locks == {new.hash: 5}
