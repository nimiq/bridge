"""Y-13: two relayers write to one Nimiq oracle (R-05, R-06).

An operator may run a duplicate relayer by mistake: same keys, same contracts, its own
database. The Nimiq oracle accepts every update its owner signs, so each relayer writes
every root it computes: a root lands at two indices, and a lagging relayer may write a
shorter prefix after a longer one. Neither may cost anything, nor alarm the verifier,
since timing alone decides whether a shorter prefix lands. Every value written must
still be the root of a record prefix, and a burn under a root written twice has a valid
proof through each index, of which consensus pays only one, by the target's nonce.

The duplicate also races the first relayer for the EVM oracle and its owner's nonce.
Every mint happens before it starts, so only the burn direction is asserted.
"""

import dataclasses
import io

import pytest

from bridge_tool.bridge_tx_builder import BLAKE2B_PATH
from bridge_tool.burn_tree import fold, record_leaf

from harness import oracle_chain, relayer_logs, stack, tamper, waits
from harness.actors import parse_field, run_concurrently

pytestmark = pytest.mark.concurrency

NIM = 100_000  # luna per NIM


def released_through(nimiq, tx_hash: str) -> int:
    """The oracle index a release proved through, read from its sender data on chain:
    the record, the path (variant, node count, left bits, siblings), then the index."""
    raw = nimiq.transaction(tx_hash)["senderData"].removeprefix("0x")
    data = io.BytesIO(bytes.fromhex(raw))
    data.read(_varint(data))
    variant, nodes = data.read(2)
    assert variant == BLAKE2B_PATH, f"release {tx_hash} carries proof variant {variant}"
    if nodes:
        data.read(_varint(data))
        data.read(32 * _varint(data))
    return _varint(data)


def _varint(data: io.BytesIO) -> int:
    value = shift = 0
    while (byte := data.read(1)[0]) & 0x80:
        value |= (byte & 0x7F) << shift
        shift += 7
    return value | byte << shift


@pytest.mark.usefixtures("bridge_instance")
class TestBurnRelayerRace:
    def test_y13_two_relayers_race_one_nimiq_oracle(
        self, e2e_stack, bridge_instance, make_user, start_rival
    ):
        addresses = bridge_instance["addresses"]
        relayer = bridge_instance["relayer"]
        nimiq = e2e_stack["nimiq"]
        evm = e2e_stack["evm"]
        users = [make_user() for _ in range(4)]
        first_nim, burns_nim = 1, [[3, 2], [5, 4], [7, 6], [9, 8]]

        # wNIM has no other faucet.
        funds = [sum(a) for a in burns_nim]
        funds[0] += first_nim
        run_concurrently([lambda u=u, n=n: u.mint(n) for u, n in zip(users, funds)])

        # One burn under a root only the first relayer wrote. A relayer publishes a root
        # once a macro block has finalized its update.
        first = users[0].burn_without_release(first_nim)
        records = len(oracle_chain.forwarded_records(evm, addresses))
        waits.poll_until(
            lambda: relayer.root()["record_count"] == records,
            timeout=180,
            desc="the first relayer to publish a root over the burn",
        )

        # The rival re-derives that burn from block 0 and writes the same root again.
        rival = start_rival()
        waits.poll_until(
            lambda: rival.root()["record_count"] == records,
            timeout=180,
            desc="the rival relayer to backfill and publish the same root",
        )
        [ours], [theirs] = relayer.proof(first), rival.proof(first)
        assert ours["merkle_root"] == theirs["merkle_root"]
        assert (
            ours["oracle_index"] < theirs["oracle_index"]
        ), "the rival did not write the root again"
        ring = oracle_chain.oracle_ring(nimiq, addresses)
        for served in (ours, theirs):
            record, path, index = tamper.served_proof(served)
            assert fold(record_leaf(record), list(path)) == ring.slot_value(index)

        # Released through the repeated root; the proof through the first then pays nothing.
        user = users[0]
        before = oracle_chain.release_state(
            nimiq, addresses.nimiq_bridge, user.nimiq_address
        )
        output = user.release(
            first,
            config_path=user.config_using_monitor(stack.RELAYER2_URL, addresses),
        )
        released = released_through(nimiq, parse_field(output, "Nimiq Release TX:"))
        assert released == theirs["oracle_index"], f"released through index {released}"
        args = (addresses.nimiq_bridge, *tamper.served_proof(ours))
        assert tamper.WRONG_NONCE in tamper.refusal(*args)
        tamper.assert_dropped(nimiq, tamper.release(nimiq, *args, user.nimiq_key))
        assert oracle_chain.release_state(
            nimiq, addresses.nimiq_bridge, user.nimiq_address
        ) == (before[0] - first_nim * NIM, before[1] + first_nim * NIM, before[2] + 1)

        # Concurrent burns, each relayed and released through one relayer's proofs or
        # the other's, while both race their updates for every new record.
        def via_rival(u):
            config = u.config_using_monitor(stack.RELAYER2_URL, addresses)
            return dataclasses.replace(u, config_path=config)

        clients = [u if k % 2 else via_rival(u) for k, u in enumerate(users)]
        nim_before = [nimiq.balance(u.nimiq_address) for u in users]
        nonce_before = [
            nimiq.bridge_nonce(addresses.nimiq_bridge, u.nimiq_address) for u in users
        ]

        def burns(client, amounts):
            for amount in amounts:
                client.burn(amount)

        run_concurrently(
            [lambda c=c, a=a: burns(c, a) for c, a in zip(clients, burns_nim)]
        )

        for u, amounts, nim, nonce in zip(users, burns_nim, nim_before, nonce_before):
            assert nimiq.balance(u.nimiq_address) - nim == sum(amounts) * NIM
            assert nimiq.bridge_nonce(
                addresses.nimiq_bridge, u.nimiq_address
            ) == nonce + len(amounts), f"{u.nimiq_address} was released other than once"

        # Both relayers catch up. Once neither has a write left, every value written is
        # a prefix root and the newest covers every record, whoever wrote it.
        record_count = len(oracle_chain.forwarded_records(evm, addresses))
        assert record_count == 1 + sum(map(len, burns_nim))
        for name, probe in (("first", relayer), ("rival", rival)):
            waits.poll_until(
                lambda p=probe: p.root()["record_count"] == record_count,
                timeout=180,
                desc=f"the {name} relayer to publish a root over every record",
            )
        sizes, _ = oracle_chain.oracle_prefix_sizes(nimiq, evm, addresses)
        assert sizes[-1] == record_count, f"the newest root is short: {sizes}"
        assert len(sizes) > len(set(sizes)), f"no root was written twice: {sizes}"

        # Whether the race landed a shorter prefix late is timing. A duplicate one
        # block behind lands one now, with the shared key: reported, no alarm (R-06).
        # A relayer commits whole blocks, and the concurrent burns may share one.
        instance_dir = bridge_instance["instance_dir"]
        tree = oracle_chain.record_tree(evm, addresses)
        last_block = tree.records[-1].block_number
        behind = sum(1 for r in tree.records if r.block_number < last_block)
        tamper.attest_root(instance_dir, tree.root(behind))
        result = stack.run_verifier(instance_dir)
        output = result.stdout + result.stderr
        assert result.returncode == 0, output
        assert len(sizes) in relayer_logs.shrunk_oracle_indices(output), output
