"""Runs bridge flows off the server's event loop, one at a time.

``PolygonClient`` makes **synchronous** web3 calls from inside ``async def`` —
``wait_for_transaction_receipt``, ``.call()``, ``get_balance()``. Run on the
server's loop those would freeze every request and every SSE stream for minutes,
so flows get a dedicated thread with its own loop instead.

Only one job runs at a time. That is a correctness requirement, not tidiness:
the burn nonce is sequential per target Nimiq address (``getBridgeNonce`` + 1),
so two concurrent burns to one address would build an invalid nonce sequence.
Serializing also makes the process-wide ``redirect_stdout`` capture safe.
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
from bridge_tool.orchestrator import BridgeOrchestrator

from bridge_web.events import DONE, ERROR, STEP, EventBus, jsonable
from bridge_web.progress import PLANS, StepTracker, capture_bridge_tool_output

logger = logging.getLogger(__name__)

RUNNING = "running"
SUCCEEDED = "succeeded"
FAILED = "failed"
CANCELLED = "cancelled"

MINT = "mint"
BURN = "burn"


class JobBusyError(RuntimeError):
    """Raised when a job is submitted while another is still running."""


class UnknownJobError(LookupError):
    """Raised when a job id does not exist."""


@dataclass
class Job:
    """A single bridge operation and its event stream."""

    id: str
    kind: str
    params: dict[str, Any]
    bus: EventBus = field(default_factory=EventBus)
    tracker: StepTracker = field(default_factory=StepTracker)
    status: str = RUNNING
    result: dict[str, Any] | None = None
    error: str | None = None
    started_at: float = field(default_factory=time.time)
    finished_at: float | None = None

    def to_json(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "kind": self.kind,
            "params": self.params,
            "status": self.status,
            "result": self.result,
            "error": self.error,
            "started_at": self.started_at,
            "finished_at": self.finished_at,
            "steps": [spec.to_json() for spec in PLANS[self.kind]],
        }


class JobRunner:
    """Owns the worker thread and the job registry."""

    def __init__(self, on_complete: Callable[[Job], None] | None = None) -> None:
        """
        Args:
            on_complete: Optional hook called with each finished job. Used by the
                history store; must not raise.
        """
        self._lock = threading.Lock()
        self._jobs: dict[str, Job] = {}
        self._current: Job | None = None
        self._on_complete = on_complete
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
        job = self.current
        return job is not None and job.status == RUNNING

    def get(self, job_id: str) -> Job:
        with self._lock:
            job = self._jobs.get(job_id)
        if job is None:
            raise UnknownJobError(job_id)
        return job

    def recent(self, limit: int = 20) -> list[Job]:
        with self._lock:
            jobs = sorted(self._jobs.values(), key=lambda j: j.started_at, reverse=True)
        return jobs[:limit]

    # -- submission --------------------------------------------------------

    def submit(self, kind: str, params: dict[str, Any], config: BridgeConfig) -> Job:
        """Start a bridge flow.

        Args:
            kind: ``"mint"`` or ``"burn"``.
            params: Keyword arguments for the flow.
            config: Already-resolved configuration. Resolved by the caller so a
                configuration problem surfaces as a 400 instead of a failed job.

        Raises:
            JobBusyError: If another job is still running.
            ValueError: If ``kind`` is not a known flow.
        """
        if kind not in PLANS:
            raise ValueError(f"Unknown job kind: {kind}")
        if self._loop is None:
            raise RuntimeError("Job runner is not started")

        with self._lock:
            if self._current is not None and self._current.status == RUNNING:
                raise JobBusyError(
                    f"A {self._current.kind} job ({self._current.id}) is still running"
                )
            job = Job(id=uuid.uuid4().hex[:12], kind=kind, params=dict(params))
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
        if job is None or job.status != RUNNING:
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

    async def _execute(self, job: Job, config: BridgeConfig) -> dict[str, Any]:
        progress = self._progress(job)
        result: dict[str, Any]
        async with BridgeOrchestrator(config) as orchestrator:
            if job.kind == MINT:
                result = await orchestrator.execute_mint_flow(
                    eth_destination=job.params["eth_address"],
                    amount_nim=job.params["amount"],
                    progress=progress,
                )
            else:
                result = await orchestrator.execute_complete_burn_flow(
                    nimiq_address=job.params["nimiq_address"],
                    amount_nim=job.params["amount"],
                    progress=progress,
                )
        return result

    async def _run(self, job: Job, config: BridgeConfig) -> None:
        try:
            with capture_bridge_tool_output(job.bus, job.tracker):
                result = await self._execute(job, config)
            # Coerced here too, not just on the bus: `to_json()` feeds
            # /api/jobs/{id} and /api/history, which would otherwise hit the same
            # unserializable values.
            job.result = jsonable(result)
            job.status = SUCCEEDED
            job.bus.publish(DONE, {"result": job.result})
            logger.info("Job %s completed", job.id)

        except asyncio.CancelledError:
            job.status = CANCELLED
            job.error = "Cancelled"
            job.bus.publish(ERROR, {"message": "Cancelled", "cancelled": True})
            logger.info("Job %s cancelled", job.id)
            # Deliberately not re-raised: the job is a background task nobody
            # awaits, and its outcome is already recorded on the Job.

        except Exception as exc:
            job.status = FAILED
            # bridge_tool sanitizes its own exception messages, so this is safe
            # to hand to the browser.
            job.error = str(exc)
            job.bus.publish(ERROR, {"message": job.error})
            logger.error("Job %s failed: %s", job.id, exc, exc_info=True)

        finally:
            job.finished_at = time.time()
            job.bus.close()
            with self._lock:
                if self._current is job:
                    self._current = None
                self._futures.pop(job.id, None)
            if self._on_complete is not None:
                try:
                    self._on_complete(job)
                except Exception:  # pragma: no cover - defensive
                    logger.exception("on_complete hook failed for job %s", job.id)
