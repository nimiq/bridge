"""Y-14: a compromised Nimiq oracle owner drains at most custody, and is detected.

The owner key can write any root; nothing on chain prevents it (C-01). The attacker
writes the root of a one-record tree over a burn nobody made and releases it: every
release check passes, but a release never pays out more than the bridge holds. The
attacker takes all but 1 NIM, then a release for more than the remainder is refused
with nothing moved (C-02). The 1 NIM is what makes that refusal tell: from an empty
bridge, a partial payout would move nothing either. Draining to exactly zero, and the
bridge outliving it, is core-rs's to test (N-23). The independent oracle-verifier,
which recomputes every written root from the EVM oracle's logs, alarms on both
fabricated roots (C-06). The autouse invariant sweep, its supply-monitor cousin, must
flag the release with no burn behind it (I2); the `oracle_compromise` marker turns
that into the pass condition.

The attack goes through the `oracle-attest` fixture and a hand-built release, never
the CLI: neither a root nobody's records produce nor its proof is something the CLI
exposes.
"""

import pytest

from bridge_tool.burn_tree import record_leaf

from harness import oracle_chain, relayer_logs, stack, tamper

pytestmark = pytest.mark.oracle_compromise

NIM = 100_000  # luna per NIM


def attest(bridge_instance, nimiq, record: bytes) -> int:
    """Write the root of a one-record tree over `record`; the index it landed at."""
    addresses = bridge_instance["addresses"]
    root = record_leaf(record)
    tamper.attest_root(bridge_instance["instance_dir"], root)
    index = oracle_chain.index_of_root(nimiq, addresses, root)
    assert index is not None, "the fabricated root is not in the oracle's history"
    return index


@pytest.mark.usefixtures("bridge_instance")
class TestOracleCompromise:
    def test_y14_compromised_owner_drain_is_bounded_and_detected(
        self, e2e_stack, bridge_instance, user
    ):
        addresses = bridge_instance["addresses"]
        nimiq = e2e_stack["nimiq"]
        bridge = addresses.nimiq_bridge

        # Locked custody on top of the creation seed, so the bound is about a real
        # balance.
        user.mint(1)
        custody, user_before, nonce = oracle_chain.release_state(
            nimiq, bridge, user.nimiq_address
        )
        assert nonce == 0

        # C-01: a fabricated burn releases, but only up to custody.
        drain = custody - 1 * NIM
        record = tamper.burn_record(addresses, user.nimiq_address, 1, drain)
        drain_index = attest(bridge_instance, nimiq, record)
        ring = oracle_chain.oracle_ring(nimiq, addresses)
        release = tamper.release(
            nimiq,
            bridge,
            record,
            ring.segment(drain_index),
            drain_index,
            user.nimiq_key,
        )
        tamper.wait_included(nimiq, release)
        assert oracle_chain.release_state(nimiq, bridge, user.nimiq_address) == (
            custody - drain,
            user_before + drain,
            1,
        )

        # C-02: a release of more than the remainder is refused; nothing moves.
        over = nimiq.balance(bridge) + 4 * NIM
        record = tamper.burn_record(addresses, user.nimiq_address, 2, over)
        over_index = attest(bridge_instance, nimiq, record)
        ring = oracle_chain.oracle_ring(nimiq, addresses)
        before = oracle_chain.release_state(nimiq, bridge, user.nimiq_address)
        args = (bridge, record, ring.segment(over_index), over_index)
        assert tamper.UNFUNDED in tamper.refusal(*args)
        tamper.assert_dropped(nimiq, tamper.release(nimiq, *args, user.nimiq_key))
        assert oracle_chain.release_state(nimiq, bridge, user.nimiq_address) == before

        # C-06: the verifier alarms on exactly the fabricated roots.
        result = stack.run_verifier(bridge_instance["instance_dir"])
        output = result.stdout + result.stderr
        assert result.returncode == 1, (
            f"oracle-verifier did not flag the fabricated roots "
            f"(rc={result.returncode}):\n{output}"
        )
        assert relayer_logs.unexplained_oracle_indices(output) == {
            drain_index,
            over_index,
        }, output
