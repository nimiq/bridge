"""Y-12: recompute invariants I1-I4 from primary chain state after every test.

Everything is re-derived from chain history, never from harness bookkeeping, so
a passing sweep means the chains themselves agree:

  * mints from the EVM bridge's `Minted` logs, each paired by the history-tree
    leaf it names with the lock it pays;
  * burns from the records the bridge forwards through the EVM oracle, which the
    Nimiq oracle's roots commit to, each release paired with the record it proves;
  * the Nimiq oracle replayed under the ring rule, each value written to it the
    root of a prefix of those records.

Cross-chain transfers are not atomic, so the two chains legitimately disagree
while one is in flight: value is locked before it is minted, and burned before
it is released. Both gaps point the same way — supply sits *below* its backing —
and the dangerous direction is never a valid intermediate state. So the
invariants here are written as the two directional guards that hold at every
instant. Each transfer not yet redeemed is reported separately, for callers that
additionally expect quiescence: as pending while its redeemer can still take it,
or as lost once it never can, as when its nonce went to another transfer
(architecture § 4.3 accepts that loss).
"""

from collections import defaultdict
from dataclasses import dataclass, field

from bridge_tool.address import bytes_to_nimiq_address, nimiq_address_to_bytes
from bridge_tool.burn_tree import Burn, OracleRing, RecordTree

from .configgen import Addresses
from .probes import EvmProbe, NimiqProbe

BRIDGE_CREATION_SEED_LUNA = 1_000_000
LOCK_DATA_LENGTH = 56


@dataclass
class Violation:
    invariant: str
    detail: str

    def __str__(self) -> str:
        return f"{self.invariant}: {self.detail}"


@dataclass
class Transfers:
    """Transfers by identity, with their luna: a lock by its hash, a burn by its
    transaction hash and log index."""

    locks: dict[str, int] = field(default_factory=dict)
    burns: dict[str, int] = field(default_factory=dict)

    @property
    def locks_luna(self) -> int:
        return sum(self.locks.values())

    @property
    def burns_luna(self) -> int:
        return sum(self.burns.values())

    def __bool__(self) -> bool:
        return bool(self.locks or self.burns)

    def __sub__(self, other: "Transfers") -> "Transfers":
        """The transfers here that `other` does not hold."""
        return Transfers(
            {k: v for k, v in self.locks.items() if k not in other.locks},
            {k: v for k, v in self.burns.items() if k not in other.burns},
        )

    def __str__(self) -> str:
        parts = [f"lock {k} of {v} luna" for k, v in self.locks.items()]
        parts += [f"burn {k} of {v} luna" for k, v in self.burns.items()]
        return ", ".join(parts) or "none"


@dataclass
class SweepResult:
    violations: list[Violation]
    pending: Transfers  # committed on one chain; its redeemer can still take it
    lost: Transfers  # committed on one chain; nobody can ever redeem it here


@dataclass(frozen=True)
class Lock:
    """A lock on the Nimiq bridge, with its recipient data as the EVM bridge reads it."""

    tx_hash: str
    block_number: int
    value: int  # luna
    nonce: int
    destination: bytes
    evm_chain_id: int
    evm_bridge: bytes

    @classmethod
    def parse(cls, tx) -> "Lock | None":
        data = tx.recipient_data
        if len(data) != LOCK_DATA_LENGTH:
            return None
        return cls(
            tx_hash=tx.hash,
            block_number=tx.block_number,
            value=tx.value,
            nonce=int.from_bytes(data[:8], "big"),
            destination=data[8:28],
            evm_chain_id=int.from_bytes(data[28:36], "big"),
            evm_bridge=data[36:56],
        )


