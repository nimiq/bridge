"""Burn direction (EVM → Nimiq): the init, burn and release flows and commands (§ 3.2, § 6.4)."""

import asyncio
import logging
import sys
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

import click

from .address import (
    AddressError,
    bytes_to_nimiq_address,
    nimiq_address_to_bytes,
    validate_nimiq_address,
)
from .bridge_monitor_client import BridgeMonitorClient
from .bridge_tx_builder import Release, address_of, public_key_of, release_value
from .burn_tree import (
    Burn,
    OracleRing,
    PathNode,
    RecordTree,
    fold,
    record_leaf,
)
from .chain_config import MAX_PROOF_DEPTH, chain_config
from .config import BridgeConfig
from .conversion import NIM_DECIMALS, is_luna_amount, parse_nim_amount
from .errors import (
    BridgeOrchestratorError,
    EvmClientError,
    NimiqClientError,
    TransactionRefusedError,
    TransferFailedError,
)
from .evm_client import EvmClient, require_bridge_wiring, require_rpc_chain
from .nimiq_client import NimiqClient
from .nimiq_release import (
    ORACLE_MAX_HASH_COUNT,
    ORACLE_SLOT_DEPOSIT,
    contracts_creation_cost,
)
from .progress import ProgressFn, emit

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class ReleaseProof:
    """A forwarded record and its path to the current value of the slot of `oracle_index`."""

    record: bytes
    path: tuple[PathNode, ...]
    oracle_index: int


