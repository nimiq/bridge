"""Y-28: a relayer that cannot do its job safely halts, and its process exits.

Retrying cannot fix a relayer pointed at the wrong contract or database, or holding
a key that does not own its oracle: each submission would fail, or worse, commit
records to the wrong oracle. So whichever worker finds the problem stops, and the
whole process exits 1 with it, the other worker too (D-18), for the operator's
supervisor to see. Seven tests start the relayer misconfigured one way each, and it
halts before it submits anything (X-12, X-20). Two take an oracle from under a running
relayer instead, and the worker that writes it halts once its next write fails.
After each, the oracles go back to their owners and the relayer starts again with
the plain configuration.

The hand-overs are configuration changes, which the oracle-verifier alarms on
until they are reviewed, even once undone (X-08). Every module deploys its own
contracts, so they stay on this module's: a verifier run in any other module does
not see them, and one added here after them would alarm.
"""

from dataclasses import replace

import pytest

from harness import configgen, deploy, oracle_chain, stack, tamper, waits
from harness import evm_oracle_owner as owner
from harness.configgen import (
    EVM_DEPLOYER_ADDRESS,
    EVM_DEPLOYER_KEY,
    EVM_RELAYER_KEY,
    NIMIQ_FAUCET_ADDRESS,
    NIMIQ_FAUCET_KEY,
)
from harness.probes import RelayerProbe

pytestmark = pytest.mark.recovery

HALT_TIMEOUT = 180


def exited(timeout: float = HALT_TIMEOUT) -> str:
    """Waits for the relayer process to exit 1, and returns what it logged."""
    code = waits.wait_for_exit(
        stack.relayer_exit_code, timeout, desc="the relayer to halt"
    )
    logs = stack.logs("relayer", tail=400)
    assert code == 1, logs
    return logs


def same_address(a: str, b: str) -> bool:
    """Whether two user-friendly Nimiq addresses are the same, however spaced."""
    return a.replace(" ", "").upper() == b.replace(" ", "").upper()


def restart(instance_dir, addresses) -> None:
    configgen.render_relayer_config(instance_dir, addresses)
    stack.start_relayer()
    waits.wait_for_relayer_root(RelayerProbe())


def halted(instance_dir, addresses, configured=None, **settings) -> str:
    """Starts the relayer with `configured` addresses, the instance's if None, and
    `settings` for `configgen.render_relayer_config`; waits for its process to exit
    1, then starts it again with the plain config. Returns what the halted one
    logged."""
    try:
        configgen.render_relayer_config(
            instance_dir, configured or addresses, **settings
        )
        stack.start_relayer()
        return exited()
    finally:
        restart(instance_dir, addresses)