def sweep(nimiq: NimiqProbe, evm: EvmProbe, addresses: Addresses) -> SweepResult:
    # Nimiq first, then the EVM chain at one block: every lock a mint pays and every
    # burn a release pays, or a root commits to, is then in what was read.
    locks, releases = nimiq.bridge_locks_and_releases(addresses.nimiq_bridge)
    balance = nimiq.balance(addresses.nimiq_bridge)
    written, violations = _replay_oracle(nimiq, addresses.nimiq_oracle)
    block = evm.block_number()
    chain_id = evm.chain_id()
    supply = evm.wnim_total_supply(addresses.evm_bridge, block)
    mints = evm.mint_events(addresses.evm_bridge, block)
    tree = RecordTree(
        evm.forwarded_records(addresses.evm_oracle, addresses.evm_start_block, block)
    )

    evm_bridge = _evm_bytes(addresses.evm_bridge)
    burns: list[tuple[int, Burn]] = []  # (record position, burn)
    for position, forwarded in enumerate(tree.records):
        if forwarded.record[:20] != evm_bridge:
            continue  # anyone may forward; only the bridge's records are burns
        try:
            burns.append((position, Burn.parse(forwarded.record)))
        except ValueError:
            violations.append(
                Violation("I2", f"record {position} from the bridge is not a burn")
            )

    locked_luna = sum(t.value for t in locks)
    # A release pays its fee out of the burned amount, so the bridge pays value + fee.
    released_luna = sum(t.value + t.fee for t in releases)
    # wNIM's base unit is the luna, so mints and burns compare with locks and releases as is.
    minted = sum(int(e.args.amount) for e in mints)
    burned = sum(b.amount_luna for _, b in burns)

    # Supply is only ever moved by mint() and burn(); if it has drifted from
    # their difference, every figure below is measuring the wrong thing.
    if supply != minted - burned:
        violations.append(
            Violation(
                "I1",
                f"totalSupply(wNIM)={supply} but minted-burned={minted - burned} "
                f"(minted={minted}, burned={burned})",
            )
        )

    # I1 — no unbacked wrapped supply. Minting more than has ever been locked is
    # the unbacked-supply failure; minting less just means a lock is in flight.
    if minted > locked_luna:
        violations.append(
            Violation(
                "I1",
                f"minted {minted} exceeds locked {locked_luna} by "
                f"{minted - locked_luna} (unbacked wrapped supply)",
            )
        )
    mint_violations, minted_locks = _check_mints(
        nimiq, locks, mints, chain_id, evm_bridge
    )
    violations.extend(mint_violations)

    # Only a burn naming this Nimiq bridge, on this chain, can release here.
    this_bridge = nimiq_address_to_bytes(addresses.nimiq_bridge)
    burns = [
        (p, b)
        for p, b in burns
        if b.nimiq_bridge == this_bridge and b.chain_id == chain_id
    ]

    # I2 — no over-release. Releasing more than has been burned pays out value
    # that was never destroyed; releasing less just means a burn is in flight.
    burned_here = sum(b.amount_luna for _, b in burns)
    if released_luna > burned_here:
        violations.append(
            Violation(
                "I2",
                f"released {released_luna} exceeds burned {burned_here} by "
                f"{released_luna - burned_here} (over-release)",
            )
        )

    covered, root_violations = _check_roots(tree, written)
    violations.extend(root_violations)
    targets = {b.target for _, b in burns}
    targets |= {nimiq_address_to_bytes(t.recipient) for t in releases}
    stored = {
        target: nimiq.bridge_nonce(
            addresses.nimiq_bridge, bytes_to_nimiq_address(target)
        )
        for target in targets
    }
    release_violations, released = _check_releases(releases, burns, stored, covered)
    violations.extend(release_violations)
    violations.extend(_check_burn_nonces(burns))

    # I4 — custody isolation: the bridge account holds exactly seed + locks - releases.
    expected = BRIDGE_CREATION_SEED_LUNA + locked_luna - released_luna
    if balance != expected:
        violations.append(
            Violation(
                "I4",
                f"bridge balance {balance} != seed+locked-released {expected} "
                f"(fees or non-release outflow touched custody)",
            )
        )

    pending, lost = _unminted_locks(locks, minted_locks, mints, chain_id, evm_bridge)
    # A burn no release paid is lost once its target's nonce has passed it.
    for position, burn in burns:
        if position not in released:
            record = tree.records[position]
            by_nonce = pending if burn.nonce > stored[burn.target] else lost
            by_nonce.burns[f"{record.tx_hash}:{record.log_index}"] = burn.amount_luna
    return SweepResult(violations=violations, pending=pending, lost=lost)


def _evm_bytes(address: str) -> bytes:
    return bytes.fromhex(address.removeprefix("0x"))


