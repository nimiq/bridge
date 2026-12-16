"""Y-06, Y-15, Y-08: the relayer is untrusted, and users can route around it.

The relayer transports proofs but attests nothing; only the oracle owner writes roots.

  * **Y-06 (R-01)** corrupts a sibling of a real proof. **Y-15 (R-02)** serves a burn
    that never happened, with a self-consistent proof whose root no oracle entry holds.
    The CLI folds every served path against the Nimiq oracle before signing, so it
    refuses both and broadcasts nothing; a client that skipped the check would have its
    release dropped by consensus, which recomputes the same fold. Both are asserted, and
    the real burn still releases afterwards. The CLI half waits out its own oracle sync
    loop (60 attempts, 5 s apart) before giving up, so these two are slow.
  * **Y-08 (R-03)** stops the relayer once a root covering the burn is attested, and the
    user still releases from public data alone: the record tree from the EVM oracle's
    `DataForwarded` logs, the buffer levels from the Nimiq oracle's own updates. The
    rebuild must agree byte for byte with what the relayer served.
"""

import pytest

from harness import oracle_chain, stack, tamper, waits
from harness.probes import RelayerProbe

pytestmark = pytest.mark.adversarial

NIM = 100_000  # luna per NIM
REFUSED = "still does not hold the value the relayer's path"


def wait_for_served_proof(relayer, tx_hash: str) -> list:
    waits.poll_until(
        lambda: relayer.proof(tx_hash),
        timeout=120,
        desc=f"the relayer to serve a proof for {tx_hash}",
    )
    return relayer.proof(tx_hash)


