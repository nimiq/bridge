"""Tests for the job runner, its single-flight rule, and progress streaming."""

import asyncio
import inspect
import json
import logging

import pytest
from bridge_tool.errors import BridgeOrchestratorError, TransferFailedError
from bridge_tool.lock_flow import NotYetMintable
from bridge_tool.orchestrator import BridgeOrchestrator

from bridge_web.events import DONE, LOG, SENT, STEP, STOPPED
from bridge_web.jobs import (
    CANCELLED,
    FAILED,
    RUNNING,
    SUCCEEDED,
    WAITING,
    JobBusyError,
    JobRunner,
    UnfinishedTransferError,
    UnknownJobError,
)
from bridge_web.progress import BRIDGE_TOOL_LOGGER

from .conftest import OTHER_EVM, OWN_EVM, OWN_NIMIQ

LOCK = {"evm_address": OWN_EVM, "amount_luna": 50_000, "redeem": True}
BURN = {"nimiq_address": OWN_NIMIQ, "amount_luna": 50_000, "redeem": True}
HASH = "ab" * 32


@pytest.fixture
def runner():
    runner = JobRunner()
    runner.start()
    yield runner
    runner.stop()


def _install_flow(runner, flow):
    """Replace the orchestrator call with a stand-in coroutine.

    ``_execute`` is the single seam between the runner's plumbing and
    ``bridge_tool``, so overriding it exercises everything the runner owns
    without a network.
    """
    runner._execute = flow


async def _await_completion(runner, job, timeout=5.0):
    """Wait for a job's stream to close, which happens after status is final."""

    async def wait():
        position = 0
        while not job.bus.closed:
            batch = await job.bus.wait_for_events(since=position, timeout=0.2)
            position += len(batch)

    await asyncio.wait_for(wait(), timeout=timeout)


async def test_a_successful_job_reports_done(runner, config):
    async def flow(job, config):
        return {"evm_tx_hash": "0xabc", "status": "completed"}

    _install_flow(runner, flow)
    job = runner.submit("lock", LOCK, config)
    await _await_completion(runner, job)

    assert job.status == SUCCEEDED
    assert job.result["evm_tx_hash"] == "0xabc"
    assert job.finished_at is not None
    terminal = [e for e in job.bus.snapshot() if e.type == DONE]
    assert len(terminal) == 1


async def test_a_result_with_web3_types_stays_serializable(runner, config):
    """web3 hands back HexBytes; to_json() feeds /api/jobs and the history."""
    from hexbytes import HexBytes

    async def flow(job, config):
        return {"evm_tx_hash": "0xabc", "raw_transaction": HexBytes(b"\xde\xad")}

    _install_flow(runner, flow)
    job = runner.submit("burn", BURN, config)
    await _await_completion(runner, job)

    assert job.result["raw_transaction"] == "0xdead"
    json.dumps(job.to_json())  # must not raise


async def test_a_failing_job_reports_the_error(runner, config):
    async def flow(job, config):
        raise RuntimeError("oracle never synced")

    _install_flow(runner, flow)
    job = runner.submit("burn", BURN, config)
    await _await_completion(runner, job)

    assert job.status == FAILED
    assert "oracle never synced" in job.error
    errors = [e for e in job.bus.snapshot() if e.type == STOPPED]
    assert "oracle never synced" in errors[0].data["message"]


async def test_progress_callback_becomes_step_events(runner, config):
    async def flow(job, config):
        progress = runner._progress(job)
        progress("lock_check", "start", {})
        progress("lock_check", "done", {"amount_luna": 100})
        return {"status": "completed"}

    _install_flow(runner, flow)
    job = runner.submit("lock", LOCK, config)
    await _await_completion(runner, job)

    steps = [e for e in job.bus.snapshot() if e.type == STEP]
    assert [(e.data["step"], e.data["state"]) for e in steps] == [
        ("lock_check", "start"),
        ("lock_check", "done"),
    ]
    assert steps[1].data["data"]["amount_luna"] == 100


async def test_step_events_arrive_while_the_job_is_still_running(runner, config):
    """The whole point: progress must stream, not land in a burst at the end."""
    release = asyncio.Event()
    observed = {}

    async def flow(job, config):
        progress = runner._progress(job)
        progress("lock_final", "start", {})
        observed["seen_during"] = list(job.bus.snapshot())
        observed["status_during"] = job.status
        await release.wait()
        progress("lock_final", "done", {"macro_block_number": 1024})
        return {"status": "completed"}

    _install_flow(runner, flow)
    job = runner.submit("lock", LOCK, config)

    # Poll from the server loop while the job thread is parked mid-flow.
    streamed = await job.bus.wait_for_events(since=0, timeout=5)
    assert [e.data["step"] for e in streamed if e.type == STEP] == ["lock_final"]
    assert job.status == RUNNING

    runner._loop.call_soon_threadsafe(release.set)
    await _await_completion(runner, job)

    assert observed["status_during"] == RUNNING
    assert job.status == SUCCEEDED


