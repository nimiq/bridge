"""Y-29: an EVM oracle of election blocks, as `bridge-tool deploy` makes on Ethereum.

The oracle stores a header every epoch, so it takes only the election blocks,
and the relayer submits nothing else. A lock mints against the election block
that closes its epoch, which the CLI waits for, and the oracle-verifier finds
every stored header to be the Nimiq block at its height. The relayer's `GET /info`
gives the epoch as the header interval. The module deploys its instance so
whatever `E2E_ORACLE_HEADERS` says.
"""

import pytest

from harness import stack, waits
from harness.actors import parse_field
from harness.configgen import FINALIZED_DEPTH
from harness.epochs import BLOCKS_PER_EPOCH, GENESIS, next_election, next_macro
from harness.probes import RelayerProbe

pytestmark = pytest.mark.happy_path

ORACLE_HEADERS = "election"

NIM = 100_000  # luna per NIM


@pytest.mark.usefixtures("bridge_instance")
class TestLockElectionBlocks:
    def test_y29_a_lock_mints_against_the_election_block_of_its_epoch(
        self, e2e_stack, bridge_instance, user
    ):
        addresses = bridge_instance["addresses"]
        evm = e2e_stack["evm"]
        nimiq = e2e_stack["nimiq"]
        oracle = evm.oracle(addresses.evm_oracle)
        assert oracle.functions.blocksPerEpoch().call() == BLOCKS_PER_EPOCH
        assert oracle.functions.headerInterval().call() == BLOCKS_PER_EPOCH
        assert RelayerProbe().info()["evm"]["header_interval"] == BLOCKS_PER_EPOCH

        tx_hash = user.lock(3)
        lock_block = int(nimiq.transaction(tx_hash)["blockNumber"])
        election = next_election(lock_block)
        minted = user.mint_lock(tx_hash)
        assert int(parse_field(minted, "macro_block_number")) == next_macro(lock_block)
        assert int(parse_field(minted, "proven_at_block")) == election
        assert evm.wnim_balance(addresses.evm_bridge, user.evm_address) == 3 * NIM

        stored = [
            int(e.args.height)
            for e in oracle.events.Submitted().get_logs(
                from_block=addresses.evm_start_block
            )
        ]
        assert election in stored, stored
        assert all((h - GENESIS) % BLOCKS_PER_EPOCH == 0 for h in stored), stored

        waits.wait_for_evm_block(evm.w3, evm.w3.eth.block_number + FINALIZED_DEPTH)
        verified = stack.run_verifier(bridge_instance["instance_dir"])
        assert verified.returncode == 0, verified.stdout + verified.stderr
