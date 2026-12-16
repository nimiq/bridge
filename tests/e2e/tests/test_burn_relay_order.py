"""R-04: a relayer that holds back or reorders what it commits costs nothing.

The relayer holds the Nimiq oracle's key, so nothing on chain makes it commit records
promptly or in the source chain's order. Neither decides what releases: a target's
releases go in its own nonce order whatever order the roots commit its burns in, and
each burn pays once.

The honest relayer is stopped, and the `oracle-attest` fixture plays one that holds
back a victim's first burn while committing the burns after it, then commits that burn
last, out of the source chain's order. Releases through those roots are built by hand,
since the relayer's API serves proofs only through roots it wrote. Neither root is the
root of a prefix of the records, so the oracle-verifier flags both, and the sweep's I2
for them is expected, as in Y-14. This module has a bridge of its own for that reason.
"""

import pytest

from bridge_tool.burn_tree import compute_root, record_leaf, tree_path

from harness import oracle_chain, relayer_logs, stack, tamper, waits
from harness.actors import run_concurrently
from harness.probes import RelayerProbe

pytestmark = pytest.mark.oracle_compromise

NIM = 100_000  # luna per NIM


def commit(bridge_instance, nimiq, records: list[bytes]) -> int:
    """Write the root over `records`, in the order given; the index it landed at."""
    root = compute_root([record_leaf(r) for r in records])
    tamper.attest_root(bridge_instance["instance_dir"], root)
    index = oracle_chain.index_of_root(nimiq, bridge_instance["addresses"], root)
    assert index is not None, "the root is not in the oracle's history"
    return index


def through(nimiq, addresses, records: list[bytes], record: bytes, index: int):
    """`record` with its path through the root over `records` written at `index`."""
    leaves = [record_leaf(r) for r in records]
    ring = oracle_chain.oracle_ring(nimiq, addresses)
    return record, tree_path(leaves, records.index(record)) + ring.segment(index), index


@pytest.mark.usefixtures("bridge_instance")
class TestRelayOrder:
    def test_r04_held_back_and_reordered_burns_release_in_nonce_order_once(
        self, e2e_stack, bridge_instance, make_user
    ):
        addresses = bridge_instance["addresses"]
        evm, nimiq = e2e_stack["evm"], e2e_stack["nimiq"]
        bridge = addresses.nimiq_bridge
        victim, other = make_user(), make_user()
        run_concurrently([lambda: victim.mint(5), lambda: other.mint(2)])
        victim_before = oracle_chain.release_state(nimiq, bridge, victim.nimiq_address)
        other_before = oracle_chain.release_state(nimiq, bridge, other.nimiq_address)

        stack.stop_relayer()
        try:
            first = victim.burn_without_release(3)
            second = tamper.burn(
                evm.w3, victim, addresses.evm_bridge, victim.nimiq_address, 2, 2
            )
            others = other.burn_without_release(2)
            tree = oracle_chain.record_tree(evm, addresses)
            records = [r.record for r in tree.records]
            record = {
                tx: records[tree.positions_of(tx)[0]] for tx in (first, second, others)
            }

            # It holds back the victim's first burn, committing the burns after it.
            held_back = [r for r in records if r != record[first]]
            held_index = commit(bridge_instance, nimiq, held_back)
            proof = through(nimiq, addresses, held_back, record[others], held_index)
            tamper.wait_included(
                nimiq, tamper.release(nimiq, bridge, *proof, other.nimiq_key)
            )
            # The victim's second burn waits for their first; nobody else's does.
            args = (
                bridge,
                *through(nimiq, addresses, held_back, record[second], held_index),
            )
            assert tamper.WRONG_NONCE in tamper.refusal(*args)
            tamper.assert_dropped(nimiq, tamper.release(nimiq, *args, victim.nimiq_key))

            # It commits the held-back burn last, out of the source chain's order.
            reordered = held_back + [record[first]]
            reordered_index = commit(bridge_instance, nimiq, reordered)
            for tx in (first, second):
                proof = through(
                    nimiq, addresses, reordered, record[tx], reordered_index
                )
                tamper.wait_included(
                    nimiq, tamper.release(nimiq, bridge, *proof, victim.nimiq_key)
                )
        finally:
            stack.start_relayer()
            waits.wait_for_relayer_root(RelayerProbe())

        custody, nim, _ = victim_before
        assert oracle_chain.release_state(nimiq, bridge, victim.nimiq_address) == (
            custody - 7 * NIM,
            nim + 5 * NIM,
            2,
        )
        _, nim, _ = other_before
        assert nimiq.balance(other.nimiq_address) == nim + 2 * NIM
        assert nimiq.bridge_nonce(bridge, other.nimiq_address) == 1

        # Each burn paid once: through the honest root, every one is refused.
        oracle_chain.wait_for_covering_root(nimiq, evm, addresses, others)
        for tx in (first, second, others):
            proof = oracle_chain.proof_for(nimiq, evm, addresses, tx)
            args = (bridge, proof.record, proof.path, proof.oracle_index)
            assert tamper.WRONG_NONCE in tamper.refusal(*args)

        # The verifier flags both roots.
        result = stack.run_verifier(bridge_instance["instance_dir"])
        output = result.stdout + result.stderr
        assert result.returncode == 1, output
        assert relayer_logs.unexplained_oracle_indices(output) == {
            held_index,
            reordered_index,
        }, output