class BurnFlow:
    """Burn-direction methods of `BridgeOrchestrator`."""

    config: BridgeConfig
    evm_client: EvmClient
    nimiq_client: NimiqClient
    monitor_client: BridgeMonitorClient
    _load_abi: Callable[[str], list]

    async def initialize_bridge(
        self,
        oracle_hash_count: int = ORACLE_MAX_HASH_COUNT,
        *,
        reuse: bool = False,
        deployed: dict[str, str] | None = None,
    ) -> dict[str, str]:
        """Deploy Oracle and Bridge contracts and initialize the bridge.

        This method:
        1. Refuses an EVM RPC of another chain than the configured one, and an EvmBridge
           whose wNIM is not denominated in luna
        2. Checks if contracts are already deployed (from config), and keeps them only with
           `reuse`
        3. If not, refuses to deploy before the EVM oracle's anchor election block, or with a
           key that cannot pay for both contracts
        4. Deploys a Blake2b Oracle contract to Nimiq
        5. Deploys Bridge contract to Nimiq with Oracle address and the configured chain's config
        6. Checks that the node holds both, the bridge naming that oracle and chain
        7. Stores contract addresses in config

        Args:
            oracle_hash_count: How many history roots the oracle retains
                (its ring-buffer capacity), at most `ORACLE_MAX_HASH_COUNT`
            reuse: Keep both configured Nimiq contracts when they exist, instead of refusing,
                if the bridge names the configured oracle and chain. Its account shows neither
                its source contract nor its program, so only the caller can vouch that they
                were created for this EvmBridge.
            deployed: Each contract is added to it once its creation is sent, with that
                transaction's hash, and with its address once it exists, so that a call that
                fails part way names what it left behind.

        Returns:
            Dictionary with contract addresses:
            {
                "oracle_address": "NQ...",
                "bridge_address": "NQ..."
            }

        Raises:
            BridgeOrchestratorError: If deployment fails or is refused
        """
        logger.info("Initializing bridge contracts")

        try:
            # Every check precedes the oracle, so a refusal leaves nothing deployed. The token's
            # unit is checked even when both contracts are reused.
            if not self.config.evm_bridge_address:
                raise BridgeOrchestratorError(
                    "evm_bridge_address is required: it is the bridge's source_contract"
                )
            require_rpc_chain(self.evm_client, self.config)
            self._require_luna_token()

            # Check if contracts are already deployed on-chain. A configured
            # address is only treated as "already deployed" if the account at
            # that address is actually of the expected contract type — a stale
            # placeholder will look like a Basic account and must be replaced.
            oracle_addr = self.config.nimiq_oracle_address
            bridge_addr = self.config.nimiq_bridge_address
            if oracle_addr and bridge_addr:
                bridge = await self._get_account(bridge_addr)
                oracle_type = (await self._get_account(oracle_addr)).get("type")
                bridge_type = bridge.get("type")
                if oracle_type == "oracle" and bridge_type == "bridge":
                    if not reuse:
                        raise BridgeOrchestratorError(
                            f"Both Nimiq contracts already exist ({oracle_addr}, {bridge_addr}). "
                            "The bridge's account shows neither its source contract nor its "
                            "program, so pass --reuse only if this version of bridge-tool "
                            f"created them for {self.config.evm_bridge_address}. To deploy "
                            "new ones, unset nimiq_oracle_address and nimiq_bridge_address."
                        )
                    self._require_bridge_config(bridge_addr, bridge, oracle_addr, "reuse")
                    logger.info(
                        "Contracts already deployed",
                        extra={"oracle": oracle_addr, "bridge": bridge_addr},
                    )
                    return {
                        "oracle_address": oracle_addr,
                        "bridge_address": bridge_addr,
                    }
                logger.warning(
                    "Configured contract addresses do not match on-chain account types; redeploying",
                    extra={
                        "oracle_address": oracle_addr,
                        "oracle_type": oracle_type,
                        "bridge_address": bridge_addr,
                        "bridge_type": bridge_type,
                    },
                )

            chain_id = self.evm_client.chain_id
            blob = chain_config(chain_id, self.config.evm_bridge_address)
            await self._require_past_anchor()
            await self.require_creation_funds(oracle_hash_count)

            # Deploy Oracle contract
            logger.info("Deploying Oracle contract to Nimiq")
            oracle_address = await self.nimiq_client.deploy_oracle_contract(
                hash_count=oracle_hash_count, on_sent=_listing(deployed, "Nimiq oracle")
            )
            if deployed is not None:
                deployed["Nimiq oracle"] = oracle_address
            logger.info("Oracle contract deployed", extra={"address": oracle_address})

            # Deploy Bridge contract with Oracle address
            logger.info(
                "Deploying Bridge contract to Nimiq", extra={"oracle_address": oracle_address}
            )
            bridge_address = await self.nimiq_client.deploy_bridge_contract(
                oracle_address, blob, chain_id, on_sent=_listing(deployed, "Nimiq bridge")
            )
            if deployed is not None:
                deployed["Nimiq bridge"] = bridge_address
            logger.info("Bridge contract deployed", extra={"address": bridge_address})
            await self._require_created(oracle_address, bridge_address)

            # Store contract addresses in config
            self.config.nimiq_oracle_address = oracle_address
            self.config.nimiq_bridge_address = bridge_address

            # Set contract addresses in Nimiq client
            self.nimiq_client.oracle_contract = oracle_address
            self.nimiq_client.bridge_contract = bridge_address

            logger.info(
                "Bridge initialization completed successfully",
                extra={"oracle_address": oracle_address, "bridge_address": bridge_address},
            )

            return {"oracle_address": oracle_address, "bridge_address": bridge_address}

        except BridgeOrchestratorError:
            raise
        except (NimiqClientError, Exception) as e:
            logger.error(
                "Failed to initialize bridge contracts", extra={"error": str(e)}, exc_info=True
            )
            raise BridgeOrchestratorError(f"Contract initialization failed: {e}") from e

    def _require_luna_token(self) -> None:
        """Refuse to create the bridge for an EvmBridge whose wNIM is not denominated in luna.

        The bridge reads a burn's amount as luna, so a wNIM of more decimals would release far more
        than was burned, and one of fewer far less.
        """
        token = self.config.evm_bridge_address
        decimals = self.evm_client.get_token_decimals(token)
        if decimals != NIM_DECIMALS:
            raise BridgeOrchestratorError(
                f"Refusing a bridge for {token}: its wNIM has {decimals} decimals, "
                f"not NIM's {NIM_DECIMALS}"
            )

    async def _require_past_anchor(self) -> None:
        """Refuse to create the bridge before the EVM oracle's anchor election block (§ 4.1).

        No lock from the epoch the anchor closes can be proven, so the bridge, and with it every
        lock, must come after it. Creation lands after the current head, so a head at or past the
        anchor suffices.
        """
        if not self.config.evm_oracle_address:
            raise BridgeOrchestratorError(
                "evm_oracle_address is required to check the EVM oracle's anchor"
            )
        anchor = self.evm_client.get_oracle_anchor_height(self.config.evm_oracle_address)
        head = await self.nimiq_client.rpc_wallet.get_block_number()
        if head < anchor:
            raise BridgeOrchestratorError(
                f"Refusing to create the bridge before the EVM oracle's anchor election block "
                f"{anchor}: the Nimiq head is at {head}"
            )

    async def _get_account(self, address: str) -> dict[str, Any]:
        """The on-chain account at `address`, its "type" among its fields (e.g. "basic",
        "oracle", "bridge"), or {} if the lookup fails. The Nimiq node returns a "basic"
        account for any address with no stored account, so the caller must treat that as
        "not deployed".
        """
        try:
            account = await self.nimiq_client.rpc_wallet.get_account(address)
        except Exception as e:
            logger.warning(
                "Failed to fetch account",
                extra={"address": address, "error": str(e)},
            )
            return {}
        return account if isinstance(account, dict) else {}

    async def require_creation_funds(self, oracle_hash_count: int) -> None:
        """Refuse to create the Nimiq contracts, with an oracle of `oracle_hash_count` slots, with
        a key that cannot pay for both: an oracle created alone would be left behind. Also
        refuses an oracle size core-rs rejects, before anything is deployed."""
        if not 1 <= oracle_hash_count <= ORACLE_MAX_HASH_COUNT:
            raise BridgeOrchestratorError(
                f"An oracle has from 1 to {ORACLE_MAX_HASH_COUNT} slots, not {oracle_hash_count}"
            )
        address = bytes_to_nimiq_address(self._release_key()[1])
        account = await self._get_account(address)
        if not account:
            raise BridgeOrchestratorError(f"Could not read the balance of {address}")
        balance = int(account.get("balance", 0))
        cost = contracts_creation_cost(oracle_hash_count)
        if balance < cost:
            raise BridgeOrchestratorError(
                f"{address} holds {balance} luna, but creating the Nimiq oracle and bridge costs "
                f"{cost}"
            )

    async def _require_created(self, oracle_address: str, bridge_address: str) -> None:
        """Check that the node holds the oracle and bridge just created, the bridge proving against
        that oracle and releasing the configured chain's burns. A failed read fails the check as
        such, rather than as a missing contract."""
        accounts = {}
        for address, kind in ((oracle_address, "oracle"), (bridge_address, "bridge")):
            try:
                accounts[kind] = await self.nimiq_client.rpc_wallet.get_account(address)
            except Exception as e:
                raise BridgeOrchestratorError(
                    f"Could not read the {kind} just created at {address}: {e}"
                ) from e
            found = accounts[kind].get("type") if isinstance(accounts[kind], dict) else None
            if found != kind:
                raise BridgeOrchestratorError(
                    f"The node holds no {kind} at {address}: it holds {found!r}"
                )
        self._require_bridge_config(bridge_address, accounts["bridge"], oracle_address, "keep")

    def _require_bridge_config(
        self, address: str, bridge: dict[str, Any], oracle_address: str, use: str
    ) -> None:
        """Refuse to `use` a bridge that proves against another oracle or releases another chain's
        burns: the parts of its configuration its account shows."""
        named = bridge.get("oracleAddress")
        try:
            same_oracle = nimiq_address_to_bytes(str(named)) == nimiq_address_to_bytes(
                oracle_address
            )
        except AddressError:
            same_oracle = False
        if not same_oracle:
            raise BridgeOrchestratorError(
                f"Refusing to {use} {address}: it proves against the oracle {named}, "
                f"not {oracle_address}"
            )
        self._require_bridge_chain(address, bridge, use)

    def _require_bridge_chain(self, address: str, bridge: dict[str, Any], use: str) -> None:
        """Refuse to `use` a bridge that releases another chain's burns than the EVM client's."""
        chain_id = bridge.get("sourceChainId")
        if chain_id != self.evm_client.chain_id:
            raise BridgeOrchestratorError(
                f"Refusing to {use} {address}: it releases the burns of chain {chain_id}, "
                f"not {self.evm_client.chain_id}"
            )

    def _release_key(self) -> tuple[bytes, bytes]:
        """The tool's Nimiq key and its address. Only the target can sign its release (§ 3.2)."""
        key = bytes.fromhex(self.config.nimiq_private_key.removeprefix("0x"))
        return key, address_of(public_key_of(key))

    def _bridges(self) -> tuple[str, bytes]:
        """The EvmBridge, 0x-prefixed and lowercase, and the Nimiq bridge's raw address."""
        if not self.config.evm_bridge_address:
            raise BridgeOrchestratorError("evm_bridge_address is not configured")
        if not self.config.nimiq_bridge_address:
            raise BridgeOrchestratorError("nimiq_bridge_address is not configured")
        evm_bridge = "0x" + self.config.evm_bridge_address.lower().removeprefix("0x")
        return evm_bridge, nimiq_address_to_bytes(self.config.nimiq_bridge_address)

    async def _require_basic_target(self, nimiq_address: str) -> None:
        """Refuse to burn to an account that has no key to sign the release."""
        target = bytes_to_nimiq_address(nimiq_address_to_bytes(nimiq_address))
        kind = (await self._get_account(target)).get("type")
        if kind != "basic":
            raise BridgeOrchestratorError(
                f"Only a basic account has a key to sign a release, and {nimiq_address} "
                + (f"is of type {kind}" if kind else "could not be read")
                + ": the burn would never be released"
            )

    async def _burn_target(self) -> str:
        """The EvmBridge, once the configured Nimiq bridge can release its burns: the EvmBridge
        names that bridge in each record, and that bridge releases the RPC's chain. A burn no
        bridge releases loses its wNIM."""
        evm_bridge, nimiq_bridge = self._bridges()
        await require_bridge_wiring(
            self.evm_client,
            self.config,
            evm_bridge,
            nimiq_bridge,
            self.nimiq_client.nimiq_network_id,
        )
        address = self.config.nimiq_bridge_address
        bridge = await self._get_account(address)
        kind = bridge.get("type")
        if kind != "bridge":
            raise BridgeOrchestratorError(
                f"Refusing to burn towards {address}: it "
                + (f"is of type {kind}" if kind else "could not be read")
                + ", not a Nimiq bridge"
            )
        self._require_bridge_chain(address, bridge, "burn towards")
        return evm_bridge

    async def execute_burn_flow(
        self,
        nimiq_address: str,
        *,
        amount_luna: int,
        fee_luna: int = 0,
        will_release: bool = True,
        on_sent: Callable[[str], None] | None = None,
        progress: ProgressFn | None = None,
    ) -> dict[str, Any]:
        """Burn wNIM on the EVM chain to `nimiq_address` with the target's next release nonce.

        The nonce is `getBridgeNonce` + 1: the tool runs one transfer at a time, so a burn left
        unreleased takes the nonce of the next burn to the same target. With `will_release`, a
        burn this tool's key could not release, or whose fee is invalid, is refused before burning;
        without it, one to an account other than a basic one, which has no key to sign a release.
        Either way, so is a burn the configured Nimiq bridge could not release (`_burn_target`).
        `on_sent` gets the burn's hash before it is confirmed; errors redact hashes. `progress` is
        told of each of `BURN_STEPS`.
        """
        emit(progress, "burn_check", "start", target_address=nimiq_address, amount_luna=amount_luna)
        try:
            if not validate_nimiq_address(nimiq_address):
                raise BridgeOrchestratorError(f"Invalid Nimiq address: {nimiq_address}")
            if not is_luna_amount(amount_luna):
                raise BridgeOrchestratorError(f"{amount_luna!r} luna is not a Nimiq amount")
            release_value(amount_luna, fee_luna)
            target = nimiq_address_to_bytes(nimiq_address)
            if will_release and self._release_key()[1] != target:
                raise BridgeOrchestratorError(
                    f"The release must be signed by its target, {nimiq_address}, but this tool's "
                    "Nimiq key is another address's. Burn to your own address, or pass --no-release."
                )
            if not will_release:
                await self._require_basic_target(nimiq_address)
            evm_bridge = await self._burn_target()
            emit(progress, "burn_check", "done")

            emit(progress, "burn_nonce", "start")
            nonce = await self.nimiq_client.get_bridge_nonce(bytes_to_nimiq_address(target)) + 1
            emit(progress, "burn_nonce", "done", nonce=nonce)

            emit(progress, "burn_send", "start")
            tx_hash = await self.evm_client.send_burn(
                evm_bridge, self._load_abi("EvmBridge.json"), target, nonce, amount_luna
            )
            logger.info("Burn sent", extra={"tx_hash": tx_hash, "nonce": nonce})
            if on_sent:
                on_sent(tx_hash)
            emit(progress, "burn_send", "done", evm_tx_hash=tx_hash)

            emit(progress, "burn_confirm", "start")
            try:
                receipt = self.evm_client.wait_for_burn(tx_hash)
            except EvmClientError as e:
                raise BridgeOrchestratorError(
                    f"The burn was sent but not confirmed: {e}. Do not burn again: once it is "
                    "mined, release it with `release` and its hash."
                ) from e
            if receipt.status != 1:
                raise TransferFailedError(f"Burn {tx_hash} reverted on the EVM chain")
            logger.info(
                "Burn confirmed on the EVM chain",
                extra={"tx_hash": tx_hash, "block_number": receipt.blockNumber},
            )
            emit(progress, "burn_confirm", "done", evm_block_number=receipt.blockNumber)
            return {
                "evm_tx_hash": tx_hash,
                "evm_block_number": receipt.blockNumber,
                "amount_luna": amount_luna,
                "target_address": nimiq_address,
                "nonce": nonce,
            }
        except BridgeOrchestratorError:
            raise
        except Exception as e:
            logger.error("Burn flow failed", extra={"error": str(e)}, exc_info=True)
            raise BridgeOrchestratorError(f"Burn flow failed: {e}") from e

    def _choose_burn(
        self,
        evm_tx_hash: str,
        records: list[bytes],
        target: bytes,
        nimiq_bridge: bytes,
        evm_bridge: str,
        on_chain: int,
    ) -> int:
        """Which of the transaction's records is the burn that releases next to `target`."""
        source = bytes.fromhex(evm_bridge.removeprefix("0x"))
        ours = []
        for k, record in enumerate(records):
            try:
                burn = Burn.parse(record)
            except ValueError:
                continue
            if (
                burn.source == source
                and burn.nimiq_bridge == nimiq_bridge
                and burn.target == target
            ):
                ours.append((k, burn))
        if not ours:
            raise BridgeOrchestratorError(
                f"{evm_tx_hash} forwarded no burn from {evm_bridge} to "
                f"{bytes_to_nimiq_address(target)} through {self.config.nimiq_bridge_address}"
            )
        for k, burn in ours:
            if burn.nonce == on_chain + 1:
                if burn.chain_id != self.evm_client.chain_id:
                    raise BridgeOrchestratorError(
                        f"The burn names chain {burn.chain_id}, not {self.evm_client.chain_id}"
                    )
                if not is_luna_amount(burn.amount_luna):
                    raise BridgeOrchestratorError(
                        f"The burn's {burn.amount_luna} luna is not a Nimiq amount"
                    )
                return k
        nonces = sorted(burn.nonce for _, burn in ours)
        if nonces[-1] <= on_chain:
            raise BridgeOrchestratorError(
                f"The burn's nonce {nonces[-1]} is already consumed: the target's last release "
                f"nonce is {on_chain}"
            )
        raise BridgeOrchestratorError(
            f"The burn carries nonce {nonces[0]}, but the target's next is {on_chain + 1}: "
            "release the burn before it first"
        )

    async def _oracle_holds(self, proof: ReleaseProof) -> bool:
        """The ring rule: the path folds the leaf to the slot's current value (§ 4.1)."""
        if len(proof.path) > MAX_PROOF_DEPTH:
            raise BridgeOrchestratorError(
                f"The path has {len(proof.path)} levels, above max_proof_depth "
                f"{MAX_PROOF_DEPTH}"
            )
        entry = await self.nimiq_client.get_oracle_entry(proof.oracle_index)
        return entry == fold(record_leaf(proof.record), list(proof.path))

    async def _relayer_proof(
        self,
        evm_tx_hash: str,
        choose: Callable[[list[bytes]], int],
        attempts: int,
        delay: float,
        progress: ProgressFn | None = None,
        fetch_attempts: int = 30,
    ) -> ReleaseProof:
        """The relayer's proof against its newest root, once the oracle holds what it computes."""
        for attempt in range(1, attempts + 1):
            proofs = await self.monitor_client.get_proofs(
                evm_tx_hash, max_attempts=fetch_attempts, delay=2.0
            )
            served = proofs[choose([p.record for p in proofs])]
            proof = ReleaseProof(served.record, served.path, served.oracle_index)
            if attempt == 1:
                emit(progress, "release_proof", "done")
                emit(progress, "release_oracle", "start", oracle_index=proof.oracle_index)
            if await self._oracle_holds(proof):
                emit(progress, "release_oracle", "done", oracle_index=proof.oracle_index)
                return proof
            logger.info(
                "The Nimiq oracle does not hold the relayer's root yet",
                extra={"oracle_index": proof.oracle_index, "attempt": attempt},
            )
            await asyncio.sleep(delay)
        raise BridgeOrchestratorError(
            f"After {attempts} attempts the Nimiq oracle still does not hold the value the "
            f"relayer's path for {evm_tx_hash} computes at index {proof.oracle_index}. "
            "Retry later, or use --self-relay."
        )

    async def _self_relayed_proof(
        self, evm_tx_hash: str, choose: Callable[[list[bytes]], int]
    ) -> ReleaseProof:
        """The proof from public chain data alone, against the newest root covering the burn.

        The tree is rebuilt from the EVM oracle's `DataForwarded` logs, and the buffer levels from
        the Nimiq oracle's own updates, replayed and checked against its current state.
        """
        if not self.config.evm_oracle_address:
            raise BridgeOrchestratorError("evm_oracle_address is required to self-relay")
        tree = RecordTree(
            await self.evm_client.fetch_forwarded_records(self.config.evm_oracle_address)
        )
        positions = tree.positions_of(evm_tx_hash)
        if not positions:
            raise BridgeOrchestratorError(
                f"No DataForwarded record from {evm_tx_hash} at or after block "
                f"{self.config.evm_bridge_start_block}"
            )
        position = positions[choose([tree.records[k].record for k in positions])]

        state = await self.nimiq_client.get_oracle_state()
        ring = OracleRing(state.hash_count, await self.nimiq_client.get_oracle_writes())
        if ring.latest_index != state.latest_index or ring.slots != state.slots:
            raise BridgeOrchestratorError(
                "The Nimiq oracle's update transactions do not replay to its current state; "
                "self-relay needs a Nimiq node with index_history"
            )
        found = tree.newest_covering(ring.written, position)
        if found is None:
            raise BridgeOrchestratorError(
                f"The Nimiq oracle holds no root covering {evm_tx_hash} yet ({len(tree)} "
                f"records known, latest index {state.latest_index}). If the relayer published "
                "one, the scan must start at or before the first record it committed."
            )
        index, size = found
        proof = ReleaseProof(
            tree.records[position].record,
            tuple(tree.path(position, size) + ring.segment(index)),
            index,
        )
        if not await self._oracle_holds(proof):
            raise BridgeOrchestratorError(f"The rebuilt path does not end in oracle slot {index}")
        logger.info(
            "Rebuilt the proof from chain data",
            extra={"records": len(tree), "tree_size": size, "oracle_index": index},
        )
        return proof

    async def execute_release_flow(
        self,
        evm_tx_hash: str,
        self_relay: bool = False,
        fee_luna: int = 0,
        oracle_attempts: int = 60,
        oracle_delay: float = 5.0,
        timeout: int = 300,
        progress: ProgressFn | None = None,
    ) -> dict[str, Any]:
        """Release a burn on Nimiq, signed by its target with this tool's key.

        The proof comes from the relayer, or with `self_relay` from public chain data alone, and
        is checked against the Nimiq oracle before signing. Running it again signs against a fresh
        proof; two releases of one burn carry the same nonce, so only one can land. `progress` is
        told of each of `RELEASE_STEPS`.
        """
        proof_source = "self-relay" if self_relay else "bridge-monitor"
        emit(progress, "release_proof", "start", evm_tx_hash=evm_tx_hash, proof_source=proof_source)
        try:
            key, target = self._release_key()
            evm_bridge, nimiq_bridge = self._bridges()
            on_chain = await self.nimiq_client.get_bridge_nonce(bytes_to_nimiq_address(target))

            def choose(records: list[bytes]) -> int:
                return self._choose_burn(
                    evm_tx_hash, records, target, nimiq_bridge, evm_bridge, on_chain
                )

            if self_relay:
                proof = await self._self_relayed_proof(evm_tx_hash, choose)
                # Rebuilding the proof already checked it against the oracle.
                emit(progress, "release_proof", "done")
                emit(progress, "release_oracle", "start", oracle_index=proof.oracle_index)
                emit(progress, "release_oracle", "done", oracle_index=proof.oracle_index)
            else:
                proof = await self._relayer_proof(
                    evm_tx_hash, choose, oracle_attempts, oracle_delay, progress
                )
            burn = Burn.parse(proof.record)
            emit(progress, "release_send", "start", nonce=burn.nonce, amount_luna=burn.amount_luna)
            release = Release(
                bridge=nimiq_bridge,
                target=target,
                record=proof.record,
                path=proof.path,
                oracle_index=proof.oracle_index,
                value=release_value(burn.amount_luna, fee_luna),
                fee=fee_luna,
                validity_start_height=await self.nimiq_client.rpc_wallet.get_block_number(),
                network_id=self.nimiq_client.nimiq_network_id,
            )
            signed = release.sign(key)
            tx_hash = signed.hash.hex()
            try:
                sent = await self.nimiq_client.send_release(signed.transaction)
            except TransactionRefusedError as e:
                raise BridgeOrchestratorError(f"The Nimiq node refused the release: {e}") from e
            if str(sent).lower().removeprefix("0x") != tx_hash:
                logger.warning(
                    "The node names the release differently",
                    extra={"computed": tx_hash, "node": sent},
                )
            logger.info("Release sent", extra={"tx_hash": tx_hash})
            emit(progress, "release_send", "done", nimiq_tx_hash=tx_hash)

            emit(progress, "release_confirm", "start")
            try:
                tx = await self.nimiq_client.wait_for_transaction(tx_hash, timeout=timeout)
            except NimiqClientError as e:
                raise BridgeOrchestratorError(
                    f"The release was not included: {e}. Running `release` again with the same "
                    "burn hash signs it against a fresh proof."
                ) from e
            emit(progress, "release_confirm", "done", nimiq_block_number=tx.get("blockNumber"))
            return {
                "evm_tx_hash": evm_tx_hash,
                "nimiq_tx_hash": tx_hash,
                "nimiq_block_number": tx.get("blockNumber"),
                "oracle_index": proof.oracle_index,
                "nonce": burn.nonce,
                "amount_luna": burn.amount_luna,
                "fee_luna": fee_luna,
                "value_luna": release.value,
                "target_address": bytes_to_nimiq_address(target),
                "proof_source": proof_source,
                "status": "completed",
            }
        except BridgeOrchestratorError:
            raise
        except Exception as e:
            logger.error("Release flow failed", extra={"error": str(e)}, exc_info=True)
            raise BridgeOrchestratorError(f"Release failed: {e}") from e

    async def execute_complete_burn_flow(
        self,
        nimiq_address: str,
        *,
        amount_luna: int,
        fee_luna: int = 0,
        on_sent: Callable[[str], None] | None = None,
        progress: ProgressFn | None = None,
    ) -> dict[str, Any]:
        """Burn on the EVM chain, then release to the same address on Nimiq."""
        burn = await self.execute_burn_flow(
            nimiq_address,
            amount_luna=amount_luna,
            fee_luna=fee_luna,
            on_sent=on_sent,
            progress=progress,
        )
        release = await self.execute_release_flow(
            burn["evm_tx_hash"], fee_luna=fee_luna, progress=progress
        )
        return {**burn, **release}


