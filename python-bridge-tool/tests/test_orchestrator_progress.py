"""The optional progress callback on the bridge flows.

A caller shows a transfer as it runs, so the events must arrive in order and while the flow is
still running, not once it has returned.
"""

import logging

import pytest

from bridge_tool import BURN_STEPS, LOCK_STEPS, MINT_STEPS, RELEASE_STEPS
from bridge_tool.conversion import LUNA_PER_NIM
from bridge_tool.errors import BridgeOrchestratorError
from bridge_tool.progress import emit

from .burn_fixtures import forwarded, tx_hash, written
from .test_burn_flow import TARGET, FakeEvm, FakeMonitor, FakeNimiq, make_flow, relayer_proof
from .test_lock_flow import DESTINATION, Flow


class Recorder:
    def __init__(self) -> None:
        self.events: list[tuple[str, str]] = []
        self.data: dict[tuple[str, str], dict] = {}

    def __call__(self, step: str, state: str, data: dict) -> None:
        self.events.append((step, state))
        self.data[step, state] = data


def whole(*steps: str) -> list[tuple[str, str]]:
    """The events of `steps` run to the end, one after the other."""
    return [(step, state) for step in steps for state in ("start", "done")]


def lock_flow() -> Flow:
    flow = Flow()
    flow.nimiq_client.on_send = flow.nimiq_client.include
    return flow


def test_step_keys_are_unique_across_the_flows():
    steps = LOCK_STEPS + MINT_STEPS + BURN_STEPS + RELEASE_STEPS
    assert len(set(steps)) == len(steps)


class TestEmit:
    def test_without_a_callback(self):
        emit(None, "lock_check", "start")

    def test_an_error_in_the_callback_is_logged_and_dropped(self, caplog):
        def broken(step, state, data):
            raise RuntimeError("the page is gone")

        with caplog.at_level(logging.WARNING, logger="bridge_tool.progress"):
            emit(broken, "lock_check", "start")
        assert "progress callback failed" in caplog.text


class TestLockAndMint:
    async def test_a_lock_reports_its_steps_and_hash(self):
        progress = Recorder()
        result = await lock_flow().execute_lock_flow(DESTINATION, 100_000, progress=progress)
        assert progress.events == whole(*LOCK_STEPS)
        assert progress.data["lock_nonce", "done"] == {"nonce": result["nonce"]}
        assert progress.data["lock_send", "done"] == {"nimiq_tx_hash": result["nimiq_tx_hash"]}
        assert progress.data["lock_final", "done"] == {
            "macro_block_number": result["macro_block_number"],
            "mintable_at_block": result["mintable_at_block"],
        }

    async def test_without_wait_the_lock_ends_once_sent(self):
        progress = Recorder()
        await lock_flow().execute_lock_flow(DESTINATION, 100_000, wait=False, progress=progress)
        assert progress.events == whole(*LOCK_STEPS[:-1])

    async def test_a_mint_reports_its_steps_and_a_prefixed_hash(self):
        flow, progress = lock_flow(), Recorder()
        locked = await flow.execute_lock_flow(DESTINATION, 100_000)
        result = await flow.execute_mint_flow(locked["nimiq_tx_hash"], progress=progress)
        assert progress.events == whole(*MINT_STEPS)
        assert progress.data["mint_send", "done"]["evm_tx_hash"] == "0x" + result["evm_tx_hash"]

    async def test_a_refused_lock_never_reports_its_check_done(self):
        progress = Recorder()
        with pytest.raises(BridgeOrchestratorError):
            await lock_flow().execute_lock_flow("0x1234", 100_000, progress=progress)
        assert progress.events == [("lock_check", "start")]


class TestBurnAndRelease:
    async def test_a_burn_reports_its_steps_and_hash(self):
        progress = Recorder()
        result = await make_flow().execute_burn_flow(
            TARGET, amount_luna=LUNA_PER_NIM, progress=progress
        )
        assert progress.events == whole(*BURN_STEPS)
        assert progress.data["burn_send", "done"] == {"evm_tx_hash": result["evm_tx_hash"]}

    async def test_the_hash_arrives_while_the_burn_is_unconfirmed(self):
        evm, progress = FakeEvm(), Recorder()
        seen = []
        wait_for_burn = evm.wait_for_burn

        def waiting(tx_hash):
            seen.extend(progress.events)
            return wait_for_burn(tx_hash)

        evm.wait_for_burn = waiting
        await make_flow(evm=evm).execute_burn_flow(
            TARGET, amount_luna=LUNA_PER_NIM, progress=progress
        )
        assert seen == [*whole(*BURN_STEPS[:-1]), ("burn_confirm", "start")]

    async def test_a_reverted_burn_never_reports_confirmation(self):
        evm, progress = FakeEvm(), Recorder()
        evm.status = 0
        with pytest.raises(BridgeOrchestratorError, match="reverted"):
            await make_flow(evm=evm).execute_burn_flow(
                TARGET, amount_luna=LUNA_PER_NIM, progress=progress
            )
        assert progress.events[-1] == ("burn_confirm", "start")

    async def test_a_release_reports_each_step_once_however_often_it_polls(self):
        nimiq, progress = FakeNimiq(written(5)), Recorder()
        nimiq.unwritten_reads = 2
        monitor = FakeMonitor([relayer_proof()])
        result = await make_flow(nimiq, monitor=monitor).execute_release_flow(
            tx_hash(0), oracle_delay=0, progress=progress
        )
        assert monitor.calls == 3
        assert progress.events == whole(*RELEASE_STEPS)
        assert progress.data["release_send", "done"] == {"nimiq_tx_hash": result["nimiq_tx_hash"]}

    async def test_a_self_relayed_release_reports_the_same_steps(self):
        progress = Recorder()
        flow = make_flow(FakeNimiq(written(5)), FakeEvm(forwarded()))
        await flow.execute_release_flow(tx_hash(0), self_relay=True, progress=progress)
        assert progress.events == whole(*RELEASE_STEPS)
