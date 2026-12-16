"""Nimiq account funding via the node wallet, driven by the genesis faucet key.

Only the harness hands keys to the test node: the faucet's, which sends through the
wallet, and test users', whose releases `tamper.refusal` has the wallet sign. The tool
never does.
"""

import asyncio
import secrets

from bridge_tool.address import bytes_to_nimiq_address
from bridge_tool.nimiq_rpc_wallet_ws import NimiqWalletRPC
from bridge_tool.nimiq_transaction import (
    private_key_to_public_key,
    public_key_to_address,
)

from . import stack
from .configgen import NIMIQ_FAUCET_KEY, WALLET_PASSPHRASE


def _run(coro):
    return asyncio.run(coro)


def address_of(private_key: str) -> str:
    """The NQ address of `private_key`, derived locally."""
    public_key = private_key_to_public_key(private_key)
    return bytes_to_nimiq_address(public_key_to_address(public_key))


async def _unlocked(rpc: NimiqWalletRPC, private_key: str) -> str:
    """Import and unlock `private_key` in the test node's wallet; return its address."""
    result = await rpc._call(
        "importRawKey", [private_key.lower().removeprefix("0x"), WALLET_PASSPHRASE]
    )
    address = result.get("data", result) if isinstance(result, dict) else result
    await rpc._call("unlockAccount", [address, WALLET_PASSPHRASE, 0])
    return address


def import_key(private_key: str) -> str:
    """Import a key into the node wallet, unlock it, and return its NQ address."""
    return _run(_unlocked(NimiqWalletRPC(stack.NIMIQ_WS), private_key))


def create_account() -> tuple[str, str]:
    """Generate a fresh key, import it, and return (address, private_key)."""
    key = secrets.token_hex(32)
    return import_key(key), key


def fund(address: str, luna: int, wait: bool = True) -> str:
    """Send luna from the genesis faucet account to address."""

    async def _do() -> str:
        rpc = NimiqWalletRPC(stack.NIMIQ_WS)
        faucet = await _unlocked(rpc, NIMIQ_FAUCET_KEY)
        height = await rpc.get_block_number()
        return await rpc.send_basic_transaction(
            faucet, address, luna, 0, height, wait_for_confirmation=wait
        )

    return _run(_do())
