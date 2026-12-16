"""Y-20: a lock made while the relayer is down across an epoch boundary still mints.

The EVM oracle takes every macro header in order. While the relayer is down
nothing is stored, and the lock's epoch closes. Once it is back, the relayer
submits the backlog, several headers per transaction, the header of the macro
block that covers the lock among them, and the lock mints against that block.
"""

import pytest

from harness import stack, waits
from harness.actors import parse_field
from harness.epochs import BLOCKS_PER_BATCH, next_election, next_macro
from harness.probes import RelayerProbe

pytestmark = [
    pytest.mark.recovery,
    # An oracle of election blocks has no backlog within an epoch to catch up on.
    pytest.mark.skipif(
        stack.ELECTION_BLOCKS_ONLY, reason="needs an EVM oracle of every macro block"
    ),
]

NIM = 100_000  # luna per NIM


@pytest.mark.usefixtures("bridge_instance")
class TestLockRelayerOutage:
    def test_y20_lock_across_a_relayer_outage_over_an_epoch_boundary_mints(
        self, e2e_stack, bridge_instance, user
    ):
        addresses = bridge_instance["addresses"]
        evm = e2e_stack["evm"]
        nimiq = e2e_stack["nimiq"]
        oracle = evm.oracle(addresses.evm_oracle)

        stack.stop_relayer()
        try:
            tx_hash = user.lock(6)
            lock_block = int(nimiq.transaction(tx_hash)["blockNumber"])
            covering = next_macro(lock_block)
            boundary = next_election(lock_block)
            waits.wait_for_nimiq_height(nimiq, boundary + BLOCKS_PER_BATCH)
            stalled = oracle.functions.latestHeight().call()
            assert stalled < covering, "a header was stored while the relayer was down"
        finally:
            stack.start_relayer()
            waits.wait_for_relayer_root(RelayerProbe())

        waits.wait_for_oracle_height(
            evm, addresses.evm_oracle, boundary + BLOCKS_PER_BATCH
        )
        minted = user.mint_lock(tx_hash)
        assert int(parse_field(minted, "macro_block_number")) == covering
        assert evm.wnim_balance(addresses.evm_bridge, user.evm_address) == 6 * NIM

        submitted = oracle.events.Submitted().get_logs(
            from_block=addresses.evm_start_block
        )
        [sent_with] = [
            e.transactionHash for e in submitted if e.args.height == covering
        ]
        assert [e.transactionHash for e in submitted].count(
            sent_with
        ) > 1, "the covering header went up alone, not with the backlog"
