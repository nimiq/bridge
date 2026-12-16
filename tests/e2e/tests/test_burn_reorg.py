"""Y-11, Y-18: a source-chain reorg drops a burn the relayer never committed.

The relayer stores a forwarded record only once the node tags its block finalized, so a
reorg the chain's finality allows cannot un-happen a burn whose root is already attested.
Y-11 pins that end to end: a burn is mined, mining is frozen so its block is never
finalized, and its block is rewritten from a pre-burn snapshot (`harness/reorg.py`: the
dropped transaction never returns). The relayer must never store the record or publish a root
over it, must keep relaying later burns, and the dropped burn must be unreleasable by
every path.

Y-18 is the downtime variant (D-01). The burn lands and is reorged away while the
relayer is down, and the rewrite reaches below empty blocks the relayer had already
scanned, so it restarts with its persisted cursor above the post-reorg tip. It must
idle below the cursor, never store the dropped record, relay later burns exactly once,
and raise the deep-reorg alarm for the rewritten history (D-02). The alarm stays on
`/relay-status`, across a restart, until the operator lists it as reconciled.
"""

import time

import pytest
import requests

from harness import oracle_chain, relayer_logs, reorg, rpc_fault, stack, waits
from harness.probes import RelayerProbe

pytestmark = pytest.mark.recovery

NIM = 100_000  # luna per NIM


def assert_unreleasable(user, relayer, burn_tx) -> None:
    """The relayer serves no proof for the burn, and a self-relay finds no record."""
    with pytest.raises(requests.RequestException):
        relayer.proof(burn_tx)
    result = user.expect_failure("release", burn_tx, "--self-relay")
    assert (
        "No DataForwarded record from" in result.stdout + result.stderr
    ), f"expected the unknown-record failure, got:\n{result.stderr}"


def assert_later_burn_relays(e2e_stack, addresses, user, published_before, later_nim):
    """A burn after the reorg is published alone and releases."""
    nimiq, evm = e2e_stack["nimiq"], e2e_stack["evm"]
    later_burn = user.burn_without_release(later_nim)
    oracle_chain.wait_for_covering_root(nimiq, evm, addresses, later_burn)
    # The relayer records a publish only once a macro block finalizes it.
    waits.poll_until(
        lambda: RelayerProbe().root()["record_count"] > published_before,
        timeout=60,
        desc="the relayer to record its publish",
    )
    assert (
        RelayerProbe().root()["record_count"] == published_before + 1
    ), "the relayer missed the post-reorg burn or resurrected the dropped one"
    nim_before = nimiq.balance(user.nimiq_address)
    user.release(later_burn)
    assert nimiq.balance(user.nimiq_address) - nim_before == later_nim * NIM
    # Every written root commits to the surviving records only.
    oracle_chain.assert_each_record_relayed_exactly_once(nimiq, evm, addresses)


