"""Lock direction (Nimiq → EVM): the lock and mint flows and commands.

`lock` sends NIM to the Nimiq bridge with recipient data naming the destination's next mint
nonce, the destination, and the EVM chain and bridge that may mint it, and waits until a macro
block covers it. The tool runs one transfer at a time: a second lock to a destination whose first
is unminted takes the same nonce, and only one of the two can mint.

`mint` fetches the lock's history proof and a header from the Nimiq node, proves the lock on the
EVM chain in three segments (history proof → header → oracle ring) and calls `mint` from the
destination, or signs the EIP-712 authorization a sponsor submits with `mintWithSignature`. Either
way the tokens go to the destination. The header is the first one the EVM oracle stores after the
lock: its macro block, or where the oracle stores only some, the next one it stores; where it
stores only the election blocks, the one that closes the lock's epoch.
"""

import asyncio
import contextlib
import json
import logging
import sys
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any, NoReturn

import click
from web3 import Web3

from .address import (
    eth_address_to_bytes,
    nimiq_address_to_bytes,
    validate_eth_address,
)
from .config import BridgeConfig
from .conversion import parse_nim_amount
from .errors import (
    BridgeOrchestratorError,
    EvmClientError,
    NimiqClientError,
    TransactionRefusedError,
    TransferFailedError,
)
from .evm_client import EvmClient, require_bridge_wiring
from .evm_mint import MintCall, OracleState
from .lock_proof import (
    HeaderFormat,
    HistoryProof,
    Lock,
    LockProofError,
    MacroHeader,
    check_lock_proof,
    header_version,
)
from .mint_tx_builder import build_lock_recipient_data, build_signed_lock_transaction
from .nimiq_client import NimiqClient
from .nimiq_lock import normalize_tx_hash
from .nimiq_rpc_wallet_ws import NimiqWalletRPCError
from .progress import ProgressFn, emit
from .retry import TransientError

logger = logging.getLogger(__name__)

_BROADCAST_ATTEMPTS = 3

# Where the EVM oracle stores only some macro blocks, `mint` waits for the next one it stores only
# if it is at most this many blocks away, ten minutes at a block a second; further away, it says
# when to come back.
_HEADER_WAIT_BLOCKS = 600
# How long it waits for those blocks before taking the Nimiq node to be stuck.
_HEADER_WAIT_SECONDS = 900
_HEADER_POLL_SECONDS = 2.0

# The exit status of `mint` for a lock that can mint, but not yet: sysexits' EX_TEMPFAIL.
EXIT_NOT_YET = 75


class NotYetMintable(BridgeOrchestratorError):
    """The lock can mint once the EVM oracle stores a header that is still far away."""


def _about(blocks: int) -> str:
    """`blocks` Nimiq blocks as a rough time, at a block a second."""
    minutes = round(blocks / 60)
    if minutes < 1:
        return f"about {blocks} s"
    hours, minutes = divmod(minutes, 60)
    return f"about {hours} h {minutes} min" if hours else f"about {minutes} min"


def _stored_block(oracle: OracleState, height: int) -> str:
    """Nimiq block `height`, which `oracle` stores, named for the user."""
    if oracle.is_election_block(height):
        return f"Nimiq block {height}, the election block that closes the lock's epoch"
    return f"Nimiq block {height}, the next macro block it stores"


def _proof_deadline(oracle: OracleState, final_at: int, head: int) -> str:
    """Until when a full node serves the proof of a lock final at `final_at`, said at `head`.
    With the default `max_epochs_stored` it keeps the lock's epoch until the election block that
    closes the next one."""
    deadline = oracle.epoch_end(final_at) + oracle.blocks_per_epoch
    return (
        "A full node with the default max_epochs_stored serves its proof until block "
        f"{deadline}, {_about(deadline - head)} from now."
    )


@dataclass(frozen=True)
class LockTarget:
    """Where this configuration's locks mint, checked against the EVM bridge's own wiring."""

    nimiq_network_id: int
    nimiq_bridge: bytes
    evm_chain_id: int
    evm_bridge: str
    evm_oracle: str

    def binds(self, lock: Lock) -> bool:
        return lock.evm_chain_id == self.evm_chain_id and lock.evm_bridge == eth_address_to_bytes(
            self.evm_bridge
        )


