"""Y-26: a lock minted against a header the EVM oracle's owner fabricated.

With the relayer stopped, the owner stores the next macro header with a history
root of its own: a one-leaf tree whose leaf is a lock that never happened, the
user's real lock with the next nonce and far more value than the bridge holds.
The oracle accepts the header (C-03), and the EVM bridge mints the forged lock
to its destination: its proof checks out against the stored header, and nothing
on the EVM side can tell. No NIM backs that wNIM. The oracle-verifier flags the
header, the mint and the supply (C-06), and the invariant sweep flags I1, which
the `oracle_compromise` marker makes the pass condition.

The broken supply stays with the bridge instance, so this module holds no other
test.
"""

import re

import pytest

from bridge_tool.address import nimiq_address_to_bytes
from bridge_tool.lock_proof import leaf_hash, mmr_root
from bridge_tool.nimiq_transaction import blake2b_hash

from harness import deploy, locks, stack, waits
from harness import evm_oracle_owner as owner
from harness.configgen import FINALIZED_DEPTH

pytestmark = [pytest.mark.adversarial, pytest.mark.oracle_compromise("I1")]

NIM = 100_000  # luna per NIM
FORGED_NIM = 1_000


@pytest.mark.usefixtures("bridge_instance")
class TestLockFabricatedHeader:
    def test_y26_a_mint_against_a_fabricated_header_is_flagged(
        self, e2e_stack, bridge_instance, user
    ):
        addresses = bridge_instance["addresses"]
        instance_dir = bridge_instance["instance_dir"]
        evm = e2e_stack["evm"]
        nimiq = e2e_stack["nimiq"]
        oracle = evm.oracle(addresses.evm_oracle)
        bridge = evm.bridge(addresses.evm_bridge)

        # An honest transfer, whose lock the forgery copies. The verifier
        # passes with it, so its alarms below come from the forgery alone.
        lock = user.lock(2)
        user.mint_lock(lock)
        real_lock = locks.mint_call(user.config_path, lock).proof.historic_transaction
        [honest_mint] = evm.mint_events(addresses.evm_bridge)
        waits.wait_for_evm_block(evm.w3, honest_mint.blockNumber + FINALIZED_DEPTH)
        honest = stack.run_verifier(instance_dir)
        assert honest.returncode == 0, honest.stdout + honest.stderr

        stack.stop_relayer()
        # A header the relayer sent before it stopped lands in the next block or
        # the one after.
        waits.wait_for_evm_block(evm.w3, evm.w3.eth.block_number + 2)
        height = oracle.functions.latestHeight().call() + waits.header_interval(oracle)
        waits.wait_for_nimiq_height(nimiq, height)

        forged = owner.forged_lock(
            real_lock,
            nimiq_address_to_bytes(addresses.nimiq_bridge),
            nonce=2,
            value_luna=FORGED_NIM * NIM,
        )
        leaf = leaf_hash(forged)
        assert mmr_root(leaf, 1, 0, []) == leaf  # a one-leaf tree's root is its leaf
        fake = owner.fabricated_header(
            nimiq.raw_macro_header(height), history_root=leaf
        )
        receipt = owner.submit_header(evm.w3, oracle, fake)
        [stored] = oracle.events.Submitted().process_receipt(receipt)
        assert stored.args.height == height
        index, ring = locks.oracle_ring(
            user.config_path, addresses.evm_oracle, height, blake2b_hash(fake)
        )
        assert index == stored.args.index

        custody = nimiq.balance(addresses.nimiq_bridge)
        wnim_before = evm.wnim_balance(addresses.evm_bridge, user.evm_address)
        mint = bridge.functions.mint(forged, (1, 0, []), fake, index, ring)
        receipt = deploy._send(
            evm.w3, user.evm_key, mint.build_transaction({"from": user.evm_address})
        )

        [minted] = bridge.events.Minted().process_receipt(receipt)
        assert (
            minted.args.destination,
            minted.args.nonce,
            bytes(minted.args.leaf),
            minted.args.amount,
        ) == (user.evm_address, 2, leaf, FORGED_NIM * NIM)
        wnim_after = evm.wnim_balance(addresses.evm_bridge, user.evm_address)
        assert wnim_after - wnim_before == FORGED_NIM * NIM
        assert evm.wnim_total_supply(addresses.evm_bridge) > custody

        waits.wait_for_evm_block(evm.w3, receipt.blockNumber + FINALIZED_DEPTH)
        flagged = stack.run_verifier(instance_dir)
        output = flagged.stdout + flagged.stderr
        assert flagged.returncode == 1, output
        assert re.search(
            rf"FabricatedHeader {{ index: {index}, height: {height},", output
        ), output
        assert re.search(
            r"ALARM: a mint does not pay the lock it names.*"
            r"Unbacked \{ mint: ObservedMint \{[^\n]*nonce: 2,",
            output,
        ), output
        assert "ALARM: wrapped-supply invariant I1 violated" in output, output
