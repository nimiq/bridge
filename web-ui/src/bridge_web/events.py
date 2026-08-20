"""Per-job event stream: ordered, replayable, and safe to publish across threads.

Bridge flows run on a dedicated job thread (see :mod:`bridge_web.jobs`) while
subscribers live on the server's event loop, so publishing has to cross a thread
boundary. Events are kept in an append-only list and consumers track their
position in it, which makes replay after a browser reload fall out for free — a
burn can idle ~25 minutes in one step, and reconnecting must not lose the
history of what already happened.
"""

from __future__ import annotations

import asyncio
import logging
import threading
import time
from dataclasses import dataclass, field
from typing import Any

logger = logging.getLogger(__name__)

#: Event kinds. ``step`` marks a flow boundary, ``log`` carries a line of
#: liveness detail inside the current step, and ``done``/``error`` are terminal.
STEP = "step"
LOG = "log"
DONE = "done"
ERROR = "error"


@dataclass(frozen=True)
class Event:
    """One entry in a job's stream."""

    seq: int
    type: str
    data: dict[str, Any] = field(default_factory=dict)
    ts: float = 0.0

    def to_json(self) -> dict[str, Any]:
        return {"seq": self.seq, "type": self.type, "ts": self.ts, **self.data}


class EventBus:
    """An append-only event log for a single job.

    Publishing is thread-safe and non-blocking; consuming is async. Waiters
    register an :class:`asyncio.Event` together with their own loop, so the bus
    does not need to know which loop (or how many) will consume it.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._events: list[Event] = []
        self._closed = False
        self._waiters: list[tuple[asyncio.Event, asyncio.AbstractEventLoop]] = []

    @property
    def closed(self) -> bool:
        with self._lock:
            return self._closed

    def __len__(self) -> int:
        with self._lock:
            return len(self._events)

    def publish(self, type: str, data: dict[str, Any] | None = None) -> Event:
        """Append an event and wake any waiters. Safe to call from any thread."""
        with self._lock:
            if self._closed:
                # A late publish (e.g. a straggling log record) is dropped rather
                # than corrupting a stream consumers have already been told ended.
                logger.debug("Dropping %s event published after close", type)
                return Event(seq=-1, type=type, data=data or {}, ts=time.time())
            event = Event(seq=len(self._events), type=type, data=data or {}, ts=time.time())
            self._events.append(event)
            waiters = list(self._waiters)

        self._wake(waiters)
        return event

    def close(self) -> None:
        """Mark the stream finished so consumers can stop following it."""
        with self._lock:
            if self._closed:
                return
            self._closed = True
            waiters = list(self._waiters)
        self._wake(waiters)

    @staticmethod
    def _wake(waiters: list[tuple[asyncio.Event, asyncio.AbstractEventLoop]]) -> None:
        for event, loop in waiters:
            try:
                loop.call_soon_threadsafe(event.set)
            except RuntimeError:
                # Consumer's loop already closed; its waiter is irrelevant now.
                logger.debug("Skipped waking a waiter on a closed loop")

    def snapshot(self, since: int = 0) -> list[Event]:
        """Events recorded after position ``since``, without waiting."""
        with self._lock:
            return self._events[since:]

    async def wait_for_events(self, since: int, timeout: float | None = None) -> list[Event]:
        """Return events after ``since``, waiting up to ``timeout`` seconds.

        Returns an empty list if the timeout expires with nothing new, which is
        how the SSE handler knows to emit a keepalive. Returns immediately when
        the bus is closed.
        """
        pending = self.snapshot(since)
        if pending or self.closed:
            return pending

        signal = asyncio.Event()
        loop = asyncio.get_running_loop()
        with self._lock:
            # Re-check under the lock: an event may have landed between the
            # snapshot above and registering, which would otherwise be missed.
            if len(self._events) > since or self._closed:
                return self._events[since:]
            self._waiters.append((signal, loop))

        try:
            if timeout is None:
                await signal.wait()
            else:
                try:
                    await asyncio.wait_for(signal.wait(), timeout)
                except TimeoutError:
                    return []
        finally:
            with self._lock:
                self._waiters = [w for w in self._waiters if w[0] is not signal]

        return self.snapshot(since)
