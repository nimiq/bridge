"""Y-23: a lock naming another EVM chain or bridge cannot mint here.

Nimiq does not interpret a lock's recipient data, so such a lock is accepted
and its NIM goes into custody. The CLI never makes one, so the harness sends
it. `mint` refuses it, and so does the contract when asked past the CLI's own
check. Nothing of the destination's is consumed: its next lock takes the same
nonce and mints.
"""

import pytest
from eth_account import Account
from web3.exceptions import ContractLogicError

from harness import locks

pytestmark = pytest.mark.adversarial

NIM = 100_000  # luna per NIM
POLYGON_MAINNET = 137


@pytest.mark.usefixtures("bridge_instance")
class TestLockMisbound:
    @pytest.mark.loses_transfers  # the misbound lock never mints here
    @pytest.mark.parametrize("names", ["chain", "bridge"])
    def test_y23_lock_naming_another_chain_or_bridge_cannot_mint(
        self, e2e_stack, bridge_instance, user, names
    ):
        addresses = bridge_instance["addresses"]
        evm = e2e_stack["evm"]
        nimiq = e2e_stack["nimiq"]
        bridge = evm.bridge(addresses.evm_bridge)
        lock = locks.LockData(
            nonce=1,
            destination=user.evm_address,
            evm_chain_id=(POLYGON_MAINNET if names == "chain" else evm.w3.eth.chain_id),
            evm_bridge=(
                addresses.evm_bridge if names == "chain" else Account.create().address
            ),
        )
        custody_before = nimiq.balance(addresses.nimiq_bridge)

        tx_hash = locks.send_lock(user.nimiq_key, addresses.nimiq_bridge, lock, 3 * NIM)

        assert nimiq.balance(addresses.nimiq_bridge) - custody_before == 3 * NIM
        refused = user.expect_failure("mint", tx_hash)
        assert (
            "not the configured bridge; it cannot mint here" in refused.stderr
        ), refused.stderr
        call = locks.mint_call(user.config_path, tx_hash)
        with pytest.raises(ContractLogicError, match=f"Lock names another {names}"):
            bridge.functions.mint(*call.args()).call({"from": user.evm_address})
        assert bridge.functions.mintNonces(user.evm_address).call() == 0

        user.mint(1)
        assert bridge.functions.mintNonces(user.evm_address).call() == 1
        assert evm.wnim_balance(addresses.evm_bridge, user.evm_address) == 1 * NIM
