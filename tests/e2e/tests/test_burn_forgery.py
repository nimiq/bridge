"""K1, K3 and a foreign signer: releases forged by an unprivileged user are dropped.

Each forgery passes every release check but the one under test, so that check alone is
what stops it, and each is broadcast straight to Nimiq, skipping the CLI's own checks:

  * **K1.** `forward` is permissionless, so an EOA forwards 44 bytes that make, with
    its 20-byte source, a 64-byte record: the left half anything, the right half the
    leaf of a forged burn naming the bridge as its source. Were leaves hashed once,
    that record's leaf would be an inner node over the forged leaf, and the forged burn
    would prove. Leaves are hashed twice, so the path lands one hash short.
  * **K3.** A second Nimiq bridge on the same oracle and source contract, as a
    redeployment makes, starts with empty nonces. A burn names the bridge that may
    release it, so the second bridge cannot release the first one's burns.
  * **The release is signed by its target.** A stranger's signature over the target's
    burn is refused, whether the release pays the target or the stranger.
"""

import secrets

import pytest

from bridge_tool.address import bytes_to_nimiq_address, nimiq_address_to_bytes
from bridge_tool.bridge_tx_builder import address_of, public_key_of
from bridge_tool.burn_tree import Burn, PathNode, fold, record_leaf
from bridge_tool.nimiq_transaction import blake2b_hash

from harness import oracle_chain, tamper

pytestmark = pytest.mark.adversarial

NIM = 100_000  # luna per NIM


@pytest.mark.usefixtures("bridge_instance")
class TestForgery:
    def test_k1_a_44_byte_forward_cannot_forge_a_release(
        self, e2e_stack, bridge_instance, user
    ):
        addresses = bridge_instance["addresses"]
        nimiq = e2e_stack["nimiq"]
        evm = e2e_stack["evm"]

        # A burn nobody made, releasable by the user in every respect but its proof:
        # the bridge as source, the right chain and Nimiq bridge, the user's next nonce,
        # and half of what the bridge holds.
        before = oracle_chain.release_state(
            nimiq, addresses.nimiq_bridge, user.nimiq_address
        )
        forged = tamper.burn_record(
            addresses, user.nimiq_address, before[2] + 1, before[0] // 2
        )
        leaf = record_leaf(forged)

        data = bytes(12) + leaf
        forward_tx, source = tamper.forward(evm.w3, addresses.evm_oracle, data)
        record = bytes.fromhex(source.removeprefix("0x")) + data
        assert len(record) == 64

        index = oracle_chain.wait_for_covering_root(nimiq, evm, addresses, forward_tx)
        host = oracle_chain.proof_for(nimiq, evm, addresses, forward_tx, index)
        assert host.record == record

        # The forward is an inner node over the forged leaf, but the tree commits it
        # double-hashed: the forged path folds to one hash below the record's leaf.
        left = PathNode(record[:32], True)
        assert fold(leaf, [left]) == blake2b_hash(record)
        assert host.leaf == blake2b_hash(blake2b_hash(record))
        path = [left, *host.path]

        args = (addresses.nimiq_bridge, forged, path, index)
        assert tamper.WRONG_PATH in tamper.refusal(*args)
        tamper.assert_dropped(nimiq, tamper.release(nimiq, *args, user.nimiq_key))
        assert (
            oracle_chain.release_state(
                nimiq, addresses.nimiq_bridge, user.nimiq_address
            )
            == before
        )

    def test_k3_a_burn_naming_another_nimiq_bridge_is_not_released_there(
        self, e2e_stack, bridge_instance, user
    ):
        addresses = bridge_instance["addresses"]
        nimiq = e2e_stack["nimiq"]
        evm = e2e_stack["evm"]
        burn_nim = 3

        other = tamper.second_bridge(bridge_instance["instance_dir"], addresses)

        user.mint(burn_nim)
        burn_tx = user.burn_without_release(burn_nim)
        oracle_chain.wait_for_covering_root(nimiq, evm, addresses, burn_tx)
        proof = oracle_chain.proof_for(nimiq, evm, addresses, burn_tx)
        burn = Burn.parse(proof.record)
        assert burn.nimiq_bridge == nimiq_address_to_bytes(addresses.nimiq_bridge)

        # The other bridge shares the oracle, so the proof holds there too; it can pay
        # the amount, and the burn's nonce is the next one there as well.
        other_before = oracle_chain.release_state(nimiq, other, user.nimiq_address)
        assert other_before[0] >= burn.amount_luna
        assert other_before[2] + 1 == burn.nonce
        before = oracle_chain.release_state(
            nimiq, addresses.nimiq_bridge, user.nimiq_address
        )

        args = (other, proof.record, proof.path, proof.oracle_index)
        assert tamper.WRONG_BRIDGE in tamper.refusal(*args)
        tamper.assert_dropped(nimiq, tamper.release(nimiq, *args, user.nimiq_key))
        assert (
            oracle_chain.release_state(nimiq, other, user.nimiq_address) == other_before
        )
        assert (
            oracle_chain.release_state(
                nimiq, addresses.nimiq_bridge, user.nimiq_address
            )
            == before
        )

        # The bridge the burn names releases it.
        user.release(burn_tx)
        bridge, nim, nonce = oracle_chain.release_state(
            nimiq, addresses.nimiq_bridge, user.nimiq_address
        )
        assert (before[0] - bridge, nim - before[1], nonce) == (
            burn_nim * NIM,
            burn_nim * NIM,
            burn.nonce,
        )
        # The other bridge still holds the same and still waits for nonce 1.
        assert nimiq.balance(other) == other_before[0]
        assert nimiq.bridge_nonce(other, user.nimiq_address) == other_before[2]

    def test_a_release_signed_by_anyone_but_the_target_is_refused(
        self, e2e_stack, bridge_instance, user
    ):
        addresses = bridge_instance["addresses"]
        nimiq = e2e_stack["nimiq"]
        evm = e2e_stack["evm"]
        burn_nim = 2

        stranger_key = secrets.token_hex(32)
        stranger = bytes_to_nimiq_address(
            address_of(public_key_of(bytes.fromhex(stranger_key)))
        )

        user.mint(burn_nim)
        burn_tx = user.burn_without_release(burn_nim)
        oracle_chain.wait_for_covering_root(nimiq, evm, addresses, burn_tx)
        proof = oracle_chain.proof_for(nimiq, evm, addresses, burn_tx)

        before = oracle_chain.release_state(
            nimiq, addresses.nimiq_bridge, user.nimiq_address
        )
        stranger_before = nimiq.balance(stranger)
        forged = [
            tamper.release(
                nimiq,
                addresses.nimiq_bridge,
                proof.record,
                proof.path,
                proof.oracle_index,
                stranger_key,
                recipient=recipient,
            )
            for recipient in (user.nimiq_address, stranger)
        ]
        tamper.assert_dropped(nimiq, *forged)
        assert (
            oracle_chain.release_state(
                nimiq, addresses.nimiq_bridge, user.nimiq_address
            )
            == before
        )
        assert nimiq.balance(stranger) == stranger_before

        # The target's own signature releases it.
        user.release(burn_tx)
        _, nim, nonce = oracle_chain.release_state(
            nimiq, addresses.nimiq_bridge, user.nimiq_address
        )
        assert (nim - before[1], nonce) == (burn_nim * NIM, before[2] + 1)
