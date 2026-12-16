"""Y-03: a round trip, lock → mint → burn → release, asserted from chain state.

Each half takes its redeemer's first nonce: the mint the EVM destination's, the
release the Nimiq target's. Fees are zero, so the user ends where they started
and the wrapped supply returns to where it was.
"""

import pytest

pytestmark = pytest.mark.happy_path


@pytest.mark.usefixtures("bridge_instance")
class TestRoundTrip:
    def test_y03_round_trip(self, e2e_stack, bridge_instance, user):
        addresses = bridge_instance["addresses"]
        evm = e2e_stack["evm"]
        nimiq = e2e_stack["nimiq"]
        # As a float, 128.14 NIM truncates to 12,813,999 luna.
        amount_nim = 128.14
        amount_luna = 12_814_000

        nim_start = nimiq.balance(user.nimiq_address)
        custody_start = nimiq.balance(addresses.nimiq_bridge)
        supply_start = evm.wnim_total_supply(addresses.evm_bridge)

        user.mint(amount_nim)
        assert nimiq.balance(user.nimiq_address) == nim_start - amount_luna
        assert nimiq.balance(addresses.nimiq_bridge) == custody_start + amount_luna
        assert evm.wnim_balance(addresses.evm_bridge, user.evm_address) == amount_luna
        assert evm.wnim_total_supply(addresses.evm_bridge) == supply_start + amount_luna

        user.burn(amount_nim)

        assert nimiq.balance(user.nimiq_address) == nim_start
        assert nimiq.balance(addresses.nimiq_bridge) == custody_start
        assert evm.wnim_balance(addresses.evm_bridge, user.evm_address) == 0
        assert evm.wnim_total_supply(addresses.evm_bridge) == supply_start
        bridge = evm.bridge(addresses.evm_bridge)
        assert bridge.functions.mintNonces(user.evm_address).call() == 1
        assert nimiq.bridge_nonce(addresses.nimiq_bridge, user.nimiq_address) == 1
