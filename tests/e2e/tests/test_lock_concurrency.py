"""Y-04, lock half: several users lock and mint at once.

Each user runs two transfers in a row while the others run theirs, with
pairwise-distinct amounts, so a lock credited to the wrong destination or a
nonce taken out of order shows up in a per-user figure.
"""

import pytest

from harness.actors import run_concurrently

pytestmark = pytest.mark.concurrency

NIM = 100_000  # luna per NIM


@pytest.mark.usefixtures("bridge_instance")
class TestLockConcurrency:
    def test_y04_concurrent_locks(self, e2e_stack, bridge_instance, make_user):
        addresses = bridge_instance["addresses"]
        evm = e2e_stack["evm"]
        nimiq = e2e_stack["nimiq"]
        bridge = evm.bridge(addresses.evm_bridge)
        users = [make_user() for _ in range(3)]
        amounts_nim = [[2, 3], [5, 7], [11, 13]]

        supply_before = evm.wnim_total_supply(addresses.evm_bridge)
        nim_before = [nimiq.balance(u.nimiq_address) for u in users]

        def transfers(user, amounts):
            for amount in amounts:
                user.mint(amount)

        run_concurrently(
            [lambda u=u, a=a: transfers(u, a) for u, a in zip(users, amounts_nim)]
        )

        minted = evm.mint_events(addresses.evm_bridge)
        for user, amounts, before in zip(users, amounts_nim, nim_before):
            wnim = [a * NIM for a in amounts]
            assert before - nimiq.balance(user.nimiq_address) == sum(amounts) * NIM
            assert evm.wnim_balance(addresses.evm_bridge, user.evm_address) == sum(wnim)
            assert bridge.functions.mintNonces(user.evm_address).call() == len(amounts)
            mints = sorted(
                (e.blockNumber, e.logIndex, int(e.args.nonce), int(e.args.amount))
                for e in minted
                if e.args.destination == user.evm_address
            )
            assert [(n, a) for _, _, n, a in mints] == list(
                zip(range(1, len(amounts) + 1), wnim)
            ), f"{user.evm_address} minted out of order: {mints}"

        assert evm.wnim_total_supply(addresses.evm_bridge) - supply_before == (
            sum(map(sum, amounts_nim)) * NIM
        )
