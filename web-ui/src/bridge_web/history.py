"""What this server has sent, kept on disk.

An append-only JSONL file with one record per job, written when its transaction is sent and again
when it finishes; the last record of a job wins. That is enough to answer the two questions a
restart must not lose: what happened, and which transfers are only half done.

The second one guards funds. The bridge numbers transfers per destination, and a lock or burn takes
the number after the last one *redeemed*. A second transfer to a destination whose first is still
unredeemed therefore takes the same number, and only one of the two can ever be redeemed.
"""

from __future__ import annotations

import json
import logging
import os
import threading
import time
from pathlib import Path
from typing import Any

from bridge_web.progress import REDEEMED_BY
from bridge_web.validation import canonical_hash

logger = logging.getLogger(__name__)

RUNNING = "running"
SUCCEEDED = "succeeded"
#: The lock is final, but the block its mint needs is hours away. Finish it later.
WAITING = "waiting"
FAILED = "failed"
CANCELLED = "cancelled"

#: Which parameter names the destination of a transfer.
DESTINATION_FIELD = {"lock": "evm_address", "burn": "nimiq_address"}


def _same_destination(a: str, b: str) -> bool:
    return a.replace(" ", "").lower() == b.replace(" ", "").lower()


def _settled_hash(record: dict[str, Any]) -> str | None:
    """The hash of the lock or burn that `record` settled, if it settled one."""
    done = record["status"] == SUCCEEDED
    if record["kind"] in REDEEMED_BY:
        tx_hash = record.get("sent_hash")
        done = done and record["params"].get("redeem", True)
    else:
        tx_hash = record["params"].get("tx_hash")
    return str(tx_hash) if tx_hash and (done or record.get("void")) else None


class History:
    """The job records, and the transfers among them that are still to be redeemed."""

    def __init__(self, path: Path | None = None) -> None:
        """
        Args:
            path: The JSONL file. Without one, the history lasts as long as the process.
        """
        self._lock = threading.Lock()
        self._path = path
        self._records: dict[str, dict[str, Any]] = {}
        self._dismissed: set[str] = set()
        if path is not None:
            self._load(path)

    @property
    def path(self) -> Path | None:
        return self._path

    def _load(self, path: Path) -> None:
        if not path.is_file():
            return
        for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
            try:
                entry = json.loads(line)
                if "dismissed" in entry:
                    self._dismissed.add(entry["dismissed"])
                else:
                    self._records[entry["id"]] = entry
            except (ValueError, KeyError, TypeError):
                # A crash can leave the last line half written.
                logger.warning("Skipping unreadable line %d of %s", number, path)
        for record in self._records.values():
            if record["status"] == RUNNING:
                record["status"] = FAILED
                record["error"] = "The server stopped before this finished."
        logger.info("Loaded %d operations from %s", len(self._records), path)

    def _append(self, entry: dict[str, Any]) -> None:
        if self._path is None:
            return
        try:
            self._path.parent.mkdir(parents=True, exist_ok=True)
            with self._path.open("a", encoding="utf-8") as file:
                file.write(json.dumps(entry) + "\n")
                file.flush()
                os.fsync(file.fileno())
        except OSError:
            # A full disk must not stop a transfer that is already on its way.
            logger.exception("Could not write to %s", self._path)

    def save(self, record: dict[str, Any]) -> None:
        """Add a job's record, or replace its earlier one."""
        with self._lock:
            self._records[record["id"]] = record
            self._append(record)

    def recent(self, limit: int) -> list[dict[str, Any]]:
        """The latest records, newest first."""
        with self._lock:
            records = sorted(self._records.values(), key=lambda r: r["started_at"], reverse=True)
        return records[:limit]

    def pending(self, scope: dict[str, Any]) -> list[dict[str, Any]]:
        """The locks and burns over the bridge `scope` that were sent and not yet redeemed,
        newest first. A job that is still running is not among them."""
        with self._lock:
            records = list(self._records.values())
            settled = set(self._dismissed)
        settled |= {canonical_hash(tx_hash) for r in records if (tx_hash := _settled_hash(r))}
        unfinished = [
            record
            for record in records
            if record["kind"] in REDEEMED_BY
            and record["status"] != RUNNING
            and record.get("sent_hash")
            and record.get("scope") == scope
            and canonical_hash(record["sent_hash"]) not in settled
        ]
        return sorted(unfinished, key=lambda r: r["started_at"], reverse=True)

    def blocking(
        self, kind: str, params: dict[str, Any], scope: dict[str, Any]
    ) -> dict[str, Any] | None:
        """The unredeemed transfer whose nonce a new one to the same destination would reuse."""
        field = DESTINATION_FIELD.get(kind)
        if field is None:
            return None
        for record in self.pending(scope):
            if record["kind"] == kind and _same_destination(record["params"][field], params[field]):
                return record
        return None

    def dismiss(self, tx_hash: str, scope: dict[str, Any]) -> bool:
        """Stop treating a transfer as unfinished, because it was settled elsewhere.

        Returns:
            Whether `tx_hash` was an unfinished transfer.
        """
        wanted = canonical_hash(tx_hash)
        if all(canonical_hash(r["sent_hash"]) != wanted for r in self.pending(scope)):
            return False
        with self._lock:
            self._dismissed.add(wanted)
            self._append({"dismissed": wanted, "at": time.time()})
        return True


def default_history_path() -> Path:
    """Next to the source when run from a checkout, else in the user's state directory."""
    project = Path(__file__).resolve().parents[2]
    if (project / "pyproject.toml").is_file():
        return project / "data" / "history.jsonl"
    state = os.environ.get("XDG_STATE_HOME") or Path.home() / ".local" / "state"
    return Path(state) / "bridge-web" / "history.jsonl"