async def test_bridge_tool_logs_are_forwarded_and_tagged_with_the_step(runner, config):
    async def flow(job, config):
        progress = runner._progress(job)
        progress("mint_oracle", "start", {})
        logging.getLogger(f"{BRIDGE_TOOL_LOGGER}.evm_client").info(
            "Oracle at height 5, need 9; waiting (attempt 2/30)"
        )
        return {"status": "completed"}

    _install_flow(runner, flow)
    job = runner.submit("lock", LOCK, config)
    await _await_completion(runner, job)

    logs = [e for e in job.bus.snapshot() if e.type == LOG]
    assert any("attempt 2/30" in e.data["message"] for e in logs)
    assert logs[0].data["step"] == "mint_oracle"
    assert logs[0].data["source"] == "log"


async def test_forwarded_logs_are_redacted(runner, config):
    secret = "0x" + "ab" * 32

    async def flow(job, config):
        logging.getLogger(BRIDGE_TOOL_LOGGER).info("key is %s", secret)
        return {"status": "completed"}

    _install_flow(runner, flow)
    job = runner.submit("lock", LOCK, config)
    await _await_completion(runner, job)

    logs = [e for e in job.bus.snapshot() if e.type == LOG]
    assert logs, "expected a forwarded log record"
    assert all(secret not in e.data["message"] for e in logs)


async def test_bare_prints_are_captured(runner, config):
    async def flow(job, config):
        print("\n✓ Bridge transaction submitted!")
        print("  Waiting for confirmation...")
        return {"status": "completed"}

    _install_flow(runner, flow)
    job = runner.submit("burn", BURN, config)
    await _await_completion(runner, job)

    printed = [e for e in job.bus.snapshot() if e.type == LOG and e.data["source"] == "stdout"]
    assert any("Bridge transaction submitted" in e.data["message"] for e in printed)


async def test_log_handler_is_detached_after_the_job(runner, config):
    async def flow(job, config):
        return {"status": "completed"}

    _install_flow(runner, flow)
    job = runner.submit("lock", LOCK, config)
    await _await_completion(runner, job)

    # A leaked handler would forward later jobs' logs into a closed stream.
    assert logging.getLogger(BRIDGE_TOOL_LOGGER).handlers == []


async def test_only_one_job_runs_at_a_time(runner, config):
    release = asyncio.Event()

    async def flow(job, config):
        await release.wait()
        return {"status": "completed"}

    _install_flow(runner, flow)
    first = runner.submit("lock", LOCK, config)

    with pytest.raises(JobBusyError, match=first.id):
        runner.submit("burn", BURN, config)

    assert runner.is_busy() is True
    runner._loop.call_soon_threadsafe(release.set)
    await _await_completion(runner, first)
    assert runner.is_busy() is False


async def test_a_new_job_is_accepted_once_the_previous_finished(runner, config):
    async def flow(job, config):
        return {"status": "completed"}

    _install_flow(runner, flow)
    first = runner.submit("lock", LOCK, config)
    await _await_completion(runner, first)

    second = runner.submit("burn", BURN, config)
    await _await_completion(runner, second)

    assert second.id != first.id
    assert second.status == SUCCEEDED


async def test_cancelling_marks_the_job_cancelled(runner, config):
    started = asyncio.Event()

    async def flow(job, config):
        job.bus.publish(STEP, {"step": "lock_final", "state": "start"})
        runner._loop.call_soon_threadsafe(started.set)
        await asyncio.sleep(30)
        return {"status": "completed"}

    _install_flow(runner, flow)
    job = runner.submit("lock", LOCK, config)
    await asyncio.wait_for(job.bus.wait_for_events(since=0, timeout=5), timeout=5)

    runner.cancel_current()
    await _await_completion(runner, job)

    assert job.status == CANCELLED
    assert any(e.type == STOPPED and e.data["status"] == CANCELLED for e in job.bus.snapshot())


async def test_unknown_kind_is_rejected(runner, config):
    with pytest.raises(ValueError, match="Unknown job kind"):
        runner.submit("teleport", {}, config)


def test_get_raises_for_an_unknown_job(runner):
    with pytest.raises(UnknownJobError):
        runner.get("nope")