@dataclass(frozen=True)
class ProvenLock:
    """A lock's history proof and header, and both read as the EVM bridge reads them."""

    proof: HistoryProof
    header: bytes
    lock: Lock
    parsed: MacroHeader
    # The macro block that finalized the lock, at or before `proven_at`.
    final_at: int
    # The macro block the proof is against.
    proven_at: int


class LockFlow:
    """Lock-direction methods of `BridgeOrchestrator`."""

    config: BridgeConfig
    evm_client: EvmClient
    nimiq_client: NimiqClient

    async def _lock_target(self) -> LockTarget:
        """Resolve the configured bridges, and refuse a configuration whose locks could never
        mint: a lock bound to the wrong chain, bridge or Nimiq network loses its NIM."""
        cfg = self.config
        if not cfg.evm_bridge_address:
            raise BridgeOrchestratorError("evm_bridge_address is not configured")
        if not cfg.nimiq_bridge_address:
            raise BridgeOrchestratorError("nimiq_bridge_address is not configured")
        evm_bridge = Web3.to_checksum_address(cfg.evm_bridge_address)
        nimiq_bridge = nimiq_address_to_bytes(cfg.nimiq_bridge_address)
        network_id = self.nimiq_client.nimiq_network_id
        chain_id = self.evm_client.chain_id
        bound_network, oracle = await require_bridge_wiring(
            self.evm_client, cfg, evm_bridge, nimiq_bridge
        )
        if bound_network != network_id:
            raise BridgeOrchestratorError(
                f"The EVM bridge mints locks from Nimiq network {bound_network}, but network "
                f"'{cfg.network_id}' is {network_id}"
            )
        # The bridge mints against its own oracle, which its owner can replace.
        if int(oracle, 16) == 0:
            raise BridgeOrchestratorError("The EVM bridge has no oracle set")
        configured = cfg.evm_oracle_address
        if configured and Web3.to_checksum_address(configured) != oracle:
            raise BridgeOrchestratorError(
                f"The EVM bridge mints against oracle {oracle}, not the configured "
                f"evm_oracle_address {configured}"
            )
        return LockTarget(network_id, nimiq_bridge, chain_id, evm_bridge, oracle)

    async def _header_format(self, target: LockTarget, header: bytes) -> HeaderFormat:
        """The format the EVM bridge reads `header` with: the oracle's for the header's version."""
        try:
            return await self.evm_client.get_header_format(
                target.evm_oracle, header_version(header)
            )
        except (LockProofError, EvmClientError) as e:
            raise BridgeOrchestratorError(f"Cannot read the lock's macro header: {e}") from e

    async def _prove_lock(
        self,
        tx_hash: str,
        target: LockTarget,
        oracle: OracleState | None = None,
        wait_for_header: bool = True,
    ) -> ProvenLock:
        """The lock's history proof against the first macro block that covers it, from the
        Nimiq node, checked as the EVM bridge checks it. With `oracle`, against the first block
        that oracle stores from there, once the chain has it: where it stores only election
        blocks, the one that closes the lock's epoch. With `wait_for_header` false, against the
        lock's own macro block until the chain has the block the oracle stores."""
        rpc = self.nimiq_client.rpc_wallet
        try:
            try:
                macro = await rpc.wait_for_transaction_in_macro_block(tx_hash)
            except NimiqWalletRPCError as e:
                tx = await rpc.get_transaction_by_hash(tx_hash)
                if tx and tx.get("executionResult") is False:
                    raise TransferFailedError(f"Lock {tx_hash} failed on Nimiq") from e
                if not tx:
                    raise BridgeOrchestratorError(
                        f"The Nimiq node does not know lock {tx_hash}: it was not included, or "
                        "the node pruned its epoch, and a lock older than about a day needs a "
                        "history node"
                    ) from e
                raise BridgeOrchestratorError(f"Lock {tx_hash} is not final: {e}") from e
            at = macro if oracle is None else oracle.stored_height_from(macro)
            if at != macro:
                if wait_for_header:
                    await self._wait_for_stored_header(tx_hash, macro, at, oracle)
                elif await rpc.get_block_number() < at:
                    at = macro
            proof = await self.nimiq_client.get_transaction_history_proof(tx_hash, at)
            header = await self.nimiq_client.get_raw_macro_header(at)
        except (NimiqClientError, NimiqWalletRPCError, TransientError) as e:
            raise BridgeOrchestratorError(
                f"Cannot fetch the history proof of lock {tx_hash}: {e}"
            ) from e
        fmt = await self._header_format(target, header)
        try:
            lock, parsed = check_lock_proof(
                proof, header, fmt, target.nimiq_bridge, target.nimiq_network_id
            )
        except LockProofError as e:
            raise BridgeOrchestratorError(f"Lock {tx_hash} cannot mint: {e}") from e
        logger.info(f"Lock {tx_hash} is final in macro block {macro}, proven at block {at}")
        return ProvenLock(proof, header, lock, parsed, macro, at)

    async def _wait_for_stored_header(
        self, tx_hash: str, final_at: int, height: int, oracle: OracleState
    ) -> None:
        """Wait for the Nimiq chain to reach `height`, the next block `oracle` stores after
        `final_at`, the lock's macro block, if it is at most `_HEADER_WAIT_BLOCKS` away."""
        rpc = self.nimiq_client.rpc_wallet
        deadline = time.monotonic() + _HEADER_WAIT_SECONDS
        while (head := await rpc.get_block_number()) < height:
            if height - head > _HEADER_WAIT_BLOCKS:
                raise NotYetMintable(
                    f"Lock {tx_hash} is final and can mint once the EVM oracle stores "
                    f"{_stored_block(oracle, height)}, {height - head} blocks from now, "
                    f"{_about(height - head)}. Run `mint` again then. "
                    f"{_proof_deadline(oracle, final_at, head)}"
                )
            if time.monotonic() > deadline:
                raise BridgeOrchestratorError(
                    f"The Nimiq node did not reach block {height} within "
                    f"{_HEADER_WAIT_SECONDS} s; it is at {head}"
                )
            await asyncio.sleep(_HEADER_POLL_SECONDS)

    async def _mint_destination(self, tx_hash: str, lock: Lock, target: LockTarget) -> str:
        """The address `lock` mints to, refused unless it names this bridge and is next there."""
        if not target.binds(lock):
            raise BridgeOrchestratorError(
                f"Lock {tx_hash} names chain {lock.evm_chain_id} and bridge "
                f"0x{lock.evm_bridge.hex()}, not the configured bridge; it cannot mint here"
            )
        if lock.destination == bytes(20):
            # `lock` refuses one, but another wallet may make it. The bridge never mints it.
            raise BridgeOrchestratorError(f"Lock {tx_hash} is to the zero address: it never mints")
        destination = Web3.to_checksum_address(lock.destination)

        on_chain = await self.evm_client.get_mint_nonce(target.evm_bridge, destination)
        if lock.nonce <= on_chain:
            raise BridgeOrchestratorError(
                f"{destination} already consumed nonce {lock.nonce}: this lock was minted, or "
                "another lock with the same nonce was"
            )
        if lock.nonce > on_chain + 1:
            raise BridgeOrchestratorError(
                f"Lock {tx_hash} has nonce {lock.nonce}, but {destination} is at nonce "
                f"{on_chain}: the lock with nonce {on_chain + 1} must mint first"
            )
        return destination

    async def _mint_call(
        self, target: LockTarget, proven: ProvenLock, state: OracleState | None = None
    ) -> MintCall:
        """The arguments of `mint` for `proven`, once the oracle the EVM bridge mints against
        stores its header: as of `state` if it does there already."""
        height = proven.proof.block_number
        if state is None:
            state = await self.evm_client.wait_for_oracle_height(target.evm_oracle, height)
        index = state.index_for_height(height)
        ring = await self.evm_client.build_ring(
            target.evm_oracle, state, index, proven.parsed.block_hash, height
        )
        return MintCall(proof=proven.proof, header=proven.header, index=index, ring=ring)

    async def build_mint_call(self, nimiq_tx_hash: str) -> MintCall:
        """The arguments of `mint` for the lock `nimiq_tx_hash`, proven as `mint` proves it, but
        without its checks that the lock names this bridge, takes its destination's next nonce
        and has a lock parser, so the EVM bridge's own refusal can be seen."""
        target = await self._lock_target()
        oracle = await self.evm_client.get_oracle_state(target.evm_oracle)
        proven = await self._prove_lock(normalize_tx_hash(nimiq_tx_hash), target, oracle)
        return await self._mint_call(target, proven)

    # ---- lock: send NIM to the Nimiq bridge -----------------------------------------------------

    async def execute_lock_flow(
        self,
        evm_destination: str,
        value_luna: int,
        fee_luna: int = 0,
        wait: bool = True,
        on_sent: Callable[[str], None] | None = None,
        progress: ProgressFn | None = None,
    ) -> dict[str, Any]:
        """Lock `value_luna` for minting to `evm_destination`.

        The nonce is `mintNonces` + 1: the tool runs one transfer at a time, so a lock left
        unminted takes the nonce of the next lock to the same destination. With `wait`, waits for
        the macro block that covers the lock and checks its proof. `on_sent` gets the lock's hash
        once it may have reached the network; errors redact hashes. `progress` is told of each of
        `LOCK_STEPS`.
        """
        emit(progress, "lock_check", "start", destination=evm_destination, value_luna=value_luna)
        destination = self._lock_destination(evm_destination)
        target = await self._lock_target()
        emit(progress, "lock_check", "done", destination=destination)

        emit(progress, "lock_nonce", "start")
        nonce = await self.evm_client.get_mint_nonce(target.evm_bridge, destination) + 1
        emit(progress, "lock_nonce", "done", nonce=nonce)

        emit(progress, "lock_send", "start")
        head = await self.nimiq_client.rpc_wallet.get_block_number()
        tx, tx_hash, _sender = build_signed_lock_transaction(
            sender_private_key_hex=self.config.nimiq_private_key,
            recipient_address=target.nimiq_bridge,
            recipient_data=build_lock_recipient_data(
                nonce,
                eth_address_to_bytes(destination),
                target.evm_chain_id,
                eth_address_to_bytes(target.evm_bridge),
            ),
            value_luna=value_luna,
            fee_luna=fee_luna,
            validity_start_height=head,
            network_id=target.nimiq_network_id,
        )
        await self._broadcast_lock(tx, tx_hash.hex(), on_sent)
        logger.info(
            "Lock sent",
            extra={"tx_hash": tx_hash.hex(), "nonce": nonce, "destination": destination},
        )
        emit(progress, "lock_send", "done", nimiq_tx_hash=tx_hash.hex())

        result: dict[str, Any] = {
            "nimiq_tx_hash": tx_hash.hex(),
            "destination": destination,
            "nonce": nonce,
            "value_luna": value_luna,
            "fee_luna": fee_luna,
            "status": "broadcast",
        }
        if not wait:
            return result
        emit(progress, "lock_final", "start")
        try:
            proven = await self._prove_lock(tx_hash.hex(), target)
        except TransferFailedError:
            raise
        except BridgeOrchestratorError as e:
            # The lock is out; `mint` proves it once it is final.
            logger.warning(f"Lock broadcast, but not yet provable: {e}")
            result["warning"] = str(e)
            return result
        result["macro_block_number"] = proven.final_at
        result["status"] = "final"
        # Where the oracle stores only some macro blocks, the lock mints once it stores the next.
        # The lock is final either way, so no failure to read when, whatever web3 or the node
        # raises, fails the lock.
        try:
            oracle = await self.evm_client.get_oracle_state(target.evm_oracle)
            mintable_at = oracle.stored_height_from(proven.final_at)
            head = await self.nimiq_client.rpc_wallet.get_block_number()
        except Exception as e:
            logger.warning(f"Lock final, but when it becomes mintable is unknown: {e}")
            emit(progress, "lock_final", "done", macro_block_number=proven.final_at)
            return result
        result["mintable_at_block"] = mintable_at
        emit(
            progress,
            "lock_final",
            "done",
            macro_block_number=proven.final_at,
            mintable_at_block=mintable_at,
        )
        if mintable_at != proven.final_at:
            result["note"] = (
                f"Mintable once the EVM oracle stores {_stored_block(oracle, mintable_at)}, "
                f"{_about(max(mintable_at - head, 0))} from now. "
                f"{_proof_deadline(oracle, proven.final_at, head)}"
            )
        return result

    @staticmethod
    def _lock_destination(evm_destination: str) -> str:
        """The checksummed address a lock is for, refused if the bridge could never mint to it."""
        if not validate_eth_address(evm_destination):
            raise BridgeOrchestratorError(f"Invalid EVM address: {evm_destination}")
        destination = Web3.to_checksum_address(evm_destination)
        if eth_address_to_bytes(destination) == bytes(20):
            # The bridge never mints to it, so the lock's NIM would stay locked.
            raise BridgeOrchestratorError("A lock to the zero address can never be minted")
        return destination

    async def _broadcast_lock(
        self, raw_tx: bytes, tx_hash: str, on_sent: Callable[[str], None] | None
    ) -> None:
        """Send the signed lock, resending the same bytes if the connection fails.

        A refusal of the first attempt means the lock was not sent. After a lost connection the
        node may already hold it, so a refusal then is only logged. A node that stays out of
        reach, or fails after its mempool took the lock, leaves the lock possibly sent.
        """
        maybe_sent = False
        for attempt in range(1, _BROADCAST_ATTEMPTS + 1):
            try:
                sent = await self.nimiq_client.send_raw_lock(raw_tx)
            except TransientError as e:
                logger.warning(f"Broadcasting the lock failed (attempt {attempt}): {e}")
                maybe_sent = True
                await asyncio.sleep(2 * attempt)
                with contextlib.suppress(NimiqClientError):
                    await self.nimiq_client.connect()
                continue
            except TransactionRefusedError as e:
                if not maybe_sent:
                    raise BridgeOrchestratorError(f"The Nimiq node refused the lock: {e}") from e
                logger.warning(f"The node refused the resent lock, which it may already hold: {e}")
                break
            except NimiqClientError as e:
                self._lock_maybe_sent(tx_hash, on_sent, f"The Nimiq node failed to send it: {e}", e)
            if sent != tx_hash:
                raise BridgeOrchestratorError(
                    f"The Nimiq node reported transaction {sent} for lock {tx_hash}"
                )
            break
        else:
            self._lock_maybe_sent(
                tx_hash, on_sent, "Could not reach the Nimiq node to broadcast it"
            )
        if on_sent:
            on_sent(tx_hash)

    @staticmethod
    def _lock_maybe_sent(
        tx_hash: str,
        on_sent: Callable[[str], None] | None,
        reason: str,
        cause: Exception | None = None,
    ) -> NoReturn:
        """Report the hash of a lock whose broadcast failed with an unknown outcome, and raise."""
        if on_sent:
            on_sent(tx_hash)
        raise BridgeOrchestratorError(
            f"The lock may have been sent. {reason}. Do not lock again: a new lock would carry the "
            "same nonce. Once it is included, mint it with `mint` and its hash."
        ) from cause

    # ---- mint: prove the lock on the EVM chain --------------------------------------------------------

    async def execute_mint_flow(
        self,
        nimiq_tx_hash: str,
        authorize: bool = False,
        signature: bytes | None = None,
        progress: ProgressFn | None = None,
    ) -> dict[str, Any]:
        """Mint the lock `nimiq_tx_hash`, or authorize a sponsor to.

        The lock's history proof and header come from the Nimiq node, which needs the history
        index. A full node prunes the lock's epoch after about a day, so a later mint needs a
        history node. `progress` is told of each of `MINT_STEPS`.
        """
        tx_hash = normalize_tx_hash(nimiq_tx_hash)
        emit(progress, "mint_check", "start", nimiq_tx_hash=tx_hash)
        # Checked first, so a missing start block does not surface only after the waits.
        self.evm_client.oracle_scan_floor()
        target = await self._lock_target()
        oracle = await self.evm_client.get_oracle_state(target.evm_oracle)
        # Proven before any wait for the header the oracle stores, so that a lock that can never
        # mint is refused at once: against the block the oracle stores if the chain has it, and
        # otherwise against the lock's own macro block, whose epoch is then still open, so the
        # node has not pruned it.
        proven = await self._prove_lock(tx_hash, target, oracle, wait_for_header=False)
        lock = proven.lock
        destination = await self._mint_destination(tx_hash, lock, target)

        account = self.evm_client.address
        if (authorize or signature is None) and account != destination:
            raise BridgeOrchestratorError(
                f"The configured EVM key is {account}, but only the lock's destination "
                f"{destination} can mint it or authorize a sponsor"
            )
        emit(
            progress,
            "mint_check",
            "done",
            destination=destination,
            nonce=lock.nonce,
            value_luna=lock.value,
            macro_block_number=proven.final_at,
        )

        stored_at = oracle.stored_height_from(proven.proven_at)
        emit(progress, "mint_header", "start", mintable_at_block=stored_at)
        if stored_at != proven.proven_at:
            proven = await self._prove_lock(tx_hash, target, oracle)
        emit(progress, "mint_header", "done", mintable_at_block=proven.proven_at)

        proof, parsed = proven.proof, proven.parsed
        leaf = proof.leaf
        summary = {
            "nimiq_tx_hash": tx_hash,
            "destination": destination,
            "nonce": lock.nonce,
            "value_luna": lock.value,
            "leaf": "0x" + leaf.hex(),
            "macro_block_number": proven.final_at,
            "proven_at_block": proof.block_number,
        }
        emit(progress, "mint_oracle", "start")
        try:
            # The bridge picks the parser by the version the header's history was written under,
            # which on an election block depends on the oracle having stored it.
            state = await self.evm_client.wait_for_oracle_height(
                target.evm_oracle, parsed.block_number
            )
            await self.evm_client.get_lock_parser(
                target.evm_bridge, parsed.version, parsed.block_number
            )
        except EvmClientError as e:
            raise BridgeOrchestratorError(f"Lock {tx_hash} cannot mint yet: {e}") from e
        emit(progress, "mint_oracle", "done", oracle_height=state.latest_height)

        emit(progress, "mint_send", "start")
        try:
            call = await self._mint_call(target, proven, state)
            if authorize:
                # The destination's own `mint` runs every check the sponsor's
                # `mintWithSignature` will, so a lock that cannot mint is never authorized.
                await self.evm_client.preflight_mint(target.evm_bridge, call)
            else:
                minted = await self.evm_client.send_mint(target.evm_bridge, call, signature)
        except EvmClientError as e:
            action = "Authorization" if authorize else "Mint"
            raise BridgeOrchestratorError(f"{action} failed: {e}") from e

        if authorize:
            sig = self.evm_client.sign_mint_authorization(
                target.evm_chain_id, target.evm_bridge, leaf
            )
            emit(progress, "mint_send", "done")
            return {**summary, "status": "authorized", "signature": "0x" + sig.hex()}
        emit(
            progress,
            "mint_send",
            "done",
            evm_tx_hash="0x" + minted["tx_hash"].removeprefix("0x"),
            evm_block_number=minted["block_number"],
            oracle_index=call.index,
        )
        return {
            **summary,
            "status": "minted",
            "oracle_index": call.index,
            "ring_length": len(call.ring),
            "evm_tx_hash": minted["tx_hash"],
            "evm_block_number": minted["block_number"],
            "gas_used": minted["gas_used"],
        }


