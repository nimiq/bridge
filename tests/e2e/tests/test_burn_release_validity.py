"""K2 and Y-10: a release succeeds or is invalid, and its proof grows but never expires.

A release that would fail makes its block invalid, so the mempool drops it and nobody
pays for it. Were failures included and charged, a target could sign many releases of
one burn and drain the bridge through their fees (K2). Two cases:

  * **Two releases for one nonce**, with different fees. One lands; the bridge pays its
    amount once, and the other release, re-signed after, is refused for its nonce.
  * **A release against an overwritten slot.** Its path ends in a value the slot no
    longer holds; it is refused, and a fresh proof releases the burn.

**Y-10 (D-09).** Each write turns the slot into a Merkle node over its old value, so a
proof through an old index stays valid once extended by every value written to the slot
since, one node per rotation. The burn releases through an index the window left long
ago.

The module deploys a two-slot oracle (`ORACLE_HASH_COUNT`), and forces writes by
forwarding junk through the EVM oracle, which anyone may do.
"""

import pytest

from harness import oracle_chain, tamper, waits

NIM = 100_000  # luna per NIM

ORACLE_HASH_COUNT = 2  # picked up by the bridge_instance fixture


def rotate(nimiq, evm, addresses, writes: int) -> None:
    """Force `writes` more oracle writes, one forwarded record at a time."""
    for k in range(writes):
        latest = nimiq.oracle_latest_index(addresses.nimiq_oracle)
        tamper.forward(evm.w3, addresses.evm_oracle, f"rotation {k}".encode())
        waits.poll_until(
            lambda: nimiq.oracle_latest_index(addresses.nimiq_oracle) > latest,
            timeout=180,
            desc=f"oracle write {k + 1} of {writes}",
        )


@pytest.mark.usefixtures("bridge_instance")
class TestReleaseValidity:
    @pytest.mark.adversarial
    def test_k2_two_releases_for_one_nonce_pay_once(
        self, e2e_stack, bridge_instance, user
    ):
        addresses = bridge_instance["addresses"]
        nimiq = e2e_stack["nimiq"]
        evm = e2e_stack["evm"]
        burn_nim, fees = 4, (1_000, 2_000)

        user.mint(burn_nim)
        burn_tx = user.burn_without_release(burn_nim)
        oracle_chain.wait_for_covering_root(nimiq, evm, addresses, burn_tx)
        proof = oracle_chain.proof_for(nimiq, evm, addresses, burn_tx)
        bridge_before, nim_before, nonce_before = oracle_chain.release_state(
            nimiq, addresses.nimiq_bridge, user.nimiq_address
        )

        args = (addresses.nimiq_bridge, proof.record, proof.path, proof.oracle_index)

        def release(fee):
            return tamper.release(nimiq, *args, user.nimiq_key, fee=fee)

        sent = [release(fee) for fee in fees]
        waits.poll_until(
            lambda: any(tamper.included(nimiq, s) for s in sent),
            timeout=60,
            desc="one of the two releases to land",
        )
        landed = [tamper.included(nimiq, s) for s in sent]
        winner, loser = (0, 1) if landed[0] else (1, 0)
        tamper.assert_dropped(nimiq, sent[loser])
        # Re-signed once the nonce is spent, the other release is refused outright.
        assert tamper.WRONG_NONCE in tamper.refusal(*args, fee=fees[loser])
        tamper.assert_dropped(nimiq, release(fees[loser]))

        bridge, nim, nonce = oracle_chain.release_state(
            nimiq, addresses.nimiq_bridge, user.nimiq_address
        )
        assert nonce == nonce_before + 1
        assert (
            bridge_before - bridge == burn_nim * NIM
        ), "the bridge paid other than once"
        assert nim - nim_before == burn_nim * NIM - fees[winner]

    @pytest.mark.adversarial
    def test_k2_a_release_against_an_overwritten_slot_debits_nothing(
        self, e2e_stack, bridge_instance, user
    ):
        addresses = bridge_instance["addresses"]
        nimiq = e2e_stack["nimiq"]
        evm = e2e_stack["evm"]
        burn_nim = 3

        user.mint(burn_nim)
        burn_tx = user.burn_without_release(burn_nim)
        index = oracle_chain.wait_for_covering_root(nimiq, evm, addresses, burn_tx)
        stale = oracle_chain.proof_for(nimiq, evm, addresses, burn_tx, index)

        rotate(nimiq, evm, addresses, ORACLE_HASH_COUNT)
        ring = oracle_chain.oracle_ring(nimiq, addresses)
        assert (
            ring.latest_index >= index + ORACLE_HASH_COUNT
        ), "the slot was not rewritten"

        before = oracle_chain.release_state(
            nimiq, addresses.nimiq_bridge, user.nimiq_address
        )
        args = (addresses.nimiq_bridge, stale.record, stale.path, index)
        assert tamper.WRONG_PATH in tamper.refusal(*args)
        tamper.assert_dropped(nimiq, tamper.release(nimiq, *args, user.nimiq_key))
        assert (
            oracle_chain.release_state(
                nimiq, addresses.nimiq_bridge, user.nimiq_address
            )
            == before
        )

        user.release(burn_tx)  # against the newest root
        bridge, nim, nonce = oracle_chain.release_state(
            nimiq, addresses.nimiq_bridge, user.nimiq_address
        )
        assert (before[0] - bridge, nim - before[1], nonce) == (
            burn_nim * NIM,
            burn_nim * NIM,
            before[2] + 1,
        )

    @pytest.mark.recovery
    def test_y10_a_proof_grows_with_its_slot_and_never_expires(
        self, e2e_stack, bridge_instance, user
    ):
        addresses = bridge_instance["addresses"]
        nimiq = e2e_stack["nimiq"]
        evm = e2e_stack["evm"]
        burn_nim = 2

        user.mint(burn_nim)
        burn_tx = user.burn_without_release(burn_nim)
        index = oracle_chain.wait_for_covering_root(nimiq, evm, addresses, burn_tx)
        fresh = oracle_chain.proof_for(nimiq, evm, addresses, burn_tx, index)

        # Two rotations: the slot is written twice more, and the window moves past.
        rotate(nimiq, evm, addresses, 2 * ORACLE_HASH_COUNT)
        assert nimiq.oracle_earliest_index(addresses.nimiq_oracle) > index

        grown = oracle_chain.proof_for(nimiq, evm, addresses, burn_tx, index)
        assert grown.path[: len(fresh.path)] == fresh.path
        assert len(grown.path) == len(fresh.path) + 2, "one node per rotation"

        before = oracle_chain.release_state(
            nimiq, addresses.nimiq_bridge, user.nimiq_address
        )
        release = tamper.release(
            nimiq,
            addresses.nimiq_bridge,
            grown.record,
            grown.path,
            index,
            user.nimiq_key,
        )
        tamper.wait_included(nimiq, release)
        bridge, nim, nonce = oracle_chain.release_state(
            nimiq, addresses.nimiq_bridge, user.nimiq_address
        )
        assert (before[0] - bridge, nim - before[1], nonce) == (
            burn_nim * NIM,
            burn_nim * NIM,
            before[2] + 1,
        )