def _check_mints(
    nimiq, locks, mints, chain_id: int, evm_bridge: bytes
) -> tuple[list[Violation], set[str]]:
    """I1/I3 — each `Minted` log pays a distinct lock on this bridge, found by its leaf:
    its value in wNIM, to the destination and with the nonce the lock names, and only
    if the lock names this EVM chain and bridge. Each destination mints nonces 1..N.
    Returns the hashes of the locks paid."""
    violations: list[Violation] = []
    paid: set[str] = set()
    parsed = [lock for lock in map(Lock.parse, locks) if lock is not None]
    by_redeemer: dict[tuple[bytes, int], list[Lock]] = defaultdict(list)
    for lock in parsed:
        by_redeemer[(lock.destination, lock.nonce)].append(lock)

    def leaf_of(lock: Lock) -> bytes | None:
        return nimiq.lock_leaf(lock.tx_hash, lock.block_number)

    seen: set[bytes] = set()
    nonces: dict[bytes, list[int]] = defaultdict(list)
    for mint in mints:
        destination = _evm_bytes(mint.args.destination)
        nonce, leaf, amount = (
            int(mint.args.nonce),
            bytes(mint.args.leaf),
            int(mint.args.amount),
        )
        nonces[destination].append(nonce)
        if leaf in seen:
            violations.append(Violation("I3", f"lock leaf {leaf.hex()} minted twice"))
            continue
        seen.add(leaf)

        # The lock it names is found by its payload, unless the mint misread it.
        named = by_redeemer[(destination, nonce)]
        lock = next((c for c in named if leaf_of(c) == leaf), None) or next(
            (c for c in parsed if c not in named and leaf_of(c) == leaf), None
        )
        mint_desc = f"mint of {amount} to 0x{destination.hex()} at nonce {nonce}"
        if lock is not None:
            paid.add(lock.tx_hash)
        if lock is None:
            violations.append(
                Violation(
                    "I1", f"{mint_desc} names leaf {leaf.hex()}, no lock's (unbacked)"
                )
            )
        elif (lock.evm_chain_id, lock.evm_bridge) != (chain_id, evm_bridge):
            violations.append(
                Violation(
                    "I1",
                    f"{mint_desc} pays lock {lock.tx_hash}, which names chain "
                    f"{lock.evm_chain_id} and bridge 0x{lock.evm_bridge.hex()}",
                )
            )
        elif (lock.destination, lock.nonce) != (destination, nonce):
            violations.append(
                Violation(
                    "I1",
                    f"{mint_desc} pays lock {lock.tx_hash}, which names "
                    f"0x{lock.destination.hex()} at nonce {lock.nonce}",
                )
            )
        elif amount != lock.value:
            violations.append(
                Violation(
                    "I1", f"{mint_desc} pays lock {lock.tx_hash} of {lock.value} luna"
                )
            )

    for destination, minted in nonces.items():
        if sorted(minted) != list(range(1, len(minted) + 1)):
            violations.append(
                Violation("I3", f"0x{destination.hex()} minted nonces {sorted(minted)}")
            )
    return violations, paid


def _unminted_locks(
    locks, minted: set[str], mints, chain_id: int, evm_bridge: bytes
) -> tuple[Transfers, Transfers]:
    """Each lock no mint paid: pending while its destination can still mint it, else
    lost, as when it names another chain or bridge or its nonce has been minted."""
    last: dict[bytes, int] = defaultdict(int)
    for mint in mints:
        destination = _evm_bytes(mint.args.destination)
        last[destination] = max(last[destination], int(mint.args.nonce))
    pending, lost = Transfers(), Transfers()
    for tx in locks:
        if tx.hash in minted:
            continue
        lock = Lock.parse(tx)
        mintable = (
            lock is not None
            and (lock.evm_chain_id, lock.evm_bridge) == (chain_id, evm_bridge)
            and lock.nonce > last[lock.destination]
        )
        (pending if mintable else lost).locks[tx.hash] = tx.value
    return pending, lost


def _replay_oracle(nimiq, oracle: str) -> tuple[list[bytes], list[Violation]]:
    """Every value written to the Nimiq oracle, oldest first, and whether replaying them
    under the ring rule gives the slots it holds. The slots are read on both sides of
    the history, so a write landing in between is read again rather than reported."""
    for _ in range(3):
        slots = nimiq.oracle_hashes(oracle)
        written = nimiq.oracle_writes(oracle)
        if nimiq.oracle_hashes(oracle) == slots:
            break
    ring = OracleRing(nimiq.oracle_hash_count(oracle), written)
    if written and ring.slots != slots:
        return written, [
            Violation("I2", "the oracle's writes do not replay to its slots")
        ]
    return written, []