@pytest.mark.usefixtures("bridge_instance")
class TestBurnReorg:
    def test_y11_reorged_out_burn_is_never_relayed(
        self, e2e_stack, bridge_instance, user
    ):
        addresses = bridge_instance["addresses"]
        relayer = bridge_instance["relayer"]
        nimiq = e2e_stack["nimiq"]
        evm = e2e_stack["evm"]
        w3 = evm.w3
        mint_nim, reorged_nim, later_nim = 3, 2, 1

        user.mint(mint_nim)
        published_before = relayer.root()["record_count"]
        hashes_before = nimiq.oracle_hashes(addresses.nimiq_oracle)
        wnim_before = evm.wnim_balance(addresses.evm_bridge, user.evm_address)

        reorg.freeze_mining(w3)
        try:
            snap = reorg.snapshot(w3)
            frozen_tip = w3.eth.block_number

            # The tip holds at frozen_tip + 1, keeping the burn one block deep, above
            # anvil's finalized block two below the tip.
            burn_tx = reorg.burn_while_frozen(w3, user, reorged_nim)
            assert w3.eth.block_number == frozen_tip + 1

            # Several polling cycles with the burn visible but not finalized: the
            # cursor may not pass it, so nothing may be stored (D-01).
            time.sleep(5)
            assert not relayer_logs.stored_in(
                stack.logs("relayer", tail=400), frozen_tip + 1
            ), "stored a record above the finalized block"
            assert relayer.root()["record_count"] == published_before
            assert nimiq.oracle_hashes(addresses.nimiq_oracle) == hashes_before

            # The reorg: the burn's block is replaced, the burn is gone.
            reorg.revert(w3, snap)
            assert w3.eth.block_number == frozen_tip
        finally:
            reorg.resume_mining(w3)

        # The revert un-burned the tokens on the only chain that ever saw them.
        assert evm.wnim_balance(addresses.evm_bridge, user.evm_address) == wnim_before
        assert not oracle_chain.record_tree(evm, addresses).positions_of(burn_tx)

        assert_later_burn_relays(
            e2e_stack, addresses, user, published_before, later_nim
        )
        assert_unreleasable(user, relayer, burn_tx)

    def test_y18_downtime_reorg_leaves_the_cursor_above_the_tip(
        self, e2e_stack, bridge_instance, user
    ):
        addresses = bridge_instance["addresses"]
        relayer = bridge_instance["relayer"]
        nimiq = e2e_stack["nimiq"]
        evm = e2e_stack["evm"]
        w3 = evm.w3
        mint_nim, doomed_nim, later_nim = 3, 2, 1

        user.mint(mint_nim)
        published_before = relayer.root()["record_count"]
        hashes_before = nimiq.oracle_hashes(addresses.nimiq_oracle)
        wnim_before = evm.wnim_balance(addresses.evm_bridge, user.evm_address)

        reorg.freeze_mining(w3)
        try:
            snap = reorg.snapshot(w3)
            fork_tip = w3.eth.block_number

            # Push the cursor above the fork point over empty blocks (so nothing
            # attested is lost to the rewrite), then take the relayer down. The cursor
            # is not exposed over HTTP; the scan log is the signal, in two steps
            # because a cycle logs before it persists its cursor: only a later cycle's
            # line proves the earlier persist went through.
            reorg.mine(w3, 3)
            waits.poll_until(
                lambda: relayer_logs.highest_scanned_block(stack.logs("relayer"))
                > fork_tip,
                timeout=60,
                desc="the relayer to scan past the fork point",
            )
            reorg.mine(w3, 3)
            waits.poll_until(
                lambda: relayer_logs.highest_scanned_block(stack.logs("relayer"))
                > fork_tip + 1,
                timeout=60,
                desc="a second scan cycle, proving the first cursor persist",
            )
            stack.stop_relayer()
            down_tip = w3.eth.block_number  # strict upper bound on the cursor
            scanned = {
                n: w3.eth.get_block(n).hash for n in range(fork_tip + 1, down_tip + 1)
            }

            # The doomed burn lands during downtime, above the cursor; the reorg then
            # erases it with the scanned empty blocks, dropping the tip below the
            # persisted cursor.
            doomed_tx = reorg.burn_while_frozen(w3, user, doomed_nim)
            dropped_until = w3.eth.get_block("latest").timestamp
            reorg.revert(w3, snap)
            assert w3.eth.block_number == fork_tip
            # Empty blocks can regrow identical, e.g. once anvil's clock runs ahead;
            # a later timestamp makes the rewrite real.
            reorg.set_next_timestamp(w3, dropped_until + 1)

            # Restart with the tip still frozen below the cursor: the relayer must come
            # up, idle and store nothing: no crash, no cursor reset, no resurrection.
            stack.start_relayer()
            waits.wait_for_relayer_root(RelayerProbe())
            time.sleep(5)
            assert not relayer_logs.stored_ranges(stack.logs("relayer", tail=400))
            assert RelayerProbe().root()["record_count"] == published_before
            assert nimiq.oracle_hashes(addresses.nimiq_oracle) == hashes_before
        finally:
            reorg.resume_mining(w3)

        assert evm.wnim_balance(addresses.evm_bridge, user.evm_address) == wnim_before

        # Burn again only once the regrown chain passes every height the old cursor
        # could hold, so the burn cannot land in a block scanned on the dead fork.
        waits.poll_until(
            lambda: w3.eth.block_number > down_tip,
            timeout=60,
            desc="the chain to regrow past the pre-reorg tip",
        )
        assert_later_burn_relays(
            e2e_stack, addresses, user, published_before, later_nim
        )
        assert_unreleasable(user, RelayerProbe(), doomed_tx)

        # Rewriting already-scanned history is outside the security model (D-02), but
        # must not pass silently: the finality anchor's hash changed.
        assert all(
            w3.eth.get_block(n).hash != h for n, h in scanned.items()
        ), "the reorg rewrote no scanned block"
        assert "ALARM: a reorg of a finalized block" in stack.logs(
            "relayer", tail=4000
        ), "the deep-reorg alarm never fired on the rewritten anchor"

        [alarm] = RelayerProbe().relay_status()["deep_reorg_alarms"]
        block = alarm["block"]
        assert alarm["processed_hash"] == "0x" + scanned[block].hex().removeprefix("0x")
        current = w3.eth.get_block(block).hash
        assert alarm["current_hash"] == "0x" + current.hex().removeprefix("0x")

        stack.start_relayer()
        waits.wait_for_relayer_root(RelayerProbe())
        assert RelayerProbe().relay_status()["deep_reorg_alarms"] == [alarm]

        with rpc_fault.relayer_reconfigured(
            bridge_instance["instance_dir"],
            addresses,
            evm_to_nimiq={"reconciled_deep_reorgs": [alarm["current_hash"]]},
        ) as reconciled:
            waits.poll_until(
                lambda: reconciled.relay_status()["deep_reorg_alarms"] == [],
                timeout=60,
                desc="the reconciled alarm to clear",
            )
