"""Y-07, Y-09, Y-16: the burn direction degrades safely, and never mis-pays.

Y-07 SIGKILLs the relayer at the two points of a transfer a test can control: right
after it stores the burn's record, and before it ever sees it. The transfer must
complete exactly once after restart (D-03, I3). `/root` counts only published records,
so the relayer's own "Stored forwarded records" line is the kill signal; the kill then
lands inside the store, publish, cursor-persist cycle. Exactly-once is asserted from
chain state: every value written to the Nimiq oracle must be the root of a strictly
longer record prefix, so a root published twice would show as a repeat.

Y-09 releases before any oracle root covers the burn (D-08). With the relayer stopped
the self-relay finds no covering root and fails cleanly with nothing changed; the
retry after the root lands succeeds.

Y-16 restarts the relayer thousands of blocks behind the tip (D-04). Burns spread over a
gap wider than two `eth_getLogs` chunks must be backfilled in bounded, contiguous
chunks from the persisted cursor: the far-behind warning raised, every record published
exactly once, no jump to the tip. The burns carry consecutive nonces to one target, as
a wallet that counts burns in flight sends them.
"""

import pytest

from harness import oracle_chain, relayer_logs, reorg, stack, tamper, waits
from harness.probes import RelayerProbe

pytestmark = pytest.mark.recovery

NIM = 100_000  # luna per NIM
MAX_BLOCK_RANGE = 1_000  # the relayer's eth_getLogs chunk (contracts/mod.rs)


def restart_relayer() -> RelayerProbe:
    stack.start_relayer()
    relayer = RelayerProbe()
    waits.wait_for_relayer_root(relayer)
    return relayer


def assert_released_once(nimiq, evm, addresses, user, before, amount_nim):
    _, nim, nonce = oracle_chain.release_state(
        nimiq, addresses.nimiq_bridge, user.nimiq_address
    )
    assert nim - before[1] == amount_nim * NIM
    assert nonce == before[2] + 1
    assert RelayerProbe().root()["record_count"] == len(
        oracle_chain.forwarded_records(evm, addresses)
    ), "the relayer re-published or dropped records"
    oracle_chain.assert_each_record_relayed_exactly_once(nimiq, evm, addresses)