def _check_roots(tree: RecordTree, written: list[bytes]) -> tuple[int, list[Violation]]:
    """I2 — every value written to the oracle is the root of a prefix of the forwarded
    records of whole blocks, the only roots a relayer writes, so a release can only prove
    a real record. Returns the longest prefix."""
    roots = {tree.root(k): k for k in tree.block_prefixes()}
    covered, violations = 0, []
    for index, value in enumerate(written):
        if value in roots:
            covered = max(covered, roots[value])
        else:
            violations.append(
                Violation(
                    "I2",
                    f"oracle index {index} holds {value.hex()}, the root of no prefix of "
                    "whole blocks of the forwarded records",
                )
            )
    return covered, violations


def _check_releases(
    releases, burns, stored: dict[bytes, int], covered: int
) -> tuple[list[Violation], set[int]]:
    """I2/I3 — every release pays the burn whose record it proves, and each nonce once.

    A release carries the record it proves, so it is paired with that burn by identity:
    of two burns naming one target and nonce, it pays the one it names. Consensus only
    accepts nonce `stored + 1` per target, so a target's releases prove exactly nonces
    1..N for its stored nonce N. A burn can only be released once an oracle root covers
    its record. Returns the positions of the burns paid.
    """
    violations: list[Violation] = []
    positions: dict[Burn, list[int]] = defaultdict(list)
    for position, burn in burns:
        positions[burn].append(position)

    paid: set[int] = set()
    nonces: dict[bytes, list[int]] = {target: [] for target in stored}
    for tx in releases:
        recipient = nimiq_address_to_bytes(tx.recipient)
        desc = f"release of {tx.value + tx.fee} luna to {tx.recipient}"
        burn = _proven_burn(tx)
        if burn is None:
            violations.append(Violation("I2", f"{desc} proves no burn record"))
            continue
        nonces[recipient].append(burn.nonce)
        burn_desc = (
            f"a burn of {burn.amount_luna} luna to "
            f"{bytes_to_nimiq_address(burn.target)} at nonce {burn.nonce}"
        )
        if not positions[burn]:
            violations.append(
                Violation("I2", f"{desc} proves {burn_desc} with no burn behind it")
            )
            continue
        position = positions[burn][0]  # identical records are interchangeable
        paid.add(position)
        if (burn.target, burn.amount_luna) != (recipient, tx.value + tx.fee):
            violations.append(Violation("I2", f"{desc} proves {burn_desc}"))
        if position >= covered:
            violations.append(
                Violation("I2", f"{desc} proves {burn_desc} no oracle root covers")
            )

    for target, proven in nonces.items():
        if sorted(proven) != list(range(1, stored[target] + 1)):
            violations.append(
                Violation(
                    "I3",
                    f"{bytes_to_nimiq_address(target)} was released nonces "
                    f"{sorted(proven)} but its bridge nonce is {stored[target]} "
                    "(each nonce must release exactly once)",
                )
            )
    return violations, paid


def _proven_burn(release) -> Burn | None:
    """The burn a release proves: its sender data's record, behind a varint length."""
    data, length, at = release.sender_data, 0, 0
    for shift in range(0, 64, 7):
        if at == len(data):
            return None
        length |= (data[at] & 0x7F) << shift
        at += 1
        if not data[at - 1] & 0x80:
            break
    try:
        return Burn.parse(data[at : at + length])
    except ValueError:
        return None


def _check_burn_nonces(burns) -> list[Violation]:
    """I3 — burn nonces are contiguous per target, so no release can be skipped. Two
    burns may share a nonce; only one of them can release."""
    violations: list[Violation] = []
    per_target: dict[bytes, set[int]] = defaultdict(set)
    for _, burn in burns:
        per_target[burn.target].add(burn.nonce)

    for target, nonces in per_target.items():
        if sorted(nonces) != list(range(min(nonces), min(nonces) + len(nonces))):
            violations.append(
                Violation(
                    "I3",
                    f"non-sequential burn nonces for {bytes_to_nimiq_address(target)}: "
                    f"{sorted(nonces)}",
                )
            )
    return violations
