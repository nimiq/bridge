"""Y-31: a sponsor burns with the holder's authorization.

The holder holds wNIM but no POL. It signs the EIP-712 authorization for a burn to
its own Nimiq address, and a sponsor submits `burnWithAuthorization` and pays the
gas. The burn is then relayed and released like the holder's own. The authorization
is used up with the holder's nonce, so the sponsor cannot replay it. The CLI signs
no burn authorizations, so the test signs and submits it itself.
"""

import pytest
from eth_account import Account
from web3.exceptions import ContractLogicError

from bridge_tool.address import nimiq_address_to_bytes

from harness import deploy, oracle_chain

NIM = 100_000  # luna per NIM


@pytest.mark.usefixtures("bridge_instance")
class TestBurnSponsor:
    def test_y31_sponsor_burns_with_the_holders_authorization(
        self, e2e_stack, bridge_instance, make_user
    ):
        addresses = bridge_instance["addresses"]
        evm, nimiq = e2e_stack["evm"], e2e_stack["nimiq"]
        w3 = evm.w3
        bridge = evm.bridge(addresses.evm_bridge)
        user, sponsor = make_user(), make_user()
        user.mint(5)
        w3.provider.make_request("anvil_setBalance", [user.evm_address, "0x0"])
        sponsor_gas_before = w3.eth.get_balance(sponsor.evm_address)
        bridge_before, nim_before, nonce_before = oracle_chain.release_state(
            nimiq, addresses.nimiq_bridge, user.nimiq_address
        )
        wnim_before = evm.wnim_balance(addresses.evm_bridge, user.evm_address)
        amount = 3 * NIM

        call = self._authorized_burn(w3, bridge, user, nonce_before + 1, amount)
        receipt = deploy._send(
            w3,
            sponsor.evm_key,
            call.build_transaction({"from": sponsor.evm_address}),
        )
        assert receipt.status == 1
        user.release(receipt.transactionHash.hex())

        assert evm.wnim_balance(addresses.evm_bridge, user.evm_address) == (
            wnim_before - amount
        )
        assert oracle_chain.release_state(
            nimiq, addresses.nimiq_bridge, user.nimiq_address
        ) == (bridge_before - amount, nim_before + amount, nonce_before + 1)
        assert w3.eth.get_balance(user.evm_address) == 0
        assert w3.eth.get_balance(sponsor.evm_address) < sponsor_gas_before

        # The user still holds enough wNIM for a second burn, which the used
        # authorization does not cover.
        assert wnim_before - amount > 0
        with pytest.raises(ContractLogicError, match="Invalid burn authorization"):
            call.call({"from": sponsor.evm_address})

    @staticmethod
    def _authorized_burn(w3, bridge, user, release_nonce: int, amount: int):
        """`burnWithAuthorization` for a burn to the user's own Nimiq address, with
        the user's signature."""
        burn = {
            "from": user.evm_address,
            "target": nimiq_address_to_bytes(user.nimiq_address),
            "nimiqNonce": release_nonce,
            "amount": amount,
            "nonce": bridge.functions.nonces(user.evm_address).call(),
            "deadline": w3.eth.get_block("latest").timestamp + 3600,
        }
        signed = Account.sign_typed_data(
            user.evm_key,
            domain_data={
                "name": "Nimiq Bridge",
                "version": "1",
                "chainId": w3.eth.chain_id,
                "verifyingContract": bridge.address,
            },
            message_types={
                "BurnAuthorization": [
                    {"name": "from", "type": "address"},
                    {"name": "target", "type": "bytes20"},
                    {"name": "nimiqNonce", "type": "uint256"},
                    {"name": "amount", "type": "uint256"},
                    {"name": "nonce", "type": "uint256"},
                    {"name": "deadline", "type": "uint256"},
                ]
            },
            message_data=burn,
        )
        return bridge.functions.burnWithAuthorization(
            burn["from"],
            burn["target"],
            burn["nimiqNonce"],
            burn["amount"],
            burn["deadline"],
            signed.signature,
        )
