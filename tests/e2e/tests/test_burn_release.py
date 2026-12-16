"""Y-02, Y-05: burns released on Nimiq, asserted from chain state.

Y-02 is the golden path with a release fee. Consensus takes the fee out of the burned
amount (`value + fee == amount`), so the target receives the amount less the fee, and
the bridge pays exactly the amount. Y-05 has two burns to one Nimiq address in flight
at once, the second carrying the next nonce as a wallet that counts burns in flight
would. They release only in nonce order: the CLI refuses the second first, and so does
consensus when it is broadcast anyway.
"""

import pytest

from bridge_tool.address import nimiq_address_to_bytes

from harness import oracle_chain, tamper

NIM = 100_000  # luna per NIM


@pytest.mark.usefixtures("bridge_instance")
class TestBurnRelease:
    @pytest.mark.happy_path
    def test_y02_burn_release(self, e2e_stack, bridge_instance, user):
        addresses = bridge_instance["addresses"]
        evm = e2e_stack["evm"]
        nimiq = e2e_stack["nimiq"]
        mint_nim, burn_nim, fee = 5, 3, 1_000

        user.mint(mint_nim)  # wNIM has no other faucet

        bridge_before, nim_before, nonce_before = oracle_chain.release_state(
            nimiq, addresses.nimiq_bridge, user.nimiq_address
        )
        wnim_before = evm.wnim_balance(addresses.evm_bridge, user.evm_address)

        user.burn(burn_nim, fee_luna=fee)

        bridge_after, nim_after, nonce_after = oracle_chain.release_state(
            nimiq, addresses.nimiq_bridge, user.nimiq_address
        )
        assert nonce_after == nonce_before + 1
        assert nim_after - nim_before == burn_nim * NIM - fee
        assert (
            bridge_before - bridge_after == burn_nim * NIM
        ), "custody paid other than value + fee"
        assert (
            wnim_before - evm.wnim_balance(addresses.evm_bridge, user.evm_address)
            == burn_nim * NIM
        )

    @pytest.mark.concurrency
    def test_y05_two_burns_same_address(self, e2e_stack, bridge_instance, make_user):
        addresses = bridge_instance["addresses"]
        evm = e2e_stack["evm"]
        nimiq = e2e_stack["nimiq"]
        receiver, sender = make_user(), make_user()
        first_nim, second_nim = 6, 4

        sender.mint(first_nim)
        receiver.mint(second_nim)
        assert nimiq.bridge_nonce(addresses.nimiq_bridge, receiver.nimiq_address) == 0
        nim_before = nimiq.balance(receiver.nimiq_address)

        # The sender burns to the receiver with its next nonce, 1. While that one is
        # unreleased, the receiver burns to itself with nonce 2.
        first = sender.burn_without_release(first_nim, to=receiver.nimiq_address)
        second = tamper.burn(
            evm.w3,
            receiver,
            addresses.evm_bridge,
            receiver.nimiq_address,
            2,
            second_nim,
        )
        oracle_chain.wait_for_covering_root(nimiq, evm, addresses, second)

        # Out of order: the CLI refuses before signing, and consensus drops it.
        result = receiver.expect_failure("release", second)
        assert (
            "release the burn before it first" in result.stdout + result.stderr
        ), f"expected the nonce-order refusal, got:\n{result.stderr}"
        early = oracle_chain.proof_for(nimiq, evm, addresses, second)
        args = (addresses.nimiq_bridge, early.record, early.path, early.oracle_index)
        assert tamper.WRONG_NONCE in tamper.refusal(*args)
        tamper.assert_dropped(nimiq, tamper.release(nimiq, *args, receiver.nimiq_key))
        assert nimiq.bridge_nonce(addresses.nimiq_bridge, receiver.nimiq_address) == 0

        receiver.release(first)
        receiver.release(second)

        assert nimiq.bridge_nonce(addresses.nimiq_bridge, receiver.nimiq_address) == 2
        assert (
            nimiq.balance(receiver.nimiq_address) - nim_before
            == (first_nim + second_nim) * NIM
        )
        target = nimiq_address_to_bytes(receiver.nimiq_address)
        nonces = [
            int(e.args.nimiq_nonce)
            for e in evm.burn_events(addresses.evm_bridge)
            if bytes(e.args.to) == target
        ]
        assert nonces == [1, 2]
