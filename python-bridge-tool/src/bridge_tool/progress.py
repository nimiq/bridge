"""Progress reporting for the bridge flows, for a caller that shows a transfer as it runs."""

import logging
from collections.abc import Callable
from typing import Any

logger = logging.getLogger(__name__)

#: Called at each step boundary of a flow as ``progress(step, state, data)``. ``step`` is one of
#: the keys below, ``state`` is ``"start"`` or ``"done"``, and ``data`` holds what the boundary
#: resolved: hashes, heights, nonces. A step that fails never reports ``"done"``.
#:
#: The long waits also log at INFO, so a caller that wants a sign of life inside a step can
#: attach a logging handler. Hashes are only in ``data``: the log filter redacts them.
ProgressFn = Callable[[str, str, dict[str, Any]], None]

#: The steps of each flow, in order. The keys are unique across the flows, so a caller that runs
#: a lock and then its mint, or a burn and then its release, can show both as one list.
LOCK_STEPS: tuple[str, ...] = ("lock_check", "lock_nonce", "lock_send", "lock_final")
MINT_STEPS: tuple[str, ...] = ("mint_check", "mint_header", "mint_oracle", "mint_send")
BURN_STEPS: tuple[str, ...] = ("burn_check", "burn_nonce", "burn_send", "burn_confirm")
RELEASE_STEPS: tuple[str, ...] = (
    "release_proof",
    "release_oracle",
    "release_send",
    "release_confirm",
)


def emit(progress: ProgressFn | None, step: str, state: str, **data: Any) -> None:
    """Report a step boundary. An error in `progress` is logged and dropped: it must not stop a
    flow that moves funds."""
    if progress is None:
        return
    try:
        progress(step, state, data)
    except Exception:
        logger.warning("The progress callback failed; continuing", exc_info=True)
