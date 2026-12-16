"""The EVM oracle's owner, compromised (Y-19, Y-26).

The EVM oracle checks a header's format and its place in the chain, not the
Nimiq validators' signatures, so its owner can store a header that no Nimiq
block has, and mint against it a lock that never happened. The independent
oracle-verifier, `stack.run_verifier`, compares every stored header with the
Nimiq chain.
"""

import struct

from web3 import Web3

from bridge_tool.lock_proof import parse_lock

from . import deploy
from .configgen import EVM_RELAYER_KEY


def fabricated_header(real: bytes, history_root: bytes | None = None) -> bytes:
    """`real` with another history root: `history_root`, or by default `real`'s
    own with every bit flipped. It passes every check the oracle makes, but it
    is no Nimiq block."""
    offset = deploy.header_format()[5]
    if history_root is None:
        history_root = bytes(b ^ 0xFF for b in real[offset : offset + 32])
    assert len(history_root) == 32
    return real[:offset] + history_root + real[offset + 32 :]


def forged_lock(
    historic_tx: bytes, nimiq_bridge: bytes, nonce: int, value_luna: int
) -> bytes:
    """A lock that never happened: `historic_tx`, a real lock to `nimiq_bridge`,
    with another nonce and value. No Nimiq block commits to its leaf."""
    lock = parse_lock(historic_tx, nimiq_bridge)
    data = (
        lock.nonce.to_bytes(8, "big")
        + lock.destination
        + lock.evm_chain_id.to_bytes(8, "big")
        + lock.evm_bridge
    )
    at = historic_tx.find(data)
    assert at >= 0 and historic_tx.find(data, at + 1) < 0, "recipient data not unique"
    # The value follows the recipient data.
    end = at + len(data)
    assert struct.unpack(">Q", historic_tx[end : end + 8])[0] == lock.value
    forged = (
        historic_tx[:at]
        + nonce.to_bytes(8, "big")
        + historic_tx[at + 8 : end]
        + struct.pack(">Q", value_luna)
        + historic_tx[end + 8 :]
    )
    parsed = parse_lock(forged, nimiq_bridge)
    assert (parsed.nonce, parsed.value) == (nonce, value_luna)
    return forged


def hand_over(w3: Web3, oracle, from_key: str, to_key: str) -> None:
    """Move `oracle` from its owner, `from_key`, to `to_key`: nominated, then
    accepted. The nomination queues behind any transaction of `from_key` still
    pending, such as a running relayer's."""
    to = w3.eth.account.from_key(to_key).address
    sender = w3.eth.account.from_key(from_key).address
    nominate = oracle.functions.transferOwnership(to).build_transaction(
        {"from": sender, "nonce": w3.eth.get_transaction_count(sender, "pending")}
    )
    deploy._send(w3, from_key, nominate)
    accept = oracle.functions.acceptOwnership().build_transaction({"from": to})
    deploy._send(w3, to_key, accept)
    assert oracle.functions.owner().call() == to


def submit_header(
    w3: Web3, oracle, header: bytes, owner_key: str = EVM_RELAYER_KEY
) -> dict:
    """Store `header` in `oracle` as its owner, `owner_key`: by default the
    relayer's, which owns the instance's oracle."""
    tx = oracle.functions.submit(header).build_transaction(
        {"from": w3.eth.account.from_key(owner_key).address}
    )
    return deploy._send(w3, owner_key, tx)
