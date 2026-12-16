"""Y-25: a nonce front-run, both ways (architecture § 4.3).

Neither a lock nor a burn checks that its nonce is the redeemer's next, so an attacker
can send dust naming a victim's redeemer and next nonce ahead of the victim's own
transfer, which the CLI then gives the same nonce. Were redemption open to anyone, the
attacker would redeem the dust first and the victim's transfer could never redeem. Only
the redeemer consents to a redemption, so the attacker cannot: the victim redeems their
own transfer, and the dust can never redeem. The sweep counts the dust as lost, not in
flight, and stays clean.
"""

import pytest
from web3.exceptions import ContractLogicError

from bridge_tool.address import nimiq_address_to_bytes
from bridge_tool.burn_tree import Burn

from harness import invariants, locks, oracle_chain, relayer_logs, stack, tamper, waits
from harness.actors import run_concurrently
from harness.configgen import FINALIZED_DEPTH

# The dust is lost by design; each test asserts exactly which.
pytestmark = [pytest.mark.adversarial, pytest.mark.loses_transfers]

NIM = 100_000  # luna per NIM
DUST = 1  # luna


def bare(tx_hash: str) -> str:
    return tx_hash.lower().removeprefix("0x")


@pytest.mark.usefixtures("bridge_instance")
class TestFrontRun:
    def test_y25_a_dust_lock_cannot_take_the_victims_mint(
        self, e2e_stack, bridge_instance, make_user
    ):
        addresses = bridge_instance["addresses"]
        evm, nimiq = e2e_stack["evm"], e2e_stack["nimiq"]
        bridge = evm.bridge(addresses.evm_bridge)
        victim, attacker = make_user(), make_user()
        nonce = bridge.functions.mintNonces(victim.evm_address).call() + 1

        dust = locks.send_lock(
            attacker.nimiq_key,
            addresses.nimiq_bridge,
            locks.LockData(
                nonce, victim.evm_address, evm.chain_id(), addresses.evm_bridge
            ),
            DUST,
        )
        own = victim.lock(3)
        assert locks.lock_data(nimiq, own).nonce == nonce

        # Only the destination mints: the attacker cannot redeem the dust first.
        call = locks.mint_call(attacker.config_path, dust)
        with pytest.raises(ContractLogicError, match="Caller is not the destination"):
            bridge.functions.mint(*call.args()).call({"from": attacker.evm_address})

        victim.mint_lock(own)
        assert evm.wnim_balance(addresses.evm_bridge, victim.evm_address) == 3 * NIM
        assert evm.wnim_balance(addresses.evm_bridge, attacker.evm_address) == 0

        # The nonce is spent: the dust never mints, not even by the victim.
        refused = victim.expect_failure("mint", dust)
        assert f"already consumed nonce {nonce}" in refused.stderr, refused.stderr
        call = locks.mint_call(victim.config_path, dust)
        with pytest.raises(ContractLogicError, match="Wrong nonce"):
            bridge.functions.mint(*call.args()).call({"from": victim.evm_address})

        result = invariants.sweep(nimiq, evm, addresses)
        assert result.violations == []
        assert not result.pending
        assert {bare(h): v for h, v in result.lost.locks.items()} == {bare(dust): DUST}

        # The verifier agrees: the dust's nonce is used, nothing is left to mint.
        [mint] = [
            e
            for e in evm.mint_events(addresses.evm_bridge)
            if e.args.destination == victim.evm_address
        ]
        waits.wait_for_evm_block(evm.w3, mint.blockNumber + FINALIZED_DEPTH)
        verified = stack.run_verifier(bridge_instance["instance_dir"])
        output = verified.stdout + verified.stderr
        assert verified.returncode == 0, output
        counts = relayer_logs.verifier_lock_counts(output)
        assert counts is not None and counts[2:] == (0, 1), output

    def test_y25_a_dust_burn_cannot_take_the_victims_release(
        self, e2e_stack, bridge_instance, make_user
    ):
        addresses = bridge_instance["addresses"]
        evm, nimiq = e2e_stack["evm"], e2e_stack["nimiq"]
        bridge = addresses.nimiq_bridge
        victim, attacker = make_user(), make_user()
        run_concurrently([lambda: victim.mint(5), lambda: attacker.mint(1)])
        nonce = nimiq.bridge_nonce(bridge, victim.nimiq_address) + 1

        dust = tamper.burn(
            evm.w3,
            attacker,
            addresses.evm_bridge,
            victim.nimiq_address,
            nonce,
            "0.00001",
        )
        own = victim.burn_without_release(5)
        oracle_chain.wait_for_covering_root(nimiq, evm, addresses, own)
        target = nimiq_address_to_bytes(victim.nimiq_address)
        for tx_hash in (dust, own):
            burned = Burn.parse(
                oracle_chain.proof_for(nimiq, evm, addresses, tx_hash).record
            )
            assert (burned.target, burned.nonce) == (target, nonce)

        # Only the target signs its release: the attacker's is dropped.
        before = oracle_chain.release_state(nimiq, bridge, victim.nimiq_address)
        attacker_nim = nimiq.balance(attacker.nimiq_address)
        proof = oracle_chain.proof_for(nimiq, evm, addresses, dust)
        tamper.assert_dropped(
            nimiq,
            tamper.release(
                nimiq,
                bridge,
                proof.record,
                proof.path,
                proof.oracle_index,
                attacker.nimiq_key,
            ),
        )
        assert oracle_chain.release_state(nimiq, bridge, victim.nimiq_address) == before
        assert nimiq.balance(attacker.nimiq_address) == attacker_nim

        victim.release(own)
        custody, nim, _ = before
        assert oracle_chain.release_state(nimiq, bridge, victim.nimiq_address) == (
            custody - 5 * NIM,
            nim + 5 * NIM,
            nonce,
        )

        # The nonce is spent: the dust never releases, even signed by the victim.
        proof = oracle_chain.proof_for(nimiq, evm, addresses, dust)
        args = (bridge, proof.record, proof.path, proof.oracle_index)
        assert tamper.WRONG_NONCE in tamper.refusal(*args)

        result = invariants.sweep(nimiq, evm, addresses)
        assert result.violations == []
        assert not result.pending
        lost = {bare(k.split(":")[0]): v for k, v in result.lost.burns.items()}
        assert lost == {bare(dust): DUST}
