"""The A-6 burn-direction vectors, as the tool's own types."""

import json
from functools import cache
from pathlib import Path

from bridge_tool.address import bytes_to_nimiq_address
from bridge_tool.burn_tree import ForwardedRecord, PathNode

VECTORS = Path(__file__).parent / "vectors" / "burn-vectors.json"


@cache
def vectors() -> dict:
    return json.loads(VECTORS.read_text())


def unhex(value: str) -> bytes:
    return bytes.fromhex(value.removeprefix("0x"))


def nodes(path: list[dict]) -> list[PathNode]:
    return [PathNode(unhex(node["hash"]), node["left"]) for node in path]


def records() -> list[bytes]:
    return [unhex(record["record"]) for record in vectors()["records"]]


def tx_hash(k: int) -> str:
    """The EVM transaction that forwarded record `k`, one record per transaction and block."""
    return f"{k + 1:064x}"


def forwarded(count: int | None = None) -> list[ForwardedRecord]:
    """The vector records as `DataForwarded` logs, in vector order."""
    return [
        ForwardedRecord(record=record, tx_hash=tx_hash(k), block_number=100 + k, log_index=0)
        for k, record in enumerate(records()[:count])
    ]


def written(through_update: int | None = None) -> list[bytes]:
    """Every value written to the vector oracle, through update `through_update`."""
    updates = vectors()["oracle"]["updates"]
    if through_update is not None:
        updates = updates[: through_update + 1]
    return [unhex(write["value"]) for update in updates for write in update["writes"]]


def slots_after(update: int) -> list[bytes]:
    return [unhex(slot) for slot in vectors()["oracle"]["updates"][update]["slots"]]


def address(key: str) -> str:
    return bytes_to_nimiq_address(unhex(vectors()["addresses"][key]))
