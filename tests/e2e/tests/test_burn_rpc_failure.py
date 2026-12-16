"""Y-17: a relayer RPC endpoint fails or times out mid-relay (D-05, D-06, D-07).

Each test reroutes one of the relayer's RPC URLs through a fault-injecting proxy on the
host, breaks that endpoint mid-relay, and asserts the two facts the plan asks for: the
cursor never advances past a failed range, and the recovered relay publishes the burn's
root exactly once. The CLI and the probes keep talking to the chains directly, so the
burn is on chain the whole time: delayed, never lost.

The EVM test fails `eth_getLogs` at the JSON-RPC layer (D-05), and the receipts the
relayer reads a refused block's logs from, so it cannot read the first block that may
hold the oracle's logs, and the error leaves the cursor there; the same pinned range is
rescanned once the RPC heals. The Nimiq tests break the oracle update at three points.
Refusing new connections at the TCP layer, while existing tunnels stay up, fails the
update before it is sent; the re-attempt goes through the crash-recovery gate and writes
the root once. Dropping the connection right after the node accepted the update, before
a block includes it, makes the relayer reconnect and wait on the same transaction
(D-06). Answering the update without passing it on leaves it never included: the relayer
resubmits it, fails loudly once its wait runs out, and the next update writes the root
once (D-07).
"""

import pytest

from harness import oracle_chain, relayer_logs, rpc_fault, stack, waits

pytestmark = pytest.mark.recovery

NIM = 100_000  # luna per NIM
# The wait the relayer gives an oracle update in the never-included test: the shortest it
# allows, which still leaves room for the resubmission 30 s in.
UPDATE_WAIT_SECS = 60


def assert_released(nimiq, addresses, user, burn_tx, burn_nim):
    nim_before = nimiq.balance(user.nimiq_address)
    user.release(burn_tx)
    assert nimiq.balance(user.nimiq_address) - nim_before == burn_nim * NIM