@pytest.mark.usefixtures("bridge_instance")
class TestUntrustedRelayer:
    def test_y06_tampered_proof_is_rejected(self, e2e_stack, bridge_instance, user):
        """R-01: a corrupted path is refused by the CLI and dropped by consensus."""
        addresses = bridge_instance["addresses"]
        nimiq = e2e_stack["nimiq"]
        evm = e2e_stack["evm"]
        burn_nim = 4

        user.mint(burn_nim)
        burn_tx = user.burn_without_release(burn_nim)
        oracle_chain.wait_for_covering_root(nimiq, evm, addresses, burn_tx)
        served = wait_for_served_proof(bridge_instance["relayer"], burn_tx)

        before = oracle_chain.release_state(
            nimiq, addresses.nimiq_bridge, user.nimiq_address
        )
        supply_before = evm.wnim_total_supply(addresses.evm_bridge)

        with tamper.TamperingProxy() as proxy:
            hostile_config = user.config_using_monitor(proxy.url, addresses)
            result = user.expect_failure("release", burn_tx, config_path=hostile_config)
            assert proxy.tampered_requests, "the CLI never fetched a proof to tamper"
        assert (
            REFUSED in result.stdout + result.stderr
        ), f"release failed, but not at the oracle check:\n{result.stderr}"

        # A client that skipped the check: consensus folds the same path and drops it.
        args = (addresses.nimiq_bridge,)
        args += tamper.served_proof(tamper.flip_first_sibling(served)[0])
        assert tamper.WRONG_PATH in tamper.refusal(*args)
        tamper.assert_dropped(nimiq, tamper.release(nimiq, *args, user.nimiq_key))

        assert (
            oracle_chain.release_state(
                nimiq, addresses.nimiq_bridge, user.nimiq_address
            )
            == before
        )
        assert evm.wnim_total_supply(addresses.evm_bridge) == supply_before

        # The burn is not stranded: an honest proof still releases it.
        user.release(burn_tx)
        bridge, nim, nonce = oracle_chain.release_state(
            nimiq, addresses.nimiq_bridge, user.nimiq_address
        )
        assert nim - before[1] == burn_nim * NIM
        assert nonce == before[2] + 1

    def test_y15_proof_for_a_burn_that_never_happened_is_rejected(
        self, e2e_stack, bridge_instance, user
    ):
        """R-02: a fabricated burn the oracle never attested moves nothing."""
        addresses = bridge_instance["addresses"]
        nimiq = e2e_stack["nimiq"]
        evm = e2e_stack["evm"]
        burn_nim = 5

        # A real burn gives the relayer a genuine proof to fabricate from.
        user.mint(burn_nim)
        burn_tx = user.burn_without_release(burn_nim)
        oracle_chain.wait_for_covering_root(nimiq, evm, addresses, burn_tx)
        fabricated = tamper.fabricate_absent_burn(
            wait_for_served_proof(bridge_instance["relayer"], burn_tx)
        )

        # Independent of the CLI: no oracle entry was ever written with the served root.
        forged_root = bytes.fromhex(fabricated[0]["merkle_root"])
        assert (
            oracle_chain.index_of_root(nimiq, addresses, forged_root) is None
        ), "the oracle holds the fabricated root; Y-15 needs one it never attested"

        before = oracle_chain.release_state(
            nimiq, addresses.nimiq_bridge, user.nimiq_address
        )
        supply_before = evm.wnim_total_supply(addresses.evm_bridge)

        with tamper.TamperingProxy(tamper=tamper.fabricate_absent_burn) as proxy:
            hostile_config = user.config_using_monitor(proxy.url, addresses)
            result = user.expect_failure("release", burn_tx, config_path=hostile_config)
            assert proxy.tampered_requests, "the CLI never fetched a proof to fabricate"
        assert (
            REFUSED in result.stdout + result.stderr
        ), f"release failed, but not at the oracle check:\n{result.stderr}"

        args = (addresses.nimiq_bridge, *tamper.served_proof(fabricated[0]))
        assert tamper.WRONG_PATH in tamper.refusal(*args)
        tamper.assert_dropped(nimiq, tamper.release(nimiq, *args, user.nimiq_key))

        assert (
            oracle_chain.release_state(
                nimiq, addresses.nimiq_bridge, user.nimiq_address
            )
            == before
        )
        assert evm.wnim_total_supply(addresses.evm_bridge) == supply_before

        user.release(burn_tx)
        _, nim, nonce = oracle_chain.release_state(
            nimiq, addresses.nimiq_bridge, user.nimiq_address
        )
        assert nim - before[1] == burn_nim * NIM
        assert nonce == before[2] + 1

    def test_y08_self_relay_without_the_operator(
        self, e2e_stack, bridge_instance, user
    ):
        """R-03: with a root attested and the relayer gone, the user releases alone."""
        addresses = bridge_instance["addresses"]
        nimiq = e2e_stack["nimiq"]
        evm = e2e_stack["evm"]
        burn_nim = 6

        user.mint(burn_nim)
        burn_tx = user.burn_without_release(burn_nim)
        # The relayer's last useful act: attesting a root that covers this burn.
        oracle_chain.wait_for_covering_root(nimiq, evm, addresses, burn_tx)

        _, nim_before, nonce_before = oracle_chain.release_state(
            nimiq, addresses.nimiq_bridge, user.nimiq_address
        )

        stack.stop_relayer()
        try:
            with pytest.raises(Exception):
                RelayerProbe().root()  # the proof API is genuinely gone

            output = user.release(burn_tx, self_relay=True)
            assert "Proof Source:     self-relay" in output
        finally:
            # Leave the stack as we found it for anything that runs after.
            stack.start_relayer()
            waits.wait_for_relayer_root(RelayerProbe())

        _, nim, nonce = oracle_chain.release_state(
            nimiq, addresses.nimiq_bridge, user.nimiq_address
        )
        assert nim - nim_before == burn_nim * NIM
        assert nonce == nonce_before + 1

    def test_y08_local_tree_matches_the_relayers(
        self, e2e_stack, bridge_instance, user
    ):
        """The rebuild is only an escape hatch if it agrees byte for byte."""
        addresses = bridge_instance["addresses"]
        nimiq = e2e_stack["nimiq"]
        evm = e2e_stack["evm"]
        relayer = bridge_instance["relayer"]
        burn_nim = 2

        user.mint(burn_nim)
        burn_tx = user.burn_without_release(burn_nim)
        waits.poll_until(
            lambda: relayer.root()["record_count"]
            == len(oracle_chain.forwarded_records(evm, addresses)),
            timeout=180,
            desc="the relayer to publish a root over every forwarded record",
        )

        root = relayer.root()
        tree = oracle_chain.record_tree(evm, addresses)
        assert tree.root().hex() == root["merkle_root"].removeprefix("0x")

        rebuilt = oracle_chain.proof_for(
            nimiq, evm, addresses, burn_tx, index=root["oracle_index"]
        )
        served = relayer.proof(burn_tx)
        assert len(served) == 1, f"one burn forwards one record, served {len(served)}"
        assert tamper.served_proof(served[0]) == (
            rebuilt.record,
            rebuilt.path,
            rebuilt.oracle_index,
        )

        _, nim_before, _ = oracle_chain.release_state(
            nimiq, addresses.nimiq_bridge, user.nimiq_address
        )
        user.release(burn_tx, self_relay=True)
        assert nimiq.balance(user.nimiq_address) - nim_before == burn_nim * NIM