async def test_jobs_are_retrievable_by_id_and_recorded_newest_first(runner, config):
    async def flow(job, config):
        return {"status": "completed"}

    _install_flow(runner, flow)
    first = runner.submit("lock", LOCK, config)
    await _await_completion(runner, first)
    second = runner.submit("burn", BURN, config)
    await _await_completion(runner, second)

    assert runner.get(first.id) is first
    assert [r["id"] for r in runner.history.recent(limit=2)] == [second.id, first.id]


class _FakeOrchestrator:
    """Stands in for BridgeOrchestrator: records the calls, and fails where told to. Every call is
    held against the real method's signature, so a change there fails here."""

    def __init__(self):
        self.calls: list[tuple[str, tuple, dict]] = []
        self.errors: dict[str, Exception] = {}
        self.lock_result = {"nimiq_tx_hash": HASH, "nonce": 1, "status": "final"}

    def __call__(self, config):
        return self

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc_info):
        return False

    def _called(self, name, args, kwargs):
        method = getattr(BridgeOrchestrator, f"execute_{name}_flow")
        inspect.signature(method).bind(self, *args, **kwargs)
        self.calls.append((name, args, kwargs))
        if "on_sent" in kwargs:
            kwargs["on_sent"](HASH if name == "lock" else "0x" + HASH)
        kwargs["progress"](f"{name}_check", "start", {})
        if name in self.errors:
            raise self.errors[name]

    async def execute_lock_flow(self, *args, **kwargs):
        self._called("lock", args, kwargs)
        return self.lock_result

    async def execute_mint_flow(self, *args, **kwargs):
        self._called("mint", args, kwargs)
        return {"nimiq_tx_hash": args[0], "status": "minted", "evm_tx_hash": "cd" * 32}

    async def execute_burn_flow(self, *args, **kwargs):
        self._called("burn", args, kwargs)
        return {"evm_tx_hash": "0x" + HASH, "nonce": 1}

    async def execute_release_flow(self, *args, **kwargs):
        self._called("release", args, kwargs)
        return {"evm_tx_hash": args[0], "nimiq_tx_hash": "ef" * 32, "status": "released"}

    @property
    def names(self):
        return [name for name, _, _ in self.calls]


@pytest.fixture
def bridge(monkeypatch):
    fake = _FakeOrchestrator()
    monkeypatch.setattr("bridge_web.jobs.BridgeOrchestrator", fake)
    return fake


class TestFlows:
    async def run(self, runner, config, kind, params):
        job = runner.submit(kind, params, config)
        await _await_completion(runner, job)
        return job

    async def test_a_lock_goes_on_to_its_mint(self, runner, config, bridge):
        job = await self.run(runner, config, "lock", LOCK)

        assert bridge.names == ["lock", "mint"]
        assert bridge.calls[0][1] == (OWN_EVM, 50_000)
        assert bridge.calls[1][1] == (HASH,)
        assert job.status == SUCCEEDED
        assert job.result["status"] == "minted"
        # The mint flow leaves the prefix off; every explorer wants it.
        assert job.result["evm_tx_hash"] == "0x" + "cd" * 32
        assert runner.history.pending(job.scope) == []

    async def test_a_lock_for_another_address_stops_at_the_lock(self, runner, config, bridge):
        params = {**LOCK, "evm_address": OTHER_EVM, "redeem": False}
        job = await self.run(runner, config, "lock", params)

        assert bridge.names == ["lock"] and job.status == SUCCEEDED
        # Somebody still has to mint it, and until then its nonce is taken.
        assert [r["sent_hash"] for r in runner.history.pending(job.scope)] == [HASH]

    async def test_a_lock_not_known_to_be_final_is_not_minted(self, runner, config, bridge):
        bridge.lock_result = {"nimiq_tx_hash": HASH, "status": "broadcast", "warning": "node down"}
        job = await self.run(runner, config, "lock", LOCK)

        assert bridge.names == ["lock"] and job.status == FAILED
        assert "was sent" in job.error and "node down" in job.error
        assert job.sent_hash == HASH and job.result["nimiq_tx_hash"] == HASH

    async def test_a_lock_that_mints_hours_later_waits(self, runner, config, bridge):
        bridge.errors["mint"] = NotYetMintable("in about 9 h")
        job = await self.run(runner, config, "lock", LOCK)

        assert job.status == WAITING and job.error == "in about 9 h"
        [stopped] = [e for e in job.bus.snapshot() if e.type == STOPPED]
        assert stopped.data["status"] == WAITING
        assert [r["id"] for r in runner.history.pending(job.scope)] == [job.id]

        del bridge.errors["mint"]
        await self.run(runner, config, "mint", {"tx_hash": HASH})
        assert runner.history.pending(job.scope) == []

    async def test_a_burn_goes_on_to_its_release(self, runner, config, bridge):
        job = await self.run(runner, config, "burn", BURN)

        assert bridge.names == ["burn", "release"]
        _, args, kwargs = bridge.calls[0]
        assert args == (OWN_NIMIQ,)
        assert kwargs["amount_luna"] == 50_000 and kwargs["will_release"] is True
        assert bridge.calls[1][1] == ("0x" + HASH,)
        assert job.result["status"] == "released"

    async def test_a_burn_for_another_address_says_it_will_not_release(
        self, runner, config, bridge
    ):
        await self.run(runner, config, "burn", {**BURN, "redeem": False})

        assert bridge.names == ["burn"]
        assert bridge.calls[0][2]["will_release"] is False

    async def test_a_release_takes_the_hash_and_the_proof_source(self, runner, config, bridge):
        await self.run(runner, config, "release", {"tx_hash": HASH, "self_relay": True})

        [(name, args, kwargs)] = bridge.calls
        assert name == "release" and args == ("0x" + HASH,) and kwargs["self_relay"] is True

    async def test_the_hash_is_published_and_recorded_once_sent(self, runner, config, bridge):
        recorded = []
        save = runner.history.save
        runner.history.save = lambda record: (recorded.append(record), save(record))
        bridge.errors["lock"] = BridgeOrchestratorError("connection lost")
        job = await self.run(runner, config, "lock", LOCK)

        sent = [e for e in job.bus.snapshot() if e.type == SENT]
        assert [e.data["tx_hash"] for e in sent] == [HASH]
        # On record while the job still ran, not only once it ended.
        assert [(r["status"], r["sent_hash"]) for r in recorded] == [
            (RUNNING, HASH),
            (FAILED, HASH),
        ]