# Errors that carry a message for the user; anything else is unexpected.
_EXPECTED_ERRORS = (
    BridgeOrchestratorError,
    NimiqClientError,
    NimiqWalletRPCError,
    EvmClientError,
    TransientError,
    ValueError,
)


def _run(action: str, run: Callable[[], Awaitable[dict[str, Any]]]) -> dict[str, Any]:
    """Run a command's flow, turning any failure into a one-line error and exit status 1, or
    `EXIT_NOT_YET` for a lock that can mint later."""
    try:
        return asyncio.run(run())
    except NotYetMintable as e:
        click.echo(f"Not mintable yet: {e}", err=True)
        sys.exit(EXIT_NOT_YET)
    except _EXPECTED_ERRORS as e:
        click.echo(f"✗ {action} failed: {e}", err=True)
    except Exception as e:
        logger.debug(f"Unexpected error during {action.lower()}", exc_info=True)
        click.echo(f"✗ Unexpected error: {e}", err=True)
    sys.exit(1)


def _echo_result(result: dict[str, Any]) -> None:
    width = max(len(k) for k in result)
    for key, value in result.items():
        click.echo(f"  {key.ljust(width)}  {value}")


@click.command()
@click.argument("evm_address")
@click.argument("amount")
@click.option("--fee", "fee_luna", type=int, default=0, show_default=True, help="Fee in luna.")
@click.option(
    "--no-wait",
    is_flag=True,
    help="Return once broadcast, without waiting for the macro block that makes it provable.",
)
@click.pass_context
def lock(ctx: click.Context, evm_address: str, amount: str, fee_luna: int, no_wait: bool) -> None:
    """Lock NIM on Nimiq for minting wNIM to EVM_ADDRESS on the EVM chain.

    The lock takes EVM_ADDRESS's next mint nonce, so mint each lock before locking again to the
    same address. Mint it with `bridge-tool mint <nimiq tx hash>`: about a minute after it is
    final, or where the EVM oracle stores only some macro blocks, once it stores the next one;
    where it stores only election blocks, the one that closes its epoch, up to 12 hours later.
    `lock` says which block that is.

    The lock's hash is printed once it is sent. If it is not final, do not lock again: mint it
    with `mint <nimiq tx hash>` once it is.

    \b
    Arguments:
      EVM_ADDRESS  Destination EVM address (0x...): the only account that can mint it.
      AMOUNT       Amount in NIM, at most 5 decimals (e.g., 10.5).
    """

    try:
        value_luna = parse_nim_amount(amount)
    except ValueError as e:
        click.echo(f"✗ Lock failed: {e}", err=True)
        sys.exit(1)

    def sent(tx_hash: str) -> None:
        click.echo(f"  Lock sent: {tx_hash}")

    async def _lock() -> dict[str, Any]:
        async with ctx.obj.orchestrator() as orchestrator:
            return await orchestrator.execute_lock_flow(
                evm_address, value_luna, fee_luna, wait=not no_wait, on_sent=sent
            )

    result = _run("Lock", _lock)
    note = result.pop("note", None)
    click.echo("✓ Lock " + ("final" if result["status"] == "final" else "broadcast"))
    _echo_result(result)
    if note:
        click.echo(f"\n{note}")
    click.echo(f"\nNext: bridge-tool mint {result['nimiq_tx_hash']}")


