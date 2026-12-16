"""Layer 1: parse relayer log lines (Y-07, Y-11, Y-13, Y-14, Y-16, Y-17, Y-18, Y-19, X-08).

Value movement is always asserted from chain state; these helpers cover the
facts only the logs can show — which block ranges the EVM monitor
scanned, and that the operator-facing warnings fired.
"""

import re

_ANSI = re.compile(r"\x1b\[[0-9;]*m")
_RANGE = re.compile(r"start_block=(\d+)\s+end_block=(\d+)")
_HOLD = re.compile(r"Failed to query DataForwarded from block (\d+)")


def scanned_ranges(text: str) -> list[tuple[int, int]]:
    """Distinct inclusive (start, end) block ranges the monitor scanned."""
    found = _RANGE.findall(_ANSI.sub("", text))
    return sorted({(int(start), int(end)) for start, end in found})


def highest_scanned_block(text: str) -> int:
    """The highest block the monitor has scanned, or -1 if it scanned nothing."""
    return max((end for _, end in scanned_ranges(text)), default=-1)


def scanned_ranges_in_order(text: str) -> list[tuple[int, int]]:
    """Every (start, end) range the monitor logged, in log order, repeats kept."""
    found = _RANGE.findall(_ANSI.sub("", text))
    return [(int(start), int(end)) for start, end in found]


def cursor_hold_blocks(text: str) -> list[int]:
    """Blocks the monitor could not read a range's logs from, in log order: one per
    failed scan, which leaves the cursor there (D-05)."""
    return [int(block) for block in _HOLD.findall(_ANSI.sub("", text))]


def stored_ranges(text: str) -> list[tuple[int, int]]:
    """Block ranges the monitor stored new records from, in log order. `/root` counts
    only published records, so this is the one sign of a record stored but not
    published."""
    found = []
    for line in _ANSI.sub("", text).splitlines():
        if "Stored forwarded records" in line:
            span, stored = _RANGE.search(line), re.search(r"\bstored=(\d+)", line)
            if span and stored and int(stored.group(1)):
                found.append((int(span.group(1)), int(span.group(2))))
    return found


def stored_in(text: str, block: int) -> bool:
    """Whether the monitor stored new records from a range holding `block`."""
    return any(start <= block <= end for start, end in stored_ranges(text))


def unexplained_oracle_indices(text: str) -> set[int]:
    """Nimiq oracle indices the oracle-verifier could not reproduce from any record
    prefix of whole blocks (Y-14, R-04)."""
    found = set()
    for line in _ANSI.sub("", text).splitlines():
        if "of the observed records reproduces this attested root" in line:
            found.update(int(i) for i in re.findall(r"\bindex=(\d+)", line))
    return found


def shrunk_oracle_indices(text: str) -> set[int]:
    """Nimiq oracle indices whose root the oracle-verifier found covering fewer records
    than an earlier one, which it reports without alarming (Y-13)."""
    found = set()
    for line in _ANSI.sub("", text).splitlines():
        if "fewer records than an earlier one" in line:
            found.update(int(i) for i in re.findall(r"\bindex=(\d+)", line))
    return found


def verifier_lock_counts(text: str) -> tuple[int, int, int, int] | None:
    """The oracle-verifier's count of the bridge's locks, its mints, the locks still
    to mint and those whose nonce is used (Y-19), or None if no check of the locks
    ran."""
    match = re.search(
        r"Looked up every bridge lock's mint by its leaf\s+"
        r"locks=(\d+)\s+mints=(\d+)\s+pending=(\d+)\s+nonce_used=(\d+)",
        _ANSI.sub("", text),
    )
    return None if match is None else tuple(int(n) for n in match.groups())


def verifier_configuration_changes(text: str) -> tuple[int, int] | None:
    """The oracle-verifier's count of the configuration changes of the bridge and the
    EVM oracle it read, and of those nobody has reviewed (X-08), or None if the check
    did not run."""
    match = re.search(
        r"Compared the configuration changes of the bridge and the EVM oracle with those "
        r"reviewed\s+changes=(\d+)\s+unreviewed=(\d+)",
        _ANSI.sub("", text),
    )
    return None if match is None else (int(match.group(1)), int(match.group(2)))


def scan_starts_are_gapless(ranges: list[tuple[int, int]]) -> bool:
    """True when every scan either resumes at the previous end + 1 or retries
    from the same pinned start — i.e. the cursor never jumped past a range."""
    return all(
        nxt_start == end + 1 or nxt_start == start
        for (start, end), (nxt_start, _) in zip(ranges, ranges[1:])
    )
