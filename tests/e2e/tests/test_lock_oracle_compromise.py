"""Y-19: a header the EVM oracle's owner fabricates is flagged by the verifier.

With the relayer stopped, the owner stores the next macro header with another
history root. The oracle accepts it, since it checks a header's format, height,
timestamp and election link but not the validators' signatures (C-03). The
independent oracle-verifier, which passes on the honest deployment, compares
the stored block hash with the Nimiq block at that height and raises the alarm
(C-06).
"""

import re

import pytest

from bridge_tool.nimiq_transaction import blake2b_hash

from harness import evm_oracle_owner as owner
from harness import relayer_logs, stack, waits
from harness.configgen import FINALIZED_DEPTH

pytestmark = pytest.mark.adversarial


@pytest.mark.usefixtures("bridge_instance")
class TestLockOracleCompromise:
    def test_y19_fabricated_header_is_flagged_by_the_verifier(
        self, e2e_stack, bridge_instance, user
    ):
        addresses = bridge_instance["addresses"]
        instance_dir = bridge_instance["instance_dir"]
        evm = e2e_stack["evm"]
        nimiq = e2e_stack["nimiq"]
        oracle = evm.oracle(addresses.evm_oracle)

        user.mint(2)  # an honest transfer, which the verifier must account for
        [mint] = evm.mint_events(addresses.evm_bridge)
        # The verifier reads the chain this far behind its tip.
        waits.wait_for_evm_block(evm.w3, mint.blockNumber + FINALIZED_DEPTH)
        honest = stack.run_verifier(instance_dir)
        output = honest.stdout + honest.stderr
        assert honest.returncode == 0, output
        # The lock matched its mint: not pending, nonce used or unverifiable.
        assert relayer_logs.verifier_lock_counts(output) == (1, 1, 0, 0), output
        # The deployment's own changes, all reviewed: the oracle's OwnerChanged and
        # HeaderFormatSet, and the bridge's OwnershipTransferred, OracleSet,
        # NimiqBridgeAddressSet, NimiqNetworkIdSet and LockParserSet. That is every kind
        # the verifier reads but a nomination, so a filter topic that matches no log
        # shows as a lower count (X-08).
        assert relayer_logs.verifier_configuration_changes(output) == (7, 0), output
        assert "Could not tell whether a lock minted" not in output, output

        stack.stop_relayer()
        # A header the relayer sent before it stopped lands in the next block or
        # the one after.
        waits.wait_for_evm_block(evm.w3, evm.w3.eth.block_number + 2)
        height = oracle.functions.latestHeight().call() + waits.header_interval(oracle)
        waits.wait_for_nimiq_height(nimiq, height)
        real = nimiq.raw_macro_header(height)
        fake = owner.fabricated_header(real)

        receipt = owner.submit_header(evm.w3, oracle, fake)

        assert oracle.functions.latestHeight().call() == height
        [stored] = oracle.events.Submitted().process_receipt(receipt)
        assert bytes(stored.args.blockHash) == blake2b_hash(fake) != blake2b_hash(real)

        waits.wait_for_evm_block(evm.w3, receipt.blockNumber + FINALIZED_DEPTH)
        flagged = stack.run_verifier(instance_dir)
        output = flagged.stdout + flagged.stderr
        assert flagged.returncode == 1, output
        assert re.search(
            rf"FabricatedHeader {{ index: {stored.args.index}, height: {height},",
            output,
        ), output