def _listing(deployed: dict[str, str] | None, name: str) -> Callable[[str], None] | None:
    """What lists contract `name` in `deployed` once its creation is sent, before it is final."""
    if deployed is None:
        return None

    def sent(tx_hash: str) -> None:
        deployed[name] = f"not yet final: transaction {tx_hash}"

    return sent


@click.command()
@click.option(
    "--hash-count",
    type=click.IntRange(min=1, max=ORACLE_MAX_HASH_COUNT),
    default=ORACLE_MAX_HASH_COUNT,
    show_default=True,
    help="How many history roots the Nimiq oracle retains (ring-buffer capacity). The oracle "
    f"deposits {ORACLE_SLOT_DEPOSIT // 100_000:,} NIM per slot; withdrawing it returns the deposit "
    "but stops its bridge for good.",
)
@click.option(
    "--reuse",
    is_flag=True,
    help="Keep the configured Nimiq contracts if both exist and the bridge names the configured "
    "oracle and chain. Only for contracts this version of bridge-tool created for the configured "
    "EvmBridge: a bridge's account does not show its program.",
)
@click.pass_context
def init(ctx: click.Context, hash_count: int, reuse: bool):
    """Initialize the bridge by deploying Oracle and Bridge contracts.

    This command will:
    1. Deploy the Oracle contract to Nimiq blockchain
    2. Deploy the Bridge contract to Nimiq blockchain
    3. Store contract addresses in the configuration file
    4. Check that the node holds both, the bridge naming that oracle and chain

    It refuses to deploy before the EVM oracle's anchor election block, for an EvmBridge
    whose wNIM does not have 5 decimals, or with a Nimiq key that cannot pay for both contracts,
    and keeps existing Nimiq contracts only with --reuse.

    \b
    Example:
      bridge-tool --config config.toml init

    Note: This command requires a valid configuration with Nimiq
          private key and RPC endpoint, and the EvmBridge and
          EvmOracle addresses.
    """
    click.echo("Initializing EVM-Nimiq Bridge...")
    click.echo()

    created: dict[str, str] = {}

    def echo_created() -> None:
        # Printed, not logged: the log filter redacts every 64-hex string, hashes included.
        if created:
            click.echo("Contracts created before it stopped:", err=True)
            for name, address in created.items():
                click.echo(f"  {name}: {address}", err=True)

    async def _init():
        async with ctx.obj.orchestrator() as orchestrator:
            try:
                click.echo("Deploying contracts...")
                result = await orchestrator.initialize_bridge(
                    oracle_hash_count=hash_count, reuse=reuse, deployed=created
                )

                click.echo()
                click.echo("✓ Bridge initialized successfully!")
                click.echo()
                click.echo("Contract Addresses:")
                click.echo(f"  Oracle:  {result['oracle_address']}")
                click.echo(f"  Bridge:  {result['bridge_address']}")
                click.echo()

                if ctx.obj.config_path:
                    click.echo(f"Note: Update your configuration file ({ctx.obj.config_path})")
                    click.echo("      with these contract addresses for future use.")
                else:
                    click.echo("Note: Set these contract addresses in your environment:")
                    click.echo(f"      NIMIQ_ORACLE_ADDRESS={result['oracle_address']}")
                    click.echo(f"      NIMIQ_BRIDGE_ADDRESS={result['bridge_address']}")

            except BridgeOrchestratorError as e:
                click.echo(f"✗ Bridge initialization failed: {e}", err=True)
                echo_created()
                click.echo("\nHint: Check that your Nimiq RPC endpoint is accessible", err=True)
                sys.exit(1)
            except Exception as e:
                logger.exception("Unexpected error during initialization")
                click.echo(f"✗ Unexpected error: {e}", err=True)
                echo_created()
                sys.exit(1)

    try:
        asyncio.run(_init())
    except KeyboardInterrupt:
        click.echo("✗ Bridge initialization interrupted", err=True)
        echo_created()
        sys.exit(1)


