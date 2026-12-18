"""Sending a signed Nimiq transaction so that a bad one is refused rather than lost.

`sendRawTransaction` publishes whatever it is given, and a transaction no mempool takes is gone
without a word. `pushTransaction` puts it into the node's own mempool first, which checks it
against the current state, other pending transactions included, and publishes it only if that
accepts it. Only full and history nodes have a mempool, and so the method.

The node broadcasts after its mempool took the transaction, so an error other than a refusal can
leave it pending there.
"""

from .errors import TransactionRefusedError

PUSH_METHOD = "pushTransaction"

_REJECTED = "Mempool rejected transaction: "


def refusal_of(error: Exception) -> TransactionRefusedError | None:
    """What `error`, from a `pushTransaction` call, says if it means the node did not send the
    transaction, or None if it may have."""
    text = str(error)
    if _REJECTED in text:
        return TransactionRefusedError(text.split(_REJECTED, 1)[1].removesuffix(")"))
    if "Method not found" in text:
        return TransactionRefusedError(
            f"it does not serve {PUSH_METHOD}. That takes a full or history node, with "
            f"{PUSH_METHOD} among its allowed_methods if it limits them"
        )
    return None
