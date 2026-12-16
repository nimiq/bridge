"""Y-01: lock → mint, asserted from chain state; Y-30: the relayer's `GET /info`.

The lock is an ordinary Nimiq transfer into the bridge's custody. Its recipient
data names the destination's next mint nonce, the destination, and the EVM
chain and bridge that may mint it; the mint is the destination's own call.
Every figure below is read back from the chains, never from the CLI's output.

Users and apps find the bridge's contracts on the relayer's `GET /info`: the
EVM bridge they mint and burn wNIM on, the Nimiq bridge they lock NIM in, both
oracles, the chains they are on, and how many Nimiq blocks apart the EVM oracle
stores its headers. Y-30 compares each with what the deployment made and what the
chains report, on this module's instance.
"""

import pytest
from web3 import Web3
from web3.exceptions import ContractLogicError

from harness import locks, waits
from harness.probes import RelayerProbe

pytestmark = pytest.mark.happy_path

NIM = 100_000  # luna per NIM


def nimiq_address(address: str) -> str:
    """A user-friendly Nimiq address as the relayer writes it: upper case, spaced."""
    compact = address.replace(" ", "").upper()
    return " ".join(compact[i : i + 4] for i in range(0, len(compact), 4))


@pytest.mark.usefixtures("bridge_instance")
class TestLockHappyPath:
    def test_y01_lock_mint(self, e2e_stack, bridge_instance, user):
        addresses = bridge_instance["addresses"]
        evm = e2e_stack["evm"]
        nimiq = e2e_stack["nimiq"]
        bridge = evm.bridge(addresses.evm_bridge)
        amounts_nim = [5, 2]

        for nonce, amount_nim in enumerate(amounts_nim, start=1):
            amount_luna = amount_nim * NIM
            nim_before = nimiq.balance(user.nimiq_address)
            custody_before = nimiq.balance(addresses.nimiq_bridge)
            wnim_before = evm.wnim_balance(addresses.evm_bridge, user.evm_address)
            supply_before = evm.wnim_total_supply(addresses.evm_bridge)

            tx_hash = user.lock(amount_nim)

            # The lock moves the NIM into custody and names its mint; nothing is
            # minted until the destination proves it.
            tx = nimiq.transaction(tx_hash)
            assert tx["executionResult"] is True
            assert int(tx["value"]) == amount_luna
            assert locks.lock_data(nimiq, tx_hash) == locks.LockData(
                nonce=nonce,
                destination=user.evm_address,
                evm_chain_id=evm.w3.eth.chain_id,
                evm_bridge=addresses.evm_bridge,
            )
            assert nim_before - nimiq.balance(user.nimiq_address) == amount_luna
            assert nimiq.balance(addresses.nimiq_bridge) - custody_before == amount_luna
            assert evm.wnim_total_supply(addresses.evm_bridge) == supply_before

            user.mint_lock(tx_hash)

            assert (
                evm.wnim_balance(addresses.evm_bridge, user.evm_address) - wnim_before
                == amount_luna
            )
            assert (
                evm.wnim_total_supply(addresses.evm_bridge) - supply_before
                == amount_luna
            )
            assert bridge.functions.mintNonces(user.evm_address).call() == nonce

            minted = [
                e
                for e in evm.mint_events(addresses.evm_bridge)
                if e.args.destination == user.evm_address and e.args.nonce == nonce
            ]
            assert [int(e.args.amount) for e in minted] == [amount_luna]
            sender = evm.w3.eth.get_transaction(minted[0].transactionHash)["from"]
            assert sender == user.evm_address, "the mint was not the destination's call"

            # A minted lock's nonce is consumed, so it never mints twice: the CLI
            # refuses, and so does the contract.
            again = user.expect_failure("mint", tx_hash)
            assert f"already consumed nonce {nonce}" in again.stderr, again.stderr
            call = locks.mint_call(user.config_path, tx_hash)
            with pytest.raises(ContractLogicError, match="Wrong nonce"):
                bridge.functions.mint(*call.args()).call({"from": user.evm_address})

    def test_y30_info_names_the_instance(self, e2e_stack, bridge_instance):
        addresses = bridge_instance["addresses"]
        evm = e2e_stack["evm"]
        oracle = evm.oracle(addresses.evm_oracle)

        assert RelayerProbe().info() == {
            "evm": {
                "chain_id": evm.w3.eth.chain_id,
                "bridge": Web3.to_checksum_address(addresses.evm_bridge),
                "oracle": Web3.to_checksum_address(addresses.evm_oracle),
                "header_interval": waits.header_interval(oracle),
            },
            "nimiq": {
                "network": "UnitAlbatross",
                "bridge": nimiq_address(addresses.nimiq_bridge),
                "oracle": nimiq_address(addresses.nimiq_oracle),
            },
        }