@click.command()
@click.argument("nimiq_address")
@click.argument("amount")
@click.option(
    "--fee",
    type=click.IntRange(min=0),
    default=0,
    show_default=True,
    help="Release fee in luna, taken from the burned amount",
)
@click.option(
    "--no-release",
    is_flag=True,
    help="Stop after burning on the EVM chain; release later with `release <tx_hash>`",
)
@click.pass_context
def burn(ctx: click.Context, nimiq_address: str, amount: str, fee: int, no_release: bool):
    """Burn wNIM on the EVM chain and release it as NIM to NIMIQ_ADDRESS on Nimiq.

    The burn takes the target's next release nonce, so release each burn before burning again to
    the same address. The release is signed by the target, so NIMIQ_ADDRESS must be this tool's
    own Nimiq address unless --no-release is given. It pays AMOUNT, in NIM with at most 5
    decimals, minus --fee.

    The burn's hash is printed once it is sent. If it is not confirmed, do not burn again:
    release it with `release <tx_hash>`.

    \b
    Example:
      bridge-tool --config config.toml burn "NQ07 0AFL FMVN 00A0 0000 0000 0000 0000 0000" 10.5
    """
    try:
        amount_luna = parse_nim_amount(amount)
    except ValueError as e:
        click.echo(f"✗ Burn failed: {e}", err=True)
        sys.exit(1)
    click.echo(f"Burning {amount_luna} luna of wNIM on the EVM chain for {nimiq_address}...")

    def sent(tx_hash: str) -> None:
        click.echo(f"  Burn sent: {tx_hash}")

    async def _burn():
        async with ctx.obj.orchestrator() as orchestrator:
            try:
                if no_release:
                    result = await orchestrator.execute_burn_flow(
                        nimiq_address,
                        amount_luna=amount_luna,
                        fee_luna=fee,
                        will_release=False,
                        on_sent=sent,
                    )
                else:
                    result = await orchestrator.execute_complete_burn_flow(
                        nimiq_address, amount_luna=amount_luna, fee_luna=fee, on_sent=sent
                    )
            except BridgeOrchestratorError as e:
                click.echo(f"✗ Burn failed: {e}", err=True)
                sys.exit(1)
            except Exception as e:
                logger.exception("Unexpected error during burn")
                click.echo(f"✗ Unexpected error: {e}", err=True)
                sys.exit(1)
            click.echo()
            click.echo("✓ Burned" + (" (not released)" if no_release else " and released"))
            click.echo(f"  EVM Burn TX:      {result['evm_tx_hash']}")
            click.echo(f"  EVM Block:        {result['evm_block_number']}")
            click.echo(f"  Release Nonce:    {result['nonce']}")
            if no_release:
                click.echo(f"\nRelease it with:  release {result['evm_tx_hash']}")
            else:
                _echo_release(result)

    asyncio.run(_burn())