@pytest.mark.usefixtures("bridge_instance")
class TestBurnRpcFailure:
    def test_y17_evm_rpc_fails_for_a_block_range(
        self, e2e_stack, bridge_instance, user
    ):
        """D-05: every log query errors. The cursor must pin at the failed block,
        proven by repeated holds at one height, and the recovery must rescan from
        that same block, publishing the delayed burn exactly once."""
        addresses = bridge_instance["addresses"]
        nimiq = e2e_stack["nimiq"]
        evm = e2e_stack["evm"]
        burn_nim = 4

        user.mint(burn_nim)
        with rpc_fault.EvmRpcProxy() as proxy, rpc_fault.relayer_reconfigured(
            bridge_instance["instance_dir"], addresses, evm_rpc_url=proxy.container_url
        ) as relayer:
            published_before = relayer.root()["record_count"]
            hashes_before = nimiq.oracle_hashes(addresses.nimiq_oracle)

            proxy.fail(*rpc_fault.LOG_READS)
            burn_tx = user.burn_without_release(burn_nim)
            burn_block = evm.w3.eth.get_transaction_receipt(burn_tx)["blockNumber"]

            # Two holds prove the cursor is pinned, not merely slow: consecutive
            # failed-scan errors must name the same block.
            waits.poll_until(
                lambda: len(
                    relayer_logs.cursor_hold_blocks(stack.logs("relayer", tail=4000))
                )
                >= 2,
                timeout=120,
                desc="the relayer to hold the cursor across failed scans",
            )
            holds = relayer_logs.cursor_hold_blocks(stack.logs("relayer", tail=4000))
            assert len(set(holds)) == 1, f"cursor moved between failed scans: {holds}"
            pinned = holds[0]
            assert (
                pinned <= burn_block
            ), f"cursor pinned at {pinned}, past the unscanned burn at {burn_block}"
            # Delayed, not lost, and nothing published through a failing RPC.
            assert relayer.root()["record_count"] == published_before
            assert nimiq.oracle_hashes(addresses.nimiq_oracle) == hashes_before

            proxy.heal()
            oracle_chain.wait_for_covering_root(nimiq, evm, addresses, burn_tx)
            waits.poll_until(
                lambda: relayer.root()["record_count"] == published_before + 1,
                timeout=60,
                desc="the recovered relayer to record the publish",
            )

            # The whole incident, from the logs: every scan either advanced
            # contiguously or retried its pinned start, never a skip, and the pinned
            # range is the one that finally covered the burn.
            ranges = relayer_logs.scanned_ranges_in_order(
                stack.logs("relayer", tail=4000)
            )
            assert relayer_logs.scan_starts_are_gapless(
                ranges
            ), f"a scan skipped past a failed range: {ranges}"
            assert any(
                start == pinned and end >= burn_block for start, end in ranges
            ), f"no successful scan from the pinned block {pinned}: {ranges}"

            assert_released(nimiq, addresses, user, burn_tx, burn_nim)
            oracle_chain.assert_each_record_relayed_exactly_once(nimiq, evm, addresses)

    def test_y17_nimiq_rpc_down_during_oracle_update(
        self, e2e_stack, bridge_instance, user
    ):
        """The oracle update dials a dead Nimiq RPC, so it fails before it is sent.
        The failure is loud, the record stays stored with the cursor held, and once
        the RPC returns the re-attempted update writes one new root, never two."""
        addresses = bridge_instance["addresses"]
        nimiq = e2e_stack["nimiq"]
        evm = e2e_stack["evm"]
        burn_nim = 3

        user.mint(burn_nim)
        with rpc_fault.NimiqRpcProxy() as proxy, rpc_fault.relayer_reconfigured(
            bridge_instance["instance_dir"],
            addresses,
            nimiq_rpc_url=proxy.container_url,
        ) as relayer:
            published_before = relayer.root()["record_count"]
            hashes_before = nimiq.oracle_hashes(addresses.nimiq_oracle)
            writes_before = len(nimiq.oracle_writes(addresses.nimiq_oracle))

            proxy.refuse_new_connections()
            burn_tx = user.burn_without_release(burn_nim)
            burn_block = evm.w3.eth.get_transaction_receipt(burn_tx)["blockNumber"]

            # The EVM side is healthy, so the record must be stored...
            waits.poll_until(
                lambda: relayer_logs.stored_in(
                    stack.logs("relayer", tail=4000), burn_block
                ),
                timeout=120,
                desc="the relayer to store the record while Nimiq is unreachable",
            )
            # ...and the oracle update must fail loudly, not stall silently.
            waits.poll_until(
                lambda: "Error processing EVM blocks"
                in stack.logs("relayer", tail=4000),
                timeout=120,
                desc="the oracle update to fail against the dead Nimiq RPC",
            )
            assert proxy.refused_connects > 0, "the relayer never dialed Nimiq"
            assert (
                nimiq.oracle_hashes(addresses.nimiq_oracle) == hashes_before
            ), "a root landed while the Nimiq RPC was unreachable"

            proxy.restore()
            # The re-attempt re-runs the same range: it waits out the window for an
            # in-flight update before submitting, so allow for that plus inclusion.
            oracle_chain.wait_for_covering_root(
                nimiq, evm, addresses, burn_tx, timeout=240
            )
            writes_after = len(nimiq.oracle_writes(addresses.nimiq_oracle))
            assert (
                writes_after == writes_before + 1
            ), "the recovered update wrote more than one new root"

            assert_released(nimiq, addresses, user, burn_tx, burn_nim)
            # The release doubled as a quiet window: a retry loop about to write the
            # root again has had time to.
            assert len(nimiq.oracle_writes(addresses.nimiq_oracle)) == writes_after
            assert relayer.root()["record_count"] == published_before + 1
            oracle_chain.assert_each_record_relayed_exactly_once(nimiq, evm, addresses)

    def test_y17_nimiq_connection_drops_after_an_oracle_update_is_sent(
        self, e2e_stack, bridge_instance, user
    ):
        """D-06: the connection drops right after the node accepted the oracle update,
        before a block includes it. The relayer reconnects and waits on the same
        transaction, and the root is written once."""
        addresses = bridge_instance["addresses"]
        nimiq = e2e_stack["nimiq"]
        evm = e2e_stack["evm"]
        burn_nim = 2

        user.mint(burn_nim)
        with rpc_fault.NimiqWsProxy() as proxy, rpc_fault.relayer_reconfigured(
            bridge_instance["instance_dir"],
            addresses,
            nimiq_rpc_url=proxy.container_url,
        ) as relayer:
            published_before = relayer.root()["record_count"]
            writes_before = len(nimiq.oracle_writes(addresses.nimiq_oracle))

            proxy.drop_after_send()
            burn_tx = user.burn_without_release(burn_nim)
            waits.poll_until(
                lambda: proxy.dropped > 0,
                timeout=180,
                desc="the relayer to send an oracle update and lose the connection",
            )
            proxy.heal()

            oracle_chain.wait_for_covering_root(nimiq, evm, addresses, burn_tx)
            waits.poll_until(
                lambda: relayer.root()["record_count"] == published_before + 1,
                timeout=120,
                desc="the relayer to record the publish",
            )
            logs = stack.logs("relayer", tail=4000)
            assert "Reconnected to the Nimiq RPC" in logs, logs
            assert proxy.sent, "the update never reached the node"
            assert len(nimiq.oracle_writes(addresses.nimiq_oracle)) == writes_before + 1

            assert_released(nimiq, addresses, user, burn_tx, burn_nim)
            assert len(nimiq.oracle_writes(addresses.nimiq_oracle)) == writes_before + 1
            oracle_chain.assert_each_record_relayed_exactly_once(nimiq, evm, addresses)

    def test_y17_an_oracle_update_is_never_included(
        self, e2e_stack, bridge_instance, user
    ):
        """D-07: the node answers the oracle update but never sees it, as when it drops
        it from its mempool, so no block includes it. The relayer resubmits it, the
        same bytes, then fails loudly once its wait runs out, recording nothing. The
        record stays stored, and the next update writes the root once."""
        addresses = bridge_instance["addresses"]
        nimiq = e2e_stack["nimiq"]
        evm = e2e_stack["evm"]
        burn_nim = 1

        user.mint(burn_nim)
        with rpc_fault.NimiqWsProxy() as proxy, rpc_fault.relayer_reconfigured(
            bridge_instance["instance_dir"],
            addresses,
            nimiq_rpc_url=proxy.container_url,
            evm_to_nimiq={
                "oracle_transaction_retry_count": 1,
                "oracle_transaction_wait_secs": UPDATE_WAIT_SECS,
            },
        ) as relayer:
            published_before = relayer.root()["record_count"]
            hashes_before = nimiq.oracle_hashes(addresses.nimiq_oracle)
            writes_before = len(nimiq.oracle_writes(addresses.nimiq_oracle))

            proxy.swallow_sends()
            burn_tx = user.burn_without_release(burn_nim)
            waits.poll_until(
                lambda: "Timed out after" in stack.logs("relayer", tail=4000),
                timeout=UPDATE_WAIT_SECS + 180,
                desc="the never-included oracle update to fail loudly",
            )
            assert len(proxy.swallowed) == 2, proxy.swallowed
            assert len(set(proxy.swallowed)) == 1, "the resubmission changed the bytes"
            assert nimiq.oracle_hashes(addresses.nimiq_oracle) == hashes_before
            assert relayer.root()["record_count"] == published_before

            proxy.heal()
            # The next cycle's crash-recovery gate first waits for the update it may have
            # left in flight, then submits.
            oracle_chain.wait_for_covering_root(
                nimiq, evm, addresses, burn_tx, timeout=240
            )
            writes_after = len(nimiq.oracle_writes(addresses.nimiq_oracle))
            assert writes_after == writes_before + 1

            assert_released(nimiq, addresses, user, burn_tx, burn_nim)
            assert len(nimiq.oracle_writes(addresses.nimiq_oracle)) == writes_after
            assert relayer.root()["record_count"] == published_before + 1
            oracle_chain.assert_each_record_relayed_exactly_once(nimiq, evm, addresses)