@pytest.mark.usefixtures("bridge_instance")
class TestRelayerHalts:
    def test_y28_an_evm_oracle_address_holding_no_oracle_halts(self, bridge_instance):
        addresses = bridge_instance["addresses"]
        logs = halted(
            bridge_instance["instance_dir"],
            addresses,
            nimiq_to_evm={"evm_oracle_address": addresses.evm_bridge},
        )
        assert "holds no EvmOracle" in logs, logs

    def test_y28_a_key_that_does_not_own_the_evm_oracle_halts(self, bridge_instance):
        logs = halted(
            bridge_instance["instance_dir"],
            bridge_instance["addresses"],
            nimiq_to_evm={"evm_private_key": EVM_DEPLOYER_KEY},
        )
        assert "does not own the EVM oracle" in logs, logs

    def test_y28_an_evm_oracle_anchored_on_a_checkpoint_halts(
        self, e2e_stack, bridge_instance
    ):
        """An oracle anchored on a checkpoint would refuse every header. Its constructor
        refuses one, so this one is told the checkpoint is its chain's genesis; the
        relayer, which reads the genesis from its node, halts."""
        evm = e2e_stack["evm"]
        nimiq = e2e_stack["nimiq"]
        instance_dir = bridge_instance["instance_dir"]
        addresses = bridge_instance["addresses"]
        policy = nimiq.policy_constants()
        checkpoint = nimiq.last_election_block() + policy["blocksPerBatch"]
        waits.wait_for_nimiq_height(nimiq, checkpoint)
        # The relayer's key deploys it, so that the relayer owns it; the relayer is
        # stopped meanwhile, so the deployment does not race its next submission for
        # the key's nonce.
        stack.stop_relayer()
        try:
            oracle = deploy.deploy_evm_oracle(
                evm.w3,
                nimiq.raw_macro_header(checkpoint),
                {**policy, "genesisBlockNumber": checkpoint},
            )
        except BaseException:
            restart(instance_dir, addresses)
            raise
        assert evm.oracle(oracle).functions.anchorHeight().call() == checkpoint

        logs = halted(
            instance_dir,
            addresses,
            nimiq_to_evm={"evm_oracle_address": oracle},
            # A configured EVM bridge mints against its own oracle only, so the relayer
            # would refuse this oracle before the worker checks its anchor.
            with_evm_bridge=False,
        )
        reason = f"the oracle's anchor {checkpoint} is not an election block"
        assert reason in logs, logs

    def test_y28_a_nimiq_oracle_address_holding_no_oracle_halts(self, bridge_instance):
        addresses = bridge_instance["addresses"]
        logs = halted(
            bridge_instance["instance_dir"],
            addresses,
            configured=replace(addresses, nimiq_oracle=addresses.nimiq_bridge),
        )
        assert "holds no oracle" in logs, logs

    def test_y28_a_key_that_does_not_own_the_nimiq_oracle_halts(self, bridge_instance):
        logs = halted(
            bridge_instance["instance_dir"],
            bridge_instance["addresses"],
            evm_to_nimiq={"nimiq_oracle_private_key": NIMIQ_FAUCET_KEY},
        )
        assert "does not own the Nimiq oracle" in logs, logs

    def test_y28_a_database_of_another_evm_oracle_halts(self, bridge_instance):
        """The database holds the burn records of the instance's EVM oracle; a
        worker reading another contract's logs must not add to them."""
        addresses = bridge_instance["addresses"]
        logs = halted(
            bridge_instance["instance_dir"],
            addresses,
            evm_to_nimiq={"evm_oracle_address": addresses.evm_bridge},
            # A configured EVM bridge forwards burns to its own oracle only, so the
            # relayer would refuse this oracle before the worker reads the database.
            with_evm_bridge=False,
        )
        assert "The database was written for another chain or oracle" in logs, logs

    def test_y28_an_evm_bridge_wired_to_another_nimiq_bridge_halts(
        self, bridge_instance
    ):
        """`GET /info` would send users' NIM to a Nimiq bridge the EVM bridge does
        not mint the locks of."""
        addresses = bridge_instance["addresses"]
        logs = halted(
            bridge_instance["instance_dir"],
            addresses,
            configured=replace(addresses, nimiq_bridge=addresses.nimiq_oracle),
        )
        assert "The configured contracts do not belong to one bridge" in logs, logs
        assert "bridges to the Nimiq bridge" in logs, logs

    def test_y28_the_header_relay_halts_once_the_evm_oracle_changes_hands(
        self, e2e_stack, bridge_instance
    ):
        """The oracle refuses the next header from a key that no longer owns it."""
        addresses = bridge_instance["addresses"]
        evm = e2e_stack["evm"]
        oracle = evm.oracle(addresses.evm_oracle)

        # Just after a header is stored, so the hand-over does not race the
        # relayer's next submission for the key's nonce.
        stored = oracle.functions.latestHeight().call()
        waits.wait_for_oracle_height(
            evm, addresses.evm_oracle, stored + waits.header_interval(oracle)
        )
        try:
            owner.hand_over(evm.w3, oracle, EVM_RELAYER_KEY, EVM_DEPLOYER_KEY)
            # The worker halts once its next header is refused, a whole header interval on.
            logs = exited(HALT_TIMEOUT + waits.header_interval(oracle))
            assert (
                "does not own the EVM oracle: ownership moved while the worker ran"
                in logs
            ), logs
        finally:
            try:
                if oracle.functions.owner().call() == EVM_DEPLOYER_ADDRESS:
                    owner.hand_over(evm.w3, oracle, EVM_DEPLOYER_KEY, EVM_RELAYER_KEY)
            finally:
                restart(bridge_instance["instance_dir"], addresses)

        halted_at = oracle.functions.latestHeight().call()
        waits.wait_for_oracle_height(
            evm, addresses.evm_oracle, halted_at + waits.header_interval(oracle)
        )

    def test_y28_the_burn_relay_halts_once_the_nimiq_oracle_changes_hands(
        self, e2e_stack, bridge_instance, user
    ):
        """An update signed by a key that no longer owns the oracle fails. The
        burn waits, and is relayed once the oracle is back with the relayer's key."""
        addresses = bridge_instance["addresses"]
        instance_dir = bridge_instance["instance_dir"]
        nimiq = e2e_stack["nimiq"]
        user.mint(2)
        relayer_key_owner = nimiq.account(addresses.nimiq_oracle)["owner"]

        try:
            tamper.hand_over_nimiq_oracle(instance_dir, NIMIQ_FAUCET_ADDRESS)
            burn = user.burn_without_release(1)
            logs = exited()
            assert "does not own the Nimiq oracle: ownership moved to" in logs, logs
        finally:
            try:
                owner_now = nimiq.account(addresses.nimiq_oracle)["owner"]
                if same_address(owner_now, NIMIQ_FAUCET_ADDRESS):
                    # The fixture signs with the config's oracle key.
                    configgen.render_relayer_config(
                        instance_dir,
                        addresses,
                        evm_to_nimiq={"nimiq_oracle_private_key": NIMIQ_FAUCET_KEY},
                    )
                    tamper.hand_over_nimiq_oracle(instance_dir, relayer_key_owner)
            finally:
                restart(instance_dir, addresses)

        oracle_chain.wait_for_covering_root(nimiq, e2e_stack["evm"], addresses, burn)
        user.release(burn)