@pytest.mark.usefixtures("bridge_instance")
class TestBurnRecovery:
    def test_y07_relayer_killed_after_storing_the_burn(
        self, e2e_stack, bridge_instance, user
    ):
        """D-03: SIGKILL after the record is stored, before the oracle update and the
        cursor persist are through. The restart must finish the relay without
        publishing the root twice."""
        addresses = bridge_instance["addresses"]
        evm = e2e_stack["evm"]
        nimiq = e2e_stack["nimiq"]
        burn_nim = 5

        user.mint(burn_nim)
        burn_tx = user.burn_without_release(burn_nim)
        burn_block = evm.w3.eth.get_transaction_receipt(burn_tx)["blockNumber"]

        waits.poll_until(
            lambda: relayer_logs.stored_in(stack.logs("relayer", tail=100), burn_block),
            timeout=120,
            interval=0.2,
            desc="the relayer to store the burn's record",
        )
        stack.kill_relayer()
        before = oracle_chain.release_state(
            nimiq, addresses.nimiq_bridge, user.nimiq_address
        )

        restart_relayer()
        # Whether the update landed before the kill or died with it, a root covering
        # the burn must end up on chain, once.
        oracle_chain.wait_for_covering_root(nimiq, evm, addresses, burn_tx)

        user.release(burn_tx)
        assert_released_once(nimiq, evm, addresses, user, before, burn_nim)

    def test_y07_relayer_killed_before_seeing_the_burn(
        self, e2e_stack, bridge_instance, user
    ):
        """D-03/D-04: the burn lands while the relayer is dead. The restart must
        resume from the persisted cursor and backfill it, not jump to the tip."""
        addresses = bridge_instance["addresses"]
        evm = e2e_stack["evm"]
        nimiq = e2e_stack["nimiq"]
        burn_nim = 4

        user.mint(burn_nim)  # needs the relayer, so mint before the kill
        stack.kill_relayer()
        burn_tx = user.burn_without_release(burn_nim)
        before = oracle_chain.release_state(
            nimiq, addresses.nimiq_bridge, user.nimiq_address
        )

        restart_relayer()
        # Only a cursor-resumed backfill covers it: the burn predates the restart's tip.
        oracle_chain.wait_for_covering_root(nimiq, evm, addresses, burn_tx)

        user.release(burn_tx)
        assert_released_once(nimiq, evm, addresses, user, before, burn_nim)

    def test_y09_release_before_the_root_lands_then_retry(
        self, e2e_stack, bridge_instance, user
    ):
        """D-08: releasing too early must change nothing; the retry must succeed."""
        addresses = bridge_instance["addresses"]
        nimiq = e2e_stack["nimiq"]
        evm = e2e_stack["evm"]
        burn_nim = 3

        user.mint(burn_nim)
        stack.stop_relayer()  # nothing in flight: not a crash test
        try:
            burn_tx = user.burn_without_release(burn_nim)
            before = oracle_chain.release_state(
                nimiq, addresses.nimiq_bridge, user.nimiq_address
            )
            hashes_before = nimiq.oracle_hashes(addresses.nimiq_oracle)

            result = user.expect_failure("release", burn_tx, "--self-relay")
            assert (
                "holds no root covering" in result.stdout + result.stderr
            ), f"expected the no-root-yet failure, got:\n{result.stderr}"

            assert (
                oracle_chain.release_state(
                    nimiq, addresses.nimiq_bridge, user.nimiq_address
                )
                == before
            )
            assert nimiq.oracle_hashes(addresses.nimiq_oracle) == hashes_before
        finally:
            restart_relayer()

        oracle_chain.wait_for_covering_root(nimiq, evm, addresses, burn_tx)
        user.release(burn_tx)
        assert_released_once(nimiq, evm, addresses, user, before, burn_nim)

    @pytest.mark.evm_clock_jump
    def test_y16_restart_far_behind_the_tip_backfills_in_chunks(
        self, e2e_stack, bridge_instance, user
    ):
        """D-04: burns land across a downtime gap wider than two getLogs chunks.
        The restart must warn, walk the gap in MAX_BLOCK_RANGE chunks from the
        persisted cursor, and publish every record exactly once."""
        addresses = bridge_instance["addresses"]
        nimiq = e2e_stack["nimiq"]
        evm = e2e_stack["evm"]
        burns_nim = [3, 2, 1]

        user.mint(sum(burns_nim))
        published_before = bridge_instance["relayer"].root()["record_count"]
        nonce = nimiq.bridge_nonce(addresses.nimiq_bridge, user.nimiq_address)
        stack.stop_relayer()

        # Each burn lands in a different backfill chunk: the gap spans more than two
        # full chunks by the time the relayer comes back.
        burn_txs = []
        for k, amount in enumerate(burns_nim):
            burn_txs.append(
                tamper.burn(
                    evm.w3,
                    user,
                    addresses.evm_bridge,
                    user.nimiq_address,
                    nonce + 1 + k,
                    amount,
                )
            )
            reorg.mine(evm.w3, MAX_BLOCK_RANGE + 100)

        nim_before = nimiq.balance(user.nimiq_address)
        relayer = restart_relayer()
        waits.poll_until(
            lambda: relayer.root()["record_count"] >= published_before + len(burns_nim),
            timeout=180,
            desc="the restarted relayer to publish every downtime burn",
        )
        assert relayer.root()["record_count"] == published_before + len(burns_nim)

        # The two facts only the logs show: the far-behind warning fired, and the gap
        # was walked in bounded, contiguous chunks from the cursor: never a jump to the
        # tip, never a gap or an overlap.
        log = stack.logs("relayer", tail=4000)
        assert "far behind the chain tip" in log
        ranges = relayer_logs.scanned_ranges(log)
        assert len(ranges) >= 3, f"expected a chunked backfill, scanned {ranges}"
        assert all(
            end - start <= MAX_BLOCK_RANGE for start, end in ranges
        ), f"a scan exceeded the getLogs chunk bound: {ranges}"
        assert all(
            nxt_start == end + 1 for (_, end), (nxt_start, _) in zip(ranges, ranges[1:])
        ), f"scan ranges must be contiguous: {ranges}"

        for burn_tx in burn_txs:
            user.release(burn_tx)
        assert nimiq.balance(user.nimiq_address) - nim_before == sum(burns_nim) * NIM
        oracle_chain.assert_each_record_relayed_exactly_once(nimiq, evm, addresses)
