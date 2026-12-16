"""Layer 1: simulate a source-chain reorg on anvil (Y-11).

anvil cannot mine an adversarial fork, but it can do the one thing a reorg
does to a relayer: make the block that contained a burn stop existing.
Freezing interval mining pins the tip, so a just-mined burn can be held above
the finalized block for as long as the scenario needs; `evm_revert` to a
pre-burn snapshot then rewrites that history. Transactions dropped by the
revert are not returned to the mempool and are never re-mined (verified
against anvil), exactly like a competing fork that won without them.
"""

import threading

from . import waits


def freeze_mining(w3) -> None:
    w3.provider.make_request("evm_setIntervalMining", [0])


def resume_mining(w3, interval_secs: int = 1) -> None:
    w3.provider.make_request("evm_setIntervalMining", [interval_secs])


def snapshot(w3) -> str:
    return w3.provider.make_request("evm_snapshot", [])["result"]


def revert(w3, snapshot_id: str) -> None:
    result = w3.provider.make_request("evm_revert", [snapshot_id])
    assert result.get("result") is True, f"evm_revert({snapshot_id}) failed: {result}"


def mine(w3, blocks: int = 1) -> None:
    w3.provider.make_request("anvil_mine", [blocks])


def set_next_timestamp(w3, timestamp: int) -> None:
    w3.provider.make_request("evm_setNextBlockTimestamp", [timestamp])


def burn_while_frozen(w3, user, amount_nim) -> str:
    """Burn with interval mining frozen; the tip advances by exactly one block.

    The CLI blocks on the burn receipt, so it runs in a thread while its block
    is mined by hand. Returns the burn tx hash.
    """
    outcome = {}

    def _burn():
        try:
            outcome["tx"] = user.burn_without_release(amount_nim)
        except BaseException as e:  # noqa: BLE001 - re-raised on the caller's thread
            outcome["error"] = e

    thread = threading.Thread(target=_burn)
    thread.start()
    waits.poll_until(
        lambda: "error" in outcome or has_pending_tx_from(w3, user.evm_address),
        timeout=60,
        interval=0.2,
        desc="the burn transaction to reach the anvil mempool",
    )
    mine(w3, 1)
    thread.join(timeout=120)
    assert not thread.is_alive(), "burn CLI hung after its block was mined"
    if "error" in outcome:
        raise outcome["error"]
    return outcome["tx"]


def has_pending_tx_from(w3, sender: str) -> bool:
    """True if the mempool holds a pending transaction from `sender`.

    Keyed on the sender because the relayer's own EVM transactions share the
    pool: waiting on the raw pending count could fire on one of those and mine
    a block that does not contain the transaction the test is staging.
    """
    content = w3.provider.make_request("txpool_content", [])["result"]
    return any(addr.lower() == sender.lower() for addr in content["pending"])
