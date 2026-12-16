"""The lock-direction golden vectors the EVM bridge tests also use, read from evm/bridge."""

import json
from functools import cache
from pathlib import Path

from bridge_tool.lock_proof import HeaderFormat

VECTORS = Path(__file__).resolve().parents[2] / "evm" / "bridge" / "tests" / "vectors"


def b(value: str) -> bytes:
    return bytes.fromhex(value.removeprefix("0x"))


@cache
def load(name: str) -> dict:
    return json.loads((VECTORS / name).read_text())


def history_proofs() -> dict:
    return load("history-proofs.json")


def rpc_history_proof() -> dict:
    return load("rpc-history-proof.json")


def mint_authorization() -> dict:
    return load("mint-authorization.json")


def header_format() -> HeaderFormat:
    """The oracle's format for the vectors' header version, from the layout core-rs records."""
    layout = history_proofs()["headerLayout"]
    return HeaderFormat(
        header_length=layout["length"],
        block_number=layout["blockNumber"][0],
        timestamp=layout["timestamp"][0],
        parent_election_hash=layout["parentElectionHash"][0],
        state_root=layout["stateRoot"][0],
        history_root=layout["historyRoot"][0],
    )


def historic_transaction(name: str) -> dict:
    return next(t for t in history_proofs()["historicTransactions"] if t["name"] == name)
