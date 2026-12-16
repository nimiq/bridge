"""Y-22: a sponsor mints with the destination's authorization.

The destination holds no POL. It signs the EIP-712 authorization for its own
lock, and a sponsor submits `mintWithSignature` and pays the gas; the wNIM goes
to the destination. The authorization covers only that lock and is used up with
its nonce, so the sponsor can neither replay it nor carry it to another lock.
"""

import pytest
from web3.exceptions import ContractLogicError

from harness import locks

pytestmark = pytest.mark.happy_path

NIM = 100_000  # luna per NIM


@pytest.mark.usefixtures("bridge_instance")
class TestLockSponsor:
    def test_y22_sponsor_mints_with_the_destinations_authorization(
        self, e2e_stack, bridge_instance, make_user
    ):
        addresses = bridge_instance["addresses"]
        evm = e2e_stack["evm"]
        w3 = evm.w3
        bridge = evm.bridge(addresses.evm_bridge)
        user, sponsor = make_user(), make_user()
        w3.provider.make_request("anvil_setBalance", [user.evm_address, "0x0"])
        sponsor_gas_before = w3.eth.get_balance(sponsor.evm_address)
        amount_wnim = 4 * NIM

        tx_hash = user.lock(4)
        signature = user.authorize_mint(tx_hash)
        sponsor.mint_with_signature(tx_hash, signature)

        assert evm.wnim_balance(addresses.evm_bridge, user.evm_address) == amount_wnim
        assert evm.wnim_balance(addresses.evm_bridge, sponsor.evm_address) == 0
        assert bridge.functions.mintNonces(user.evm_address).call() == 1
        [minted] = [
            e
            for e in evm.mint_events(addresses.evm_bridge)
            if e.args.destination == user.evm_address
        ]
        assert int(minted.args.amount) == amount_wnim
        assert w3.eth.get_transaction(minted.transactionHash)["from"] == (
            sponsor.evm_address
        )
        assert w3.eth.get_balance(user.evm_address) == 0
        assert w3.eth.get_balance(sponsor.evm_address) < sponsor_gas_before

        # The authorization was used up with the lock's nonce: the CLI refuses
        # to replay it, and so does the contract.
        replay = sponsor.expect_failure("mint", tx_hash, "--signature", signature)
        assert "already consumed nonce 1" in replay.stderr, replay.stderr
        call = locks.mint_call(sponsor.config_path, tx_hash)
        with pytest.raises(ContractLogicError, match="Wrong nonce"):
            bridge.functions.mintWithSignature(
                *call.args(), bytes.fromhex(signature.removeprefix("0x"))
            ).call({"from": sponsor.evm_address})

        # It names one lock, so it does not authorize the destination's next.
        second = user.lock(1)
        carried = sponsor.expect_failure("mint", second, "--signature", signature)
        assert "Invalid mint authorization" in carried.stderr, carried.stderr
        sponsor.mint_with_signature(second, user.authorize_mint(second))
        assert bridge.functions.mintNonces(user.evm_address).call() == 2
