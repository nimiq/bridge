"""Step metadata, and the bridges that turn library output into job events.

Two sources feed a job's stream:

* **Step events** come from ``bridge_tool``'s ``progress=`` callback and give the
  UI its structure — which boundary we are at, and the hashes/heights it resolved.
* **Log and stdout lines** give liveness *inside* a step. The long waits already
  emit ``logger.info`` heartbeats ("Oracle at height X, need Y; attempt N/30"),
  so forwarding the logger is cheaper than threading callbacks through every
  client method — and it also catches the bare ``print()`` calls that
  ``bridge_tool`` still makes.
"""

from __future__ import annotations

import contextlib
import logging
import sys
from collections.abc import Iterator
from dataclasses import dataclass
from typing import Any, TextIO

from bridge_tool.logging_config import SensitiveDataFilter
from bridge_tool.orchestrator import BURN_STEPS, MINT_STEPS

from bridge_web.events import LOG, EventBus

#: Logger namespace whose records are forwarded to the browser.
BRIDGE_TOOL_LOGGER = "bridge_tool"

# Which side of the bridge a step is talking to, for the UI.
LOCAL = "local"
NIMIQ = "nimiq"
POLYGON = "polygon"
RELAYER = "relayer"


@dataclass(frozen=True)
class StepSpec:
    """UI metadata for one flow boundary."""

    key: str
    label: str
    chain: str
    #: Worst-case wait, used to set expectations rather than to enforce anything.
    budget_seconds: int | None = None

    def to_json(self) -> dict[str, Any]:
        return {
            "key": self.key,
            "label": self.label,
            "chain": self.chain,
            "budget_seconds": self.budget_seconds,
        }


MINT_PLAN: tuple[StepSpec, ...] = (
    StepSpec("validate", "Validate inputs and resolve contracts", LOCAL),
    StepSpec("build_sign", "Build and sign the Nimiq lock transaction", LOCAL),
    StepSpec("broadcast_nimiq", "Broadcast the lock to Nimiq", NIMIQ),
    StepSpec("macro_block", "Wait for macro block finalization", NIMIQ, 600),
    StepSpec("fetch_proof", "Fetch the keccak256 Merkle proof", NIMIQ),
    StepSpec("oracle_sync", "Wait for the EVM oracle to ingest the height", POLYGON, 300),
    StepSpec("polygon_mint", "Mint wNIM on Polygon", POLYGON, 120),
)

BURN_PLAN: tuple[StepSpec, ...] = (
    StepSpec("validate", "Validate the address and amount", LOCAL),
    StepSpec("bridge_nonce", "Query the next Nimiq bridge nonce", NIMIQ),
    StepSpec("polygon_burn", "Burn wNIM on Polygon", POLYGON, 120),
    StepSpec("detect_burn", "Wait for the relayer to detect the burn", RELAYER, 1500),
    StepSpec("fetch_proof", "Fetch the Merkle proof from the relayer", RELAYER),
    StepSpec("oracle_sync", "Wait for the Nimiq oracle to chain-in the root", NIMIQ, 60),
    StepSpec("nimiq_release", "Release NIM on Nimiq", NIMIQ, 300),
)

PLANS: dict[str, tuple[StepSpec, ...]] = {"mint": MINT_PLAN, "burn": BURN_PLAN}

# Guard against drift: the UI's step list must match what the flows actually emit.
assert (
    tuple(spec.key for spec in MINT_PLAN) == MINT_STEPS
), "MINT_PLAN is out of sync with bridge_tool"
assert (
    tuple(spec.key for spec in BURN_PLAN) == BURN_STEPS
), "BURN_PLAN is out of sync with bridge_tool"


class StepTracker:
    """Remembers which step is open, so log lines can be attributed to it."""

    def __init__(self) -> None:
        self._current: str | None = None

    @property
    def current(self) -> str | None:
        return self._current

    def record(self, step: str, state: str) -> None:
        if state == "start":
            self._current = step
        elif state == "done" and self._current == step:
            self._current = None


