"""Y-27: lock-direction faults the relayer must ride out.

The relayer stores Nimiq macro headers in the EVM oracle, which takes only the next
height it stores, so it can fall behind but never skip one. Each test breaks that relay a
different way while a lock waits for its header: the relayer is killed partway through
a `submitMany` backlog, the EVM RPC refuses its transactions, or a duplicate relayer
with the same key races it for every height. Each time the lock still mints exactly
once, and the oracle-verifier finds every stored header to be the Nimiq block at its
height and every mint paired with its lock.
"""

import pytest

from harness import configgen, rpc_fault, stack, waits
from harness.configgen import FINALIZED_DEPTH
from harness.epochs import BLOCKS_PER_BATCH, next_election
from harness.probes import RelayerProbe

pytestmark = pytest.mark.recovery

# Headers the relayer falls behind by before it restarts, and sends per transaction:
# three transactions, so two are still to come when the first is stored. The backlog spans
# an epoch and a half from an election block: the node keeps the checkpoints of only its
# latest epochs, and a relayer further behind halts until an operator gives it a node that
# has them.
BACKLOG_HEADERS = 6
HEADERS_PER_SUBMIT = 2


def assert_verified(evm, instance_dir) -> None:
    """The oracle-verifier passes: every header the oracle stored is the Nimiq block
    at its height, and every mint pays its lock."""
    waits.wait_for_evm_block(evm.w3, evm.w3.eth.block_number + FINALIZED_DEPTH)
    result = stack.run_verifier(instance_dir)
    assert result.returncode == 0, result.stdout + result.stderr


def assert_minted_once(evm, bridge_address: str, destination: str, nonces: int) -> None:
    """`destination` minted exactly nonces 1..`nonces`, each once."""
    minted = [
        int(log.args.nonce)
        for log in evm.mint_events(bridge_address)
        if log.args.destination == destination
    ]
    assert minted == list(range(1, nonces + 1)), f"{destination} minted {minted}"


@pytest.mark.usefixtures("bridge_instance")
class TestLockFaults:
    # The fault strikes a backlog of headers an epoch and a half long.
    @pytest.mark.skipif(
        stack.ELECTION_BLOCKS_ONLY, reason="needs an EVM oracle of every macro block"
    )
    def test_y27_relayer_killed_during_a_submitmany_backlog(
        self, e2e_stack, bridge_instance, user
    ):
        """The relayer is killed partway through its backlog: the first `submitMany`
        is stored and two are still to send, the next of which may already be in the
        mempool. Restarted, it reads the oracle's height and goes on from there."""
        addresses = bridge_instance["addresses"]
        instance_dir = bridge_instance["instance_dir"]
        evm = e2e_stack["evm"]
        nimiq = e2e_stack["nimiq"]
        oracle = evm.oracle(addresses.evm_oracle)

        try:
            # The relayer stops once the oracle holds an election block. The node
            # prunes the checkpoints of the epoch after it only when it takes the
            # election block after next, 64 blocks past the end of the backlog, so the
            # relayer restarts with every header it needs still on the node. Stopped
            # later in an epoch, the backlog could end at that election block, and the
            # relayer would halt on its first header (D-18).
            elections: list[int] = []

            def at_election() -> bool:
                height = oracle.functions.latestHeight().call()
                elections.append(height)
                return next_election(height) == height

            waits.poll_until(
                at_election,
                timeout=300,
                interval=0.5,
                desc="the EVM oracle to store an election block",
            )
            stack.stop_relayer()
            # A header the relayer sent before it stopped lands in the next block or
            # the one after.
            waits.wait_for_evm_block(evm.w3, evm.w3.eth.block_number + 2)
            lock = user.lock(2)
            start = oracle.functions.latestHeight().call()
            backlog_end = elections[-1] + BACKLOG_HEADERS * BLOCKS_PER_BATCH
            waits.wait_for_nimiq_height(nimiq, backlog_end)

            configgen.render_relayer_config(
                instance_dir,
                addresses,
                nimiq_to_evm={"max_headers_per_submit": HEADERS_PER_SUBMIT},
            )
            stack.start_relayer()
            # Kill it once the first batch is stored, with two more to send.
            first_batch = start + HEADERS_PER_SUBMIT * BLOCKS_PER_BATCH
            waits.poll_until(
                lambda: oracle.functions.latestHeight().call() == first_batch,
                timeout=180,
                interval=0.1,
                desc="the relayer to store the first batch of its backlog",
            )
            stack.kill_relayer()

            stack.start_relayer()
            waits.wait_for_oracle_height(evm, addresses.evm_oracle, backlog_end)
        finally:
            configgen.render_relayer_config(instance_dir, addresses)
            stack.start_relayer()
            waits.wait_for_relayer_root(RelayerProbe())

        user.mint_lock(lock)
        assert_minted_once(evm, addresses.evm_bridge, user.evm_address, 1)
        assert_verified(evm, bridge_instance["instance_dir"])

    def test_y27_evm_rpc_refuses_the_relayers_transactions(
        self, e2e_stack, bridge_instance, user
    ):
        """The EVM RPC refuses every header the relayer sends while a lock becomes
        final. Nothing is stored meanwhile; once the RPC takes them again, the
        relayer sends the missed headers in order and the lock mints."""
        addresses = bridge_instance["addresses"]
        evm = e2e_stack["evm"]
        oracle = evm.oracle(addresses.evm_oracle)

        with rpc_fault.EvmRpcProxy() as proxy, rpc_fault.relayer_reconfigured(
            bridge_instance["instance_dir"], addresses, evm_rpc_url=proxy.container_url
        ):
            proxy.fail("eth_sendRawTransaction")
            # A header sent before the fault lands in the next block or the one after.
            waits.wait_for_evm_block(evm.w3, evm.w3.eth.block_number + 2)
            held = oracle.functions.latestHeight().call()

            lock = user.lock(2)
            waits.poll_until(
                lambda: proxy.failed_requests.count("eth_sendRawTransaction") >= 2,
                timeout=180,
                desc="the relayer to send headers through the refusing RPC",
            )
            assert oracle.functions.latestHeight().call() == held

            proxy.heal()
            user.mint_lock(lock)

        assert_minted_once(evm, addresses.evm_bridge, user.evm_address, 1)
        assert_verified(evm, bridge_instance["instance_dir"])

    def test_y27_a_lock_mints_while_two_relayers_race_the_evm_oracle(
        self, e2e_stack, bridge_instance, user, start_rival
    ):
        """A duplicate relayer with the same key sends every header the first one
        does, so each height is raced for, and their submissions compete for the
        key's nonces too. The oracle stores each height once, and locks proven
        through the headers either one stored mint once."""
        addresses = bridge_instance["addresses"]
        evm = e2e_stack["evm"]

        start_rival()
        # One after the other: a lock takes its destination's next nonce when it
        # is made.
        for _ in range(2):
            user.mint(1)

        assert_minted_once(evm, addresses.evm_bridge, user.evm_address, 2)
        assert_verified(evm, bridge_instance["instance_dir"])