def _echo_release(result: dict[str, Any]) -> None:
    click.echo(f"  Nimiq Release TX: {result['nimiq_tx_hash']}")
    click.echo(f"  Nimiq Block:      {result['nimiq_block_number']}")
    click.echo(f"  Oracle Index:     {result['oracle_index']}")
    click.echo(f"  Target:           {result['target_address']}")
    click.echo(f"  Value:            {result['value_luna']} luna (fee {result['fee_luna']})")
    click.echo(f"  Proof Source:     {result['proof_source']}")


@click.command()
@click.argument("evm_tx_hash")
@click.option(
    "--self-relay",
    is_flag=True,
    help="Rebuild the proof from public chain data instead of asking the relayer",
)
@click.option(
    "--fee",
    type=click.IntRange(min=0),
    default=0,
    show_default=True,
    help="Release fee in luna, taken from the burned amount",
)
@click.pass_context
def release(ctx: click.Context, evm_tx_hash: str, self_relay: bool, fee: int):
    """Release a burn on Nimiq, given its EVM transaction hash.

    The release is signed by the burn's target with this tool's Nimiq key, and pays the burned
    amount minus --fee to the target. Running it again signs against a fresh proof.

    With --self-relay the tree is rebuilt from the EVM oracle's DataForwarded logs and the buffer
    levels from the Nimiq oracle's own updates (which needs a node with index_history), so no
    relayer is asked. The oracle must still hold a root covering the burn.

    \b
    Example:
      bridge-tool --config config.toml release 0xabc... --self-relay
    """
    click.echo(f"Releasing {evm_tx_hash} on Nimiq...")

    async def _release():
        async with ctx.obj.orchestrator() as orchestrator:
            try:
                result = await orchestrator.execute_release_flow(
                    evm_tx_hash, self_relay=self_relay, fee_luna=fee
                )
            except BridgeOrchestratorError as e:
                click.echo(f"✗ Release failed: {e}", err=True)
                sys.exit(1)
            except Exception as e:
                logger.exception("Unexpected error during release")
                click.echo(f"✗ Unexpected error: {e}", err=True)
                sys.exit(1)
            click.echo()
            click.echo("✓ Released")
            click.echo(f"  EVM Burn TX:      {result['evm_tx_hash']}")
            _echo_release(result)

    asyncio.run(_release())