class BusLogHandler(logging.Handler):
    """Forwards ``bridge_tool`` log records to a job's event stream.

    Attached only for the duration of a job. Carries its own
    :class:`SensitiveDataFilter` so redaction does not depend on whether
    ``setup_logging`` ran — the filter mutates the record in place and its
    output is not re-redactable, so running it twice is harmless.
    """

    def __init__(self, bus: EventBus, tracker: StepTracker) -> None:
        super().__init__()
        self._bus = bus
        self._tracker = tracker
        self.addFilter(SensitiveDataFilter())

    def emit(self, record: logging.LogRecord) -> None:
        try:
            self._bus.publish(
                LOG,
                {
                    "level": record.levelname,
                    "logger": record.name,
                    "message": record.getMessage(),
                    "step": self._tracker.current,
                    "source": "log",
                },
            )
        except Exception:  # pragma: no cover - a logging path must not raise
            self.handleError(record)


class StdoutTee:
    """A ``sys.stdout`` stand-in that republishes lines as log events.

    ``bridge_tool`` still prints the Nimiq bridge transaction hash and a wall of
    burn-flow debug with bare ``print()``. Those would otherwise be invisible to
    the browser. Output is still echoed to the real stdout so the server console
    behaves as before.

    Note this does *not* duplicate logger output: ``logging.StreamHandler`` binds
    its stream at construction, so the handler ``setup_logging`` installed keeps
    writing to the original stdout regardless of ``redirect_stdout``.
    """

    def __init__(self, bus: EventBus, tracker: StepTracker, echo: TextIO | None = None) -> None:
        self._bus = bus
        self._tracker = tracker
        self._echo = echo
        self._buffer = ""

    def write(self, text: str) -> int:
        if self._echo is not None:
            self._echo.write(text)
        self._buffer += text
        while "\n" in self._buffer:
            line, self._buffer = self._buffer.split("\n", 1)
            self._publish(line)
        return len(text)

    def flush(self) -> None:
        if self._echo is not None:
            self._echo.flush()

    def close(self) -> None:
        """Publish any trailing partial line."""
        if self._buffer:
            self._publish(self._buffer)
            self._buffer = ""

    def _publish(self, line: str) -> None:
        if not line.strip():
            return
        self._bus.publish(
            LOG,
            {
                "level": "INFO",
                "logger": "stdout",
                "message": line.rstrip(),
                "step": self._tracker.current,
                "source": "stdout",
            },
        )

    # Enough of the file protocol for print() and redirect_stdout.
    def isatty(self) -> bool:
        return False

    def writable(self) -> bool:
        return True


@contextlib.contextmanager
def capture_bridge_tool_output(
    bus: EventBus, tracker: StepTracker, echo: TextIO | None = None
) -> Iterator[None]:
    """Route ``bridge_tool``'s logs and bare prints into ``bus`` for the duration.

    The long waits report liveness at ``INFO``. Those heartbeats are the only
    thing standing between the user and a silent 25-minute step, so the
    ``bridge_tool`` logger is temporarily lowered to at least ``INFO`` even when
    the server was started at a quieter level. The console handler installed by
    ``setup_logging`` keeps its own level, so the terminal still honours
    ``--log-level``; only the browser stream sees the extra detail.

    Not re-entrant — ``redirect_stdout`` is process-wide. Safe only because the
    job runner executes one job at a time.
    """
    forward_level = min(logging.getLogger().getEffectiveLevel(), logging.INFO)

    handler = BusLogHandler(bus, tracker)
    handler.setLevel(forward_level)

    tool_logger = logging.getLogger(BRIDGE_TOOL_LOGGER)
    previous_level = tool_logger.level
    tool_logger.setLevel(min(tool_logger.getEffectiveLevel(), forward_level))
    tool_logger.addHandler(handler)

    tee = StdoutTee(bus, tracker, echo=echo if echo is not None else sys.stdout)
    try:
        with contextlib.redirect_stdout(tee):
            yield
    finally:
        tee.close()
        tool_logger.removeHandler(handler)
        tool_logger.setLevel(previous_level)
