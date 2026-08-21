"""Tests for the job runner, its single-flight rule, and progress streaming."""

import asyncio
import json
import logging

import pytest

from bridge_web.events import DONE, ERROR, LOG, STEP
from bridge_web.jobs import (
    CANCELLED,
    FAILED,
    RUNNING,
    SUCCEEDED,
    JobBusyError,
    JobRunner,
    UnknownJobError,
)
from bridge_web.progress import BRIDGE_TOOL_LOGGER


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


async def test_a_successful_job_reports_done(runner):
    async def flow(job, config):
        return {"polygon_tx_hash": "0xabc", "status": "completed"}

    _install_flow(runner, flow)
    job = runner.submit("mint", {"eth_address": "0x0", "amount": 1.0}, config=None)
    await _await_completion(runner, job)

    assert job.status == SUCCEEDED
    assert job.result["polygon_tx_hash"] == "0xabc"
    assert job.finished_at is not None
    terminal = [e for e in job.bus.snapshot() if e.type == DONE]
    assert len(terminal) == 1


async def test_a_result_with_web3_types_stays_serializable(runner):
    """The burn result carries HexBytes; to_json() feeds /api/jobs and /api/history."""
    from hexbytes import HexBytes

    async def flow(job, config):
        return {"polygon_tx_hash": "0xabc", "raw_transaction": HexBytes(b"\xde\xad")}

    _install_flow(runner, flow)
    job = runner.submit("burn", {}, config=None)
    await _await_completion(runner, job)

    assert job.result["raw_transaction"] == "0xdead"
    json.dumps(job.to_json())  # must not raise


async def test_a_failing_job_reports_the_error(runner):
    async def flow(job, config):
        raise RuntimeError("oracle never synced")

    _install_flow(runner, flow)
    job = runner.submit("burn", {"nimiq_address": "NQ", "amount": 1.0}, config=None)
    await _await_completion(runner, job)

    assert job.status == FAILED
    assert "oracle never synced" in job.error
    errors = [e for e in job.bus.snapshot() if e.type == ERROR]
    assert "oracle never synced" in errors[0].data["message"]


async def test_progress_callback_becomes_step_events(runner):
    async def flow(job, config):
        progress = runner._progress(job)
        progress("validate", "start", {})
        progress("validate", "done", {"amount_luna": 100})
        return {"status": "completed"}

    _install_flow(runner, flow)
    job = runner.submit("mint", {}, config=None)
    await _await_completion(runner, job)

    steps = [e for e in job.bus.snapshot() if e.type == STEP]
    assert [(e.data["step"], e.data["state"]) for e in steps] == [
        ("validate", "start"),
        ("validate", "done"),
    ]
    assert steps[1].data["data"]["amount_luna"] == 100


async def test_step_events_arrive_while_the_job_is_still_running(runner):
    """The whole point: progress must stream, not land in a burst at the end."""
    release = asyncio.Event()
    observed = {}

    async def flow(job, config):
        progress = runner._progress(job)
        progress("macro_block", "start", {})
        observed["seen_during"] = list(job.bus.snapshot())
        observed["status_during"] = job.status
        await release.wait()
        progress("macro_block", "done", {"macro_block_height": 1024})
        return {"status": "completed"}

    _install_flow(runner, flow)
    job = runner.submit("mint", {}, config=None)

    # Poll from the server loop while the job thread is parked mid-flow.
    streamed = await job.bus.wait_for_events(since=0, timeout=5)
    assert [e.data["step"] for e in streamed if e.type == STEP] == ["macro_block"]
    assert job.status == RUNNING

    runner._loop.call_soon_threadsafe(release.set)
    await _await_completion(runner, job)

    assert observed["status_during"] == RUNNING
    assert job.status == SUCCEEDED


async def test_bridge_tool_logs_are_forwarded_and_tagged_with_the_step(runner):
    async def flow(job, config):
        progress = runner._progress(job)
        progress("oracle_sync", "start", {})
        logging.getLogger(f"{BRIDGE_TOOL_LOGGER}.polygon_client").info(
            "Oracle at height 5, need 9; waiting (attempt 2/30)"
        )
        return {"status": "completed"}

    _install_flow(runner, flow)
    job = runner.submit("mint", {}, config=None)
    await _await_completion(runner, job)

    logs = [e for e in job.bus.snapshot() if e.type == LOG]
    assert any("attempt 2/30" in e.data["message"] for e in logs)
    assert logs[0].data["step"] == "oracle_sync"
    assert logs[0].data["source"] == "log"


async def test_forwarded_logs_are_redacted(runner):
    secret = "0x" + "ab" * 32

    async def flow(job, config):
        logging.getLogger(BRIDGE_TOOL_LOGGER).info("key is %s", secret)
        return {"status": "completed"}

    _install_flow(runner, flow)
    job = runner.submit("mint", {}, config=None)
    await _await_completion(runner, job)

    logs = [e for e in job.bus.snapshot() if e.type == LOG]
    assert logs, "expected a forwarded log record"
    assert all(secret not in e.data["message"] for e in logs)


async def test_bare_prints_are_captured(runner):
    async def flow(job, config):
        print("\n✓ Bridge transaction submitted!")
        print("  Waiting for confirmation...")
        return {"status": "completed"}

    _install_flow(runner, flow)
    job = runner.submit("burn", {}, config=None)
    await _await_completion(runner, job)

    printed = [e for e in job.bus.snapshot() if e.type == LOG and e.data["source"] == "stdout"]
    assert any("Bridge transaction submitted" in e.data["message"] for e in printed)