class TestTheNonceGuard:
    """Two unredeemed transfers to one destination carry one nonce, so only one ever redeems."""

    async def leave_unfinished(self, runner, config, bridge, kind="lock", params=LOCK):
        bridge.errors["mint" if kind == "lock" else "release"] = BridgeOrchestratorError("down")
        job = runner.submit(kind, params, config)
        await _await_completion(runner, job)
        assert job.status == FAILED
        return job

    @pytest.mark.parametrize("kind, params", [("lock", LOCK), ("burn", BURN)])
    async def test_a_second_transfer_to_the_destination_is_refused(
        self, runner, config, bridge, kind, params
    ):
        await self.leave_unfinished(runner, config, bridge, kind, params)
        with pytest.raises(UnfinishedTransferError, match=HASH):
            runner.submit(kind, params, config)
        assert bridge.names.count(kind) == 1

    async def test_another_destination_and_direction_are_free(self, runner, config, bridge):
        await self.leave_unfinished(runner, config, bridge)
        for kind, params in [("lock", {**LOCK, "evm_address": OTHER_EVM}), ("burn", BURN)]:
            await _await_completion(runner, runner.submit(kind, params, config))

    async def test_finishing_the_first_lifts_it(self, runner, config, bridge):
        await self.leave_unfinished(runner, config, bridge)
        bridge.errors.clear()
        for kind, params in [("mint", {"tx_hash": HASH}), ("lock", LOCK)]:
            job = runner.submit(kind, params, config)
            await _await_completion(runner, job)
            assert job.status == SUCCEEDED

    @pytest.mark.parametrize("failing", ["lock", "mint"])
    async def test_a_lock_that_failed_on_chain_leaves_nothing_unfinished(
        self, runner, config, bridge, failing
    ):
        bridge.errors[failing] = TransferFailedError("failed on Nimiq")
        job = runner.submit("lock", LOCK, config)
        await _await_completion(runner, job)
        assert job.status == FAILED and job.void is True
        assert runner.history.pending(job.scope) == []


async def test_cancelling_mid_send_says_the_transaction_may_be_out(runner, config):
    async def flow(job, config):
        runner._progress(job)("lock_send", "start", {})
        await asyncio.sleep(30)

    _install_flow(runner, flow)
    job = runner.submit("lock", LOCK, config)
    await job.bus.wait_for_events(since=0, timeout=5)
    runner.cancel_current()
    await _await_completion(runner, job)

    assert job.status == CANCELLED and "may be on the chain" in job.error


async def test_job_to_json_includes_the_step_plan(runner, config):
    async def flow(job, config):
        return {}

    _install_flow(runner, flow)
    job = runner.submit("burn", BURN, config)
    body = job.to_json()
    await _await_completion(runner, job)

    assert body["kind"] == "burn"
    steps = body["steps"]
    assert steps[0]["key"] == "burn_check" and steps[-1]["key"] == "release_confirm"
    assert steps[2]["label"] == "Burn wNIM on Polygon Amoy"
    assert steps[4]["chain"] == "relay"