@click.command()
@click.argument("nimiq_tx_hash")
@click.option(
    "--authorize",
    is_flag=True,
    help="Sign an EIP-712 authorization for a sponsor instead of minting, once the same "
    "pre-flight passes. The configured EVM key must be the lock's destination.",
)
@click.option(
    "--signature",
    help="Submit the destination's authorization with mintWithSignature; the configured "
    "EVM key pays the gas.",
)
@click.pass_context
def mint(
    ctx: click.Context,
    nimiq_tx_hash: str,
    authorize: bool,
    signature: str | None,
) -> None:
    """Mint the wNIM of the lock NIMIQ_TX_HASH on the EVM chain.

    Fetches the lock's history proof and header from the Nimiq node, checks them locally, finds
    the oracle index and ring segment from the oracle's events, pre-flights, and calls `mint`
    from the destination. With --authorize, it prints the destination's authorization instead,
    after the same pre-flight, for a sponsor to submit with `--signature`.

    Where the EVM oracle stores only some macro blocks, the lock is proven against the next one
    it stores: the election block that closes its epoch, where it stores only those. `mint` first
    checks the lock's bridge, destination and nonce. It then waits for the block the oracle
    stores if that is at most about ten minutes away, and otherwise stops with exit status 75 and
    says when to run it again, and until when a full node serves the lock's proof.

    \b
    Example:
      bridge-tool --config config.toml mint 8100…d55f
    """
    if authorize and signature:
        click.echo("✗ --authorize and --signature exclude each other", err=True)
        sys.exit(1)
    try:
        sig = bytes.fromhex(signature.removeprefix("0x")) if signature else None
    except ValueError:
        click.echo("✗ --signature is not hex", err=True)
        sys.exit(1)

    async def _mint() -> dict[str, Any]:
        async with ctx.obj.orchestrator() as orchestrator:
            return await orchestrator.execute_mint_flow(
                nimiq_tx_hash, authorize=authorize, signature=sig
            )

    result = _run("Mint", _mint)
    if result["status"] == "authorized":
        click.echo("✓ Mint authorized. Give the sponsor:")
        click.echo(json.dumps(result, indent=2))
        click.echo(
            f"\nThe sponsor runs: bridge-tool mint {result['nimiq_tx_hash']} "
            f"--signature {result['signature']}"
        )
        return
    click.echo("✓ Minted")
    _echo_result(result)
