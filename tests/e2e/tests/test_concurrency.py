"""Y-04: several users move value both ways at once.

Two users lock and mint while two others burn and release, each running two
transfers in a row, all at the same time, with pairwise-distinct amounts. Each
user runs one direction only, since both halves of a transfer send from their
EVM account. Every figure is per user, so a transfer credited to the wrong user,
or a nonce taken out of order on either chain, shows in it. The lock half alone
is in test_lock_concurrency.py.
"""

import pytest

from bridge_tool.address import nimiq_address_to_bytes
from bridge_tool.burn_tree import Burn

from harness import oracle_chain
from harness.actors import run_concurrently

pytestmark = pytest.mark.concurrency

NIM = 100_000  # luna per NIM


@pytest.mark.usefixtures("bridge_instance")
class TestConcurrency:
    def test_y04_concurrent_transfers_both_ways(
        self, e2e_stack, bridge_instance, make_user
    ):
        addresses = bridge_instance["addresses"]
        evm = e2e_stack["evm"]
        nimiq = e2e_stack["nimiq"]
        bridge = evm.bridge(addresses.evm_bridge)
        lockers, burners = [make_user(), make_user()], [make_user(), make_user()]
        lock_nim, burn_nim = [[2, 3], [5, 7]], [[11, 13], [17, 19]]

        # wNIM has no other faucet.
        run_concurrently(
            [lambda u=u, a=a: u.mint(sum(a)) for u, a in zip(burners, burn_nim)]
        )

        users = lockers + burners
        nim_before = [nimiq.balance(u.nimiq_address) for u in users]
        wnim_before = [
            evm.wnim_balance(addresses.evm_bridge, u.evm_address) for u in users
        ]
        supply_before = evm.wnim_total_supply(addresses.evm_bridge)

        def locks(user, amounts):
            for amount in amounts:
                user.mint(amount)

        def burns(user, amounts):
            for amount in amounts:
                user.burn(amount)

        run_concurrently(
            [lambda u=u, a=a: locks(u, a) for u, a in zip(lockers, lock_nim)]
            + [lambda u=u, a=a: burns(u, a) for u, a in zip(burners, burn_nim)]
        )

        minted = evm.mint_events(addresses.evm_bridge)
        for user, amounts, nim, wnim in zip(lockers, lock_nim, nim_before, wnim_before):
            amounts_wnim = [a * NIM for a in amounts]
            assert nim - nimiq.balance(user.nimiq_address) == sum(amounts) * NIM
            assert evm.wnim_balance(
                addresses.evm_bridge, user.evm_address
            ) - wnim == sum(amounts_wnim)
            assert bridge.functions.mintNonces(user.evm_address).call() == 2
            mints = sorted(
                (e.blockNumber, e.logIndex, int(e.args.nonce), int(e.args.amount))
                for e in minted
                if e.args.destination == user.evm_address
            )
            assert [(n, a) for _, _, n, a in mints] == [
                (1, amounts_wnim[0]),
                (2, amounts_wnim[1]),
            ], f"{user.evm_address} minted out of order: {mints}"
            assert nimiq.bridge_nonce(addresses.nimiq_bridge, user.nimiq_address) == 0

        source = bytes.fromhex(addresses.evm_bridge.removeprefix("0x"))
        burned = [
            Burn.parse(r.record)
            for r in oracle_chain.forwarded_records(evm, addresses)
            if r.record[:20] == source
        ]
        for user, amounts, nim, wnim in zip(
            burners, burn_nim, nim_before[2:], wnim_before[2:]
        ):
            assert nimiq.balance(user.nimiq_address) - nim == sum(amounts) * NIM
            assert wnim - evm.wnim_balance(addresses.evm_bridge, user.evm_address) == (
                sum(amounts) * NIM
            )
            assert nimiq.bridge_nonce(addresses.nimiq_bridge, user.nimiq_address) == 2
            target = nimiq_address_to_bytes(user.nimiq_address)
            records = [(b.nonce, b.amount_luna) for b in burned if b.target == target]
            assert records == [
                (1, amounts[0] * NIM),
                (2, amounts[1] * NIM),
            ], f"{user.nimiq_address} burned out of order: {records}"
            # Only the mint that funded the burns.
            assert bridge.functions.mintNonces(user.evm_address).call() == 1

        assert (
            evm.wnim_total_supply(addresses.evm_bridge) - supply_before
            == (sum(map(sum, lock_nim)) - sum(map(sum, burn_nim))) * NIM
        )
