"""Named polling helpers. Fixtures wait here; scenario tests never poll."""

import time
from collections.abc import Callable

from . import stack


class WaitTimeout(AssertionError):
    pass


def poll_until(
    pred: Callable[[], bool],
    timeout: float,
    interval: float = 1.0,
    desc: str = "condition",
) -> None:
    """Poll pred() until true, or raise WaitTimeout naming what was waited on."""
    deadline = time.monotonic() + timeout
    last_err: Exception | None = None
    while time.monotonic() < deadline:
        try:
            if pred():
                return
            last_err = None
        except Exception as e:  # noqa: BLE001 - services may be mid-boot
            last_err = e
        time.sleep(interval)
    detail = f" (last error: {last_err})" if last_err else ""
    raise WaitTimeout(f"timed out after {timeout}s waiting for {desc}{detail}")


def wait_for_exit(
    exit_code: Callable[[], int | None], timeout: float, desc: str
) -> int:
    """Poll exit_code() until a process has exited, and return its code."""
    codes: list[int] = []

    def exited() -> bool:
        code = exit_code()
        if code is not None:
            codes.append(code)
        return code is not None

    poll_until(exited, timeout, desc=desc)
    return codes[0]


def wait_for_relayer_workers(logs: Callable[[], str], timeout: float = 60) -> None:
    """Wait until both relay workers have passed their start checks, as `logs()`,
    the relayer's log, shows."""
    started = ("EVM->Nimiq worker started", "Nimiq->EVM worker started")
    poll_until(
        lambda: all(line in logs() for line in started),
        timeout,
        desc="both relay workers to start",
    )


def wait_for_consensus(nimiq_probe, timeout: float = 120) -> None:
    """Block height must advance, proving the validator is producing blocks."""
    # The node may still be booting, so reaching the RPC at all is the first wait.
    poll_until(
        lambda: nimiq_probe.block_number() >= 0, timeout, desc="nimiq RPC to respond"
    )
    start = nimiq_probe.block_number()
    poll_until(
        lambda: nimiq_probe.block_number() > start,
        timeout,
        desc=f"nimiq block height to advance past {start}",
    )
    # The RPC node must be peered with the validator before it can publish
    # transactions — gossipsub has no local-mempool fallback.
    poll_until(
        lambda: nimiq_probe.peer_count() > 0 and nimiq_probe.consensus_established(),
        timeout,
        desc="nimiq RPC node to peer with the validator and establish consensus",
    )


def wait_for_next_macro_block(nimiq_probe, timeout: float = 120) -> None:
    """Wait until the next macro block (32-block batches on unit-albatross)."""
    start = nimiq_probe.block_number()
    target = (start // 32 + 1) * 32
    poll_until(
        lambda: nimiq_probe.block_number() >= target,
        timeout,
        desc=f"macro block at height {target}",
    )


def wait_for_evm_chain(w3, timeout: float = 60) -> None:
    poll_until(
        lambda: w3.eth.chain_id == stack.EVM_CHAIN_ID,
        timeout,
        desc=f"anvil to serve chain id {stack.EVM_CHAIN_ID}",
    )


def check_finalized_depth(w3, depth: int, timeout: float = 30) -> None:
    """Checks that anvil tags the block `depth` below its tip finalized, as the
    relayer's frontier and the scenarios' waits assume. The tip read on both
    sides of the finalized block must agree, since anvil mines every second."""
    measured: list[int] = []

    def measure() -> bool:
        latest = w3.eth.block_number
        finalized = w3.eth.get_block("finalized")["number"]
        # At or below `depth` anvil finalizes block 0 whatever its epoch length.
        if latest <= depth or w3.eth.block_number != latest:
            return False
        measured.append(latest - finalized)
        return True

    poll_until(measure, timeout, desc="a steady read of anvil's finalized block")
    assert measured == [depth], (
        f"anvil tags the block {measured[0]} below its tip finalized, not {depth}: "
        "compose.yaml's --slots-in-an-epoch and configgen.FINALIZED_DEPTH disagree"
    )


def wait_for_evm_block(w3, number: int, timeout: float = 60) -> None:
    poll_until(
        lambda: w3.eth.block_number >= number, timeout, desc=f"EVM block {number}"
    )


def wait_for_evm_code(w3, address: str, timeout: float = 30) -> None:
    poll_until(
        lambda: len(w3.eth.get_code(address)) > 0,
        timeout,
        desc=f"contract code at {address}",
    )


def wait_for_relayer_root(relayer_probe, timeout: float = 60) -> None:
    poll_until(
        lambda: relayer_probe.root() is not None,
        timeout,
        desc="relayer GET /root to respond",
    )


def wait_for_nimiq_height(nimiq_probe, height: int, timeout: float = 300) -> None:
    poll_until(
        lambda: nimiq_probe.block_number() >= height,
        timeout,
        desc=f"nimiq block height {height}",
    )


def wait_for_oracle_height(
    evm_probe, oracle_address: str, height: int, timeout: float = 300
) -> None:
    """Wait until the EVM oracle stores the macro header at `height`, or a later one."""
    oracle = evm_probe.oracle(oracle_address)
    poll_until(
        lambda: oracle.functions.latestHeight().call() >= height,
        timeout,
        desc=f"the EVM oracle to store the macro header at height {height}",
    )


def wait_for_oracle_header(
    evm_probe, oracle_address: str, timeout: float = 120
) -> None:
    """Wait until the relayer has stored a Nimiq macro header in the EVM oracle:
    the first one past its anchor. An oracle of election blocks takes an epoch
    for it, so the wait is longer by as many seconds as the epoch has blocks."""
    oracle = evm_probe.oracle(oracle_address)
    interval = header_interval(oracle)
    first = oracle.functions.anchorHeight().call() + interval
    wait_for_oracle_height(evm_probe, oracle_address, first, timeout + interval)


def header_interval(oracle) -> int:
    """Blocks from one header the EVM oracle stores to the next: a batch, or an
    epoch where it stores only election blocks."""
    return oracle.functions.headerInterval().call()


def wait_for_new_oracle_root(
    nimiq_probe, oracle_address: str, before: list[bytes], timeout: float = 180
) -> None:
    """Wait until the oracle's state hashes differ from the `before` snapshot.

    Only the oracle owner can attest a root, so a change here is the point
    after which a burn becomes releasable by anyone — the precondition for a
    self-relay. Comparing the whole list rather than its length keeps this
    correct for the fixed-size ring buffer the oracle actually stores.
    """
    poll_until(
        lambda: nimiq_probe.oracle_hashes(oracle_address) != before,
        timeout,
        desc="the nimiq oracle to chain in a new attested root",
    )
