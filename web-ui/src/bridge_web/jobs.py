"""Runs bridge flows off the server's event loop, one at a time.

``EvmClient`` makes **synchronous** web3 calls from inside ``async def`` —
``wait_for_transaction_receipt``, ``.call()``, ``get_balance()``. Run on the
server's loop those would freeze every request and every SSE stream for minutes,
so flows get a dedicated thread with its own loop instead.

Only one job runs at a time. That is a correctness requirement, not tidiness:
a lock or burn takes the nonce after the destination's last *redeemed* one, so two
concurrent transfers to one destination would take the same nonce, and only one of
them could ever be redeemed. :class:`~bridge_web.history.History` guards the same
hazard across jobs. Serializing also makes the process-wide ``redirect_stdout``
capture safe.
"""

from __future__ import annotations

import asyncio
import logging
import threading
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

from bridge_tool.config import BridgeConfig
from bridge_tool.errors import BridgeOrchestratorError, TransferFailedError
from bridge_tool.lock_flow import NotYetMintable
from bridge_tool.orchestrator import BridgeOrchestrator

from bridge_web.chains import UNKNOWN_CHAIN_LABEL, bridge_scope, chain_info
from bridge_web.events import DONE, SENT, STEP, STOPPED, EventBus, jsonable
from bridge_web.history import CANCELLED, FAILED, RUNNING, SUCCEEDED, WAITING, History
from bridge_web.progress import (
    BURN,
    LOCK,
    MINT,
    PLANS,
    StepTracker,
    capture_bridge_tool_output,
    job_plan,
)

logger = logging.getLogger(__name__)


class JobBusyError(RuntimeError):
    """Raised when a job is submitted while another is still running."""


class UnfinishedTransferError(RuntimeError):
    """Raised when a transfer would reuse the nonce of one that is not redeemed yet."""

    def __init__(self, transfer: dict[str, Any]) -> None:
        self.transfer = transfer
        name, verb = ("lock", "mint") if transfer["kind"] == LOCK else ("burn", "release")
        super().__init__(
            f"An earlier {name} to this address, {transfer['sent_hash']}, is not finished. A new "
            f"one would take the same nonce, and only one of the two could ever be redeemed. "
            f"Finish that one first: {verb} it, or dismiss it if that was done elsewhere or the "
            f"{name} never made it on chain."
        )


class UnknownJobError(LookupError):
    """Raised when a job id does not exist."""


@dataclass
class Job:
    """A single bridge operation and its event stream."""

    id: str
    kind: str
    params: dict[str, Any]
    #: The bridge the job runs over, and how to show its EVM chain. Kept on the job because the
    #: configuration can change after it.
    scope: dict[str, Any] = field(default_factory=dict)
    evm: dict[str, Any] = field(default_factory=dict)
    bus: EventBus = field(default_factory=EventBus)
    tracker: StepTracker = field(default_factory=StepTracker)
    status: str = RUNNING
    #: The lock or burn this job sent. Set before the transaction is confirmed, and what a later
    #: mint or release needs.
    sent_hash: str | None = None
    #: The lock or burn failed on its chain and moved nothing, so there is nothing to redeem.
    void: bool = False
    result: dict[str, Any] | None = None
    error: str | None = None
    started_at: float = field(default_factory=time.time)
    finished_at: float | None = None

    def to_json(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "kind": self.kind,
            "params": self.params,
            "scope": self.scope,
            "evm": self.evm,
            "sent_hash": self.sent_hash,
            "void": self.void,
            "status": self.status,
            "result": self.result,
            "error": self.error,
            "started_at": self.started_at,
            "finished_at": self.finished_at,
            "steps": steps_json(self.kind, self.params, self.evm),
        }


def steps_json(kind: str, params: dict[str, Any], evm: dict[str, Any]) -> list[dict[str, Any]]:
    """A job's step list, with the labels naming its EVM chain."""
    label = evm.get("label", UNKNOWN_CHAIN_LABEL)
    return [spec.to_json(label) for spec in job_plan(kind, params)]