async def test_log_handler_is_detached_after_the_job(runner):
    async def flow(job, config):
        return {"status": "completed"}

    _install_flow(runner, flow)
    job = runner.submit("mint", {}, config=None)
    await _await_completion(runner, job)

    # A leaked handler would forward later jobs' logs into a closed stream.
    assert logging.getLogger(BRIDGE_TOOL_LOGGER).handlers == []


async def test_only_one_job_runs_at_a_time(runner):
    release = asyncio.Event()

    async def flow(job, config):
        await release.wait()
        return {"status": "completed"}

    _install_flow(runner, flow)
    first = runner.submit("mint", {}, config=None)

    with pytest.raises(JobBusyError, match=first.id):
        runner.submit("burn", {}, config=None)

    assert runner.is_busy() is True
    runner._loop.call_soon_threadsafe(release.set)
    await _await_completion(runner, first)
    assert runner.is_busy() is False


async def test_a_new_job_is_accepted_once_the_previous_finished(runner):
    async def flow(job, config):
        return {"status": "completed"}

    _install_flow(runner, flow)
    first = runner.submit("mint", {}, config=None)
    await _await_completion(runner, first)

    second = runner.submit("burn", {}, config=None)
    await _await_completion(runner, second)

    assert second.id != first.id
    assert second.status == SUCCEEDED


async def test_cancelling_marks_the_job_cancelled(runner):
    started = asyncio.Event()

    async def flow(job, config):
        job.bus.publish(STEP, {"step": "macro_block", "state": "start"})
        runner._loop.call_soon_threadsafe(started.set)
        await asyncio.sleep(30)
        return {"status": "completed"}

    _install_flow(runner, flow)
    job = runner.submit("mint", {}, config=None)
    await asyncio.wait_for(job.bus.wait_for_events(since=0, timeout=5), timeout=5)

    runner.cancel_current()
    await _await_completion(runner, job)

    assert job.status == CANCELLED
    assert any(e.type == ERROR and e.data.get("cancelled") for e in job.bus.snapshot())


async def test_unknown_kind_is_rejected(runner):
    with pytest.raises(ValueError, match="Unknown job kind"):
        runner.submit("teleport", {}, config=None)


def test_get_raises_for_an_unknown_job(runner):
    with pytest.raises(UnknownJobError):
        runner.get("nope")


async def test_jobs_are_retrievable_by_id_and_recency(runner):
    async def flow(job, config):
        return {"status": "completed"}

    _install_flow(runner, flow)
    first = runner.submit("mint", {}, config=None)
    await _await_completion(runner, first)
    second = runner.submit("burn", {}, config=None)
    await _await_completion(runner, second)

    assert runner.get(first.id) is first
    assert [j.id for j in runner.recent(limit=2)] == [second.id, first.id]


async def test_on_complete_hook_receives_finished_jobs():
    finished = []
    runner = JobRunner(on_complete=finished.append)
    runner.start()
    try:
        _install_flow(runner, lambda job, config: _immediately({"status": "completed"}))
        job = runner.submit("mint", {}, config=None)
        await _await_completion(runner, job)
    finally:
        runner.stop()

    assert [j.id for j in finished] == [job.id]
    assert finished[0].status == SUCCEEDED


async def _immediately(value):
    return value


class _FakeOrchestrator:
    """Stands in for BridgeOrchestrator, recording how it was called."""

    calls: list[tuple[str, dict]] = []

    def __init__(self, config):
        self.config = config

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc_info):
        return False

    async def execute_mint_flow(self, **kwargs):
        _FakeOrchestrator.calls.append(("mint", kwargs))
        kwargs["progress"]("validate", "start", {})
        return {"status": "completed"}

    async def execute_complete_burn_flow(self, **kwargs):
        _FakeOrchestrator.calls.append(("burn", kwargs))
        return {"status": "completed"}


async def test_execute_maps_mint_params_onto_the_orchestrator(runner, monkeypatch):
    monkeypatch.setattr("bridge_web.jobs.BridgeOrchestrator", _FakeOrchestrator)
    _FakeOrchestrator.calls = []

    job = runner.submit("mint", {"eth_address": "0xdead", "amount": 0.5}, config="CONFIG")
    await _await_completion(runner, job)

    kind, kwargs = _FakeOrchestrator.calls[0]
    assert kind == "mint"
    assert kwargs["eth_destination"] == "0xdead"
    assert kwargs["amount_nim"] == 0.5
    assert callable(kwargs["progress"])
    assert job.status == SUCCEEDED
    # The progress callback the runner handed over really reaches the bus.
    assert any(e.type == STEP for e in job.bus.snapshot())


async def test_execute_maps_burn_params_onto_the_orchestrator(runner, monkeypatch):
    monkeypatch.setattr("bridge_web.jobs.BridgeOrchestrator", _FakeOrchestrator)
    _FakeOrchestrator.calls = []

    job = runner.submit("burn", {"nimiq_address": "NQ07 TEST", "amount": 2.0}, config="CONFIG")
    await _await_completion(runner, job)

    kind, kwargs = _FakeOrchestrator.calls[0]
    assert kind == "burn"
    assert kwargs["nimiq_address"] == "NQ07 TEST"
    assert kwargs["amount_nim"] == 2.0


def test_job_to_json_includes_the_step_plan(runner):
    async def flow(job, config):
        return {}

    _install_flow(runner, flow)
    job = runner.submit("burn", {"amount": 1.0}, config=None)

    body = job.to_json()
    assert body["kind"] == "burn"
    assert [s["key"] for s in body["steps"]][0] == "validate"
    assert body["steps"][3]["chain"] == "relayer"