class JobRunner:
    """Owns the worker thread and the job registry."""

    def __init__(self, history: History | None = None) -> None:
        """
        Args:
            history: Where jobs are recorded, and what knows which transfers are unfinished.
        """
        self._lock = threading.Lock()
        self._jobs: dict[str, Job] = {}
        self._current: Job | None = None
        self.history = history if history is not None else History()
        self._loop: asyncio.AbstractEventLoop | None = None
        self._thread: threading.Thread | None = None
        self._futures: dict[str, Any] = {}

    # -- lifecycle ---------------------------------------------------------

    def start(self) -> None:
        """Spin up the worker thread and wait for its loop to be ready."""
        if self._thread is not None:
            return

        ready = threading.Event()

        def run() -> None:
            loop = asyncio.new_event_loop()
            asyncio.set_event_loop(loop)
            self._loop = loop
            ready.set()
            loop.run_forever()
            loop.close()

        self._thread = threading.Thread(target=run, name="bridge-jobs", daemon=True)
        self._thread.start()
        ready.wait()
        logger.info("Job runner started")

    def stop(self, timeout: float = 5.0) -> None:
        """Stop the worker thread, cancelling anything still running."""
        if self._loop is None or self._thread is None:
            return
        self.cancel_current()
        self._loop.call_soon_threadsafe(self._loop.stop)
        self._thread.join(timeout=timeout)
        self._thread = None
        self._loop = None
        logger.info("Job runner stopped")

    # -- queries -----------------------------------------------------------

    @property
    def current(self) -> Job | None:
        with self._lock:
            return self._current

    def is_busy(self) -> bool:
        return self.current is not None

    def get(self, job_id: str) -> Job:
        with self._lock:
            job = self._jobs.get(job_id)
        if job is None:
            raise UnknownJobError(job_id)
        return job

    # -- submission --------------------------------------------------------

    def submit(self, kind: str, params: dict[str, Any], config: BridgeConfig) -> Job:
        """Start a bridge flow.

        Args:
            kind: One of :data:`~bridge_web.progress.PLANS`.
            params: Keyword arguments for the flow.
            config: Already-resolved configuration. Resolved by the caller so a
                configuration problem surfaces as a 400 instead of a failed job.

        Raises:
            JobBusyError: If another job is still running.
            UnfinishedTransferError: If an earlier transfer to the destination is unredeemed.
            ValueError: If ``kind`` is not a known flow.
        """
        if kind not in PLANS:
            raise ValueError(f"Unknown job kind: {kind}")
        if self._loop is None:
            raise RuntimeError("Job runner is not started")

        with self._lock:
            if self._current is not None:
                raise JobBusyError(
                    f"A {self._current.kind} job ({self._current.id}) is still running"
                )
            scope = bridge_scope(config)
            unfinished = self.history.blocking(kind, params, scope)
            if unfinished is not None:
                raise UnfinishedTransferError(unfinished)
            job = Job(
                id=uuid.uuid4().hex[:12],
                kind=kind,
                params=dict(params),
                scope=scope,
                evm=chain_info(config),
            )
            self._jobs[job.id] = job
            self._current = job

        future = asyncio.run_coroutine_threadsafe(self._run(job, config), self._loop)
        with self._lock:
            self._futures[job.id] = future

        logger.info("Submitted %s job %s", kind, job.id)
        return job

    def cancel_current(self) -> Job | None:
        """Request cancellation of the running job.

        Best-effort: cancellation lands at the next ``await``, so a flow blocked
        in a synchronous web3 call keeps going until that call returns.
        """
        job = self.current
        if job is None:
            return None
        with self._lock:
            future = self._futures.get(job.id)
        if future is not None:
            future.cancel()
        logger.info("Requested cancellation of job %s", job.id)
        return job

    # -- execution ---------------------------------------------------------

    def _progress(self, job: Job) -> Callable[[str, str, dict[str, Any]], None]:
        """Adapt ``bridge_tool``'s progress callback onto the job's event bus."""

        def emit(step: str, state: str, data: dict[str, Any]) -> None:
            job.tracker.record(step, state)
            job.bus.publish(STEP, {"step": step, "state": state, "data": data})

        return emit

    def _on_sent(self, job: Job) -> Callable[[str], None]:
        """Record the lock's or burn's hash the moment it is out.

        From here on the funds are in transit and the hash is the only way to finish the transfer,
        so it is on disk before anything else can go wrong.
        """

        def sent(tx_hash: str) -> None:
            job.sent_hash = tx_hash
            job.bus.publish(SENT, {"tx_hash": tx_hash})
            self._record(job)

        return sent

    def _record(self, job: Job) -> None:
        try:
            record = job.to_json()
            del record["steps"]
            self.history.save(record)
        except Exception:  # pragma: no cover - defensive
            logger.exception("Could not record job %s", job.id)

    async def _execute(self, job: Job, config: BridgeConfig) -> dict[str, Any]:
        async with BridgeOrchestrator(config) as orchestrator:
            if job.kind == LOCK:
                return await self._lock_and_mint(job, orchestrator)
            if job.kind == MINT:
                return await self._mint(job, orchestrator, job.params["tx_hash"])
            if job.kind == BURN:
                return await self._burn_and_release(job, orchestrator)
            return await self._release(
                job, orchestrator, job.params["tx_hash"], self_relay=job.params["self_relay"]
            )

    async def _lock_and_mint(self, job: Job, orchestrator: BridgeOrchestrator) -> dict[str, Any]:
        lock = await orchestrator.execute_lock_flow(
            job.params["evm_address"],
            job.params["amount_luna"],
            on_sent=self._on_sent(job),
            progress=self._progress(job),
        )
        job.result = jsonable(lock)
        if lock["status"] != "final":
            # The flow returns a lock it could not see finalized, with a warning.
            raise BridgeOrchestratorError(
                f"The lock was sent, but it is not known to be final yet: {lock['warning']}"
            )
        if not job.params["redeem"]:
            return lock
        return {**lock, **await self._mint(job, orchestrator, lock["nimiq_tx_hash"])}

    async def _mint(
        self, job: Job, orchestrator: BridgeOrchestrator, tx_hash: str
    ) -> dict[str, Any]:
        minted = await orchestrator.execute_mint_flow(tx_hash, progress=self._progress(job))
        # The mint flow leaves the prefix off, unlike the burn flow and every explorer.
        return {**minted, "evm_tx_hash": "0x" + minted["evm_tx_hash"].removeprefix("0x")}

    async def _burn_and_release(self, job: Job, orchestrator: BridgeOrchestrator) -> dict[str, Any]:
        redeem = job.params["redeem"]
        burn = await orchestrator.execute_burn_flow(
            job.params["nimiq_address"],
            amount_luna=job.params["amount_luna"],
            will_release=redeem,
            on_sent=self._on_sent(job),
            progress=self._progress(job),
        )
        job.result = jsonable(burn)
        if not redeem:
            return burn
        return {**burn, **await self._release(job, orchestrator, burn["evm_tx_hash"])}

    async def _release(
        self, job: Job, orchestrator: BridgeOrchestrator, tx_hash: str, self_relay: bool = False
    ) -> dict[str, Any]:
        return await orchestrator.execute_release_flow(
            "0x" + tx_hash.removeprefix("0x"), self_relay=self_relay, progress=self._progress(job)
        )

    async def _run(self, job: Job, config: BridgeConfig) -> None:
        try:
            with capture_bridge_tool_output(job.bus, job.tracker):
                result = await self._execute(job, config)
            # Coerced here too, not just on the bus: `to_json()` feeds
            # /api/jobs/{id} and the history, which would otherwise hit the same
            # unserializable values.
            job.result = jsonable(result)
            self._finish(job, SUCCEEDED)

        except asyncio.CancelledError:
            message = "Cancelled"
            if job.sent_hash is None and job.tracker.current in {"lock_send", "burn_send"}:
                message = (
                    "Cancelled while the transaction was being sent, so it may be on the chain. "
                    "Check this account's latest transactions before you send another."
                )
            self._finish(job, CANCELLED, message)
            # Deliberately not re-raised: the job is a background task nobody
            # awaits, and its outcome is already recorded on the Job.

        except NotYetMintable as exc:
            # Not a failure: the lock is final, and mints once the oracle stores its block.
            self._finish(job, WAITING, str(exc))

        except Exception as exc:
            logger.error("Job %s failed: %s", job.id, exc, exc_info=True)
            job.void = isinstance(exc, TransferFailedError)
            # bridge_tool sanitizes its own exception messages, so this is safe
            # to hand to the browser.
            self._finish(job, FAILED, str(exc))

    def _finish(self, job: Job, status: str, error: str | None = None) -> None:
        """Settle a job. The order matters: the history has the outcome before the next job can be
        submitted, so that one is checked against it, and before the browser hears of it, so the
        lists it reloads are current."""
        job.status = status
        job.error = error
        job.finished_at = time.time()
        self._record(job)
        with self._lock:
            if self._current is job:
                self._current = None
            self._futures.pop(job.id, None)
        if status == SUCCEEDED:
            job.bus.publish(DONE, {"result": job.result})
        else:
            job.bus.publish(STOPPED, {"status": status, "message": error})
        job.bus.close()
        logger.info("Job %s ended: %s", job.id, status)
