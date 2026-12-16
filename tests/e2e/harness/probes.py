"""Layer 2 probes: read-only chain and relayer state, raw RPC only.

Probes never mutate and never go through the CLI — assertions must be
independent of the code paths under test.
"""

import asyncio
from dataclasses import dataclass

import requests
from web3 import Web3

from bridge_tool import deploy as tool_deploy
from bridge_tool.burn_tree import ForwardedRecord
from bridge_tool.lock_proof import leaf_hash
from bridge_tool.nimiq_rpc_wallet_ws import NimiqWalletRPC

from . import stack

HISTORY_PAGE = 500


def _run(coro):
    return asyncio.run(coro)


def _unwrap(result):
    """Raw `_call` results arrive as {"data": ..., "metadata": ...} envelopes."""
    if isinstance(result, dict) and "data" in result:
        return result["data"]
    return result


@dataclass
class NimiqTx:
    hash: str
    sender: str
    recipient: str
    value: int
    fee: int
    is_creation: bool
    block_number: int = 0
    recipient_data: bytes = b""
    sender_data: bytes = b""


class NimiqProbe:
    def __init__(self, url: str = stack.NIMIQ_WS):
        self._rpc = NimiqWalletRPC(url)
        self._policy: dict | None = None
        self._lock_leaves: dict[str, bytes] = {}

    def block_number(self) -> int:
        return _run(self._rpc.get_block_number())

    def last_election_block(self) -> int:
        """The newest election block at or below the head, by the node's policy."""
        return _unwrap(_run(self._rpc._call("getLastElectionBlock", [self.block_number()])))

    def policy_constants(self) -> dict:
        """The node's policy: batch and epoch lengths, genesis height (camelCase keys)."""
        if self._policy is None:
            self._policy = _unwrap(_run(self._rpc._call("getPolicyConstants", [])))
        return self._policy

    def lock_leaf(self, tx_hash: str, block_number: int) -> bytes | None:
        """A lock's history-tree leaf, which its `Minted` log names, or None until a
        macro block finalizes it. Proven against its epoch's election block once that
        exists, as nodes prune checkpoints; the leaf is the same either way."""
        if tx_hash not in self._lock_leaves:
            policy = self.policy_constants()
            genesis = policy["genesisBlockNumber"]
            head = self.block_number()

            def next_boundary(length: int) -> int:
                return genesis + length * -(-(block_number - genesis) // length)

            height = next_boundary(policy["blocksPerEpoch"])
            if height > head:
                height = next_boundary(policy["blocksPerBatch"])
            if height > head:
                return None
            proof = _unwrap(
                _run(self._rpc._call("getTransactionHistoryProof", [tx_hash, height]))
            )
            historic = bytes.fromhex(str(proof["historicTransaction"]).removeprefix("0x"))
            self._lock_leaves[tx_hash] = leaf_hash(historic)
        return self._lock_leaves[tx_hash]

    def raw_macro_header(self, height: int) -> bytes:
        """A macro block header's content serialization, as the EVM oracle reads it."""
        raw = _unwrap(_run(self._rpc._call("getRawMacroHeader", [height])))
        return bytes.fromhex(str(raw).removeprefix("0x"))

    def consensus_established(self) -> bool:
        return bool(_unwrap(_run(self._rpc._call("isConsensusEstablished", []))))

    def peer_count(self) -> int:
        return int(_unwrap(_run(self._rpc._call("getPeerCount", []))))

    def balance(self, address: str) -> int:
        return int(_run(self._rpc.get_account(address))["balance"])

    def account(self, address: str) -> dict:
        return _run(self._rpc.get_account(address))

    def bridge_nonce(self, bridge_address: str, target_address: str) -> int:
        return _run(self._rpc.get_bridge_nonce(bridge_address, target_address))

    def oracle_hashes(self, oracle_address: str) -> list[bytes]:
        """The oracle's slots: Merkle nodes over every value written to them, zero where none
        was. Read with `getSlots`, at most 1000 per call."""
        hash_count = self.oracle_hash_count(oracle_address)
        hashes = []
        for start in range(0, hash_count, 1000):
            count = min(1000, hash_count - start)
            for entry in _run(self._rpc.get_oracle_slots(oracle_address, start, count)):
                raw = entry.get("hash", "") if isinstance(entry, dict) else entry
                hashes.append(bytes.fromhex(str(raw).removeprefix("0x")))
        return hashes

    def oracle_hash_count(self, oracle_address: str) -> int:
        return int(_run(self._rpc.get_account(oracle_address))["hashCount"])

    def oracle_writes(self, oracle_address: str) -> list[bytes]:
        """Every value written to the oracle, oldest first, from its `Update` transactions.

        Slots hold Merkle nodes over these values, so only history shows them; the node
        needs `index_history`. Callers check the replay against `oracle_hashes`.
        """
        from bridge_tool.nimiq_release import parse_oracle_update

        oracle = oracle_address.replace(" ", "").upper()
        writes = []
        for tx in reversed(self._history(oracle_address)):
            if (
                tx["to"].replace(" ", "").upper() != oracle
                or not tx.get("executionResult", True)
                or tx.get("flags", 0) & 1
            ):
                continue
            data = bytes.fromhex(str(tx.get("recipientData") or "").removeprefix("0x"))
            writes.extend((parse_oracle_update(data) or []) if data else [])
        return writes

    def _history(self, address: str) -> list[dict]:
        """`address`'s whole history, newest first, a page at a time."""
        txs, start_at = [], None
        while True:
            params = [address, HISTORY_PAGE, start_at]
            page = _unwrap(_run(self._rpc._call("getTransactionsByAddress", params)))
            txs.extend(page or [])
            if len(page or []) < HISTORY_PAGE:
                return txs
            start_at = page[-1]["hash"]

    def oracle_latest_index(self, oracle_address: str) -> int:
        """Global index of the oracle's newest write."""
        return int(_unwrap(_run(self._rpc._call("getLatestIndex", [oracle_address]))))

    def oracle_earliest_index(self, oracle_address: str) -> int:
        """Oldest global index still retained in the oracle's ring buffer."""
        return int(_unwrap(_run(self._rpc._call("getEarliestIndex", [oracle_address]))))

    def transaction(self, tx_hash: str) -> dict:
        """Full RPC payload for one transaction (camelCase field names)."""
        data = _run(self._rpc.get_transaction_by_hash(tx_hash))
        if data is None:
            raise AssertionError(f"transaction {tx_hash} not found")
        return data

    def transactions_by_address(self, address: str) -> list[NimiqTx]:
        """`address`'s successful transactions, newest first."""
        return [
            NimiqTx(
                hash=data["hash"],
                sender=data["from"],
                recipient=data["to"],
                value=int(data["value"]),
                fee=int(data["fee"]),
                is_creation=bool(data.get("flags", 0) & 1),
                block_number=int(data.get("blockNumber") or 0),
                recipient_data=bytes.fromhex(
                    str(data.get("recipientData") or "").removeprefix("0x")
                ),
                sender_data=bytes.fromhex(
                    str(data.get("senderData") or "").removeprefix("0x")
                ),
            )
            for data in self._history(address)
            if data.get("executionResult", True)
        ]

    def bridge_locks_and_releases(
        self, bridge_address: str
    ) -> tuple[list[NimiqTx], list[NimiqTx]]:
        """Classify the bridge account's history: incoming locks, outgoing releases.

        The contract-creation transaction (the 1,000,000-luna seed) is excluded
        from locks via its creation flag.
        """
        txs = self.transactions_by_address(bridge_address)
        locks = [t for t in txs if t.recipient == bridge_address and not t.is_creation]
        releases = [t for t in txs if t.sender == bridge_address]
        return locks, releases


class EvmProbe:
    def __init__(self, url: str = stack.EVM_HTTP):
        self.w3 = Web3(Web3.HTTPProvider(url))
        # The compiled contracts the harness deploys, not the CLI's ABI copies.
        self._bridge_abi = load_artifact("EvmBridge")["abi"]
        self._oracle_abi = load_artifact("EvmOracle")["abi"]

    def bridge(self, address: str):
        return self.w3.eth.contract(
            address=Web3.to_checksum_address(address), abi=self._bridge_abi
        )

    def oracle(self, address: str):
        return self.w3.eth.contract(
            address=Web3.to_checksum_address(address), abi=self._oracle_abi
        )

    def wnim_balance(self, bridge_address: str, holder: str) -> int:
        return (
            self.bridge(bridge_address)
            .functions.balanceOf(Web3.to_checksum_address(holder))
            .call()
        )

    def block_number(self) -> int:
        return self.w3.eth.block_number

    def chain_id(self) -> int:
        return self.w3.eth.chain_id

    def wnim_total_supply(self, bridge_address: str, block="latest") -> int:
        bridge = self.bridge(bridge_address)
        return bridge.functions.totalSupply().call(block_identifier=block)

    def mint_events(self, bridge_address: str, to_block="latest") -> list:
        minted = self.bridge(bridge_address).events.Minted()
        return minted.get_logs(from_block=0, to_block=to_block)

    def forwarded_records(
        self, oracle_address: str, from_block=0, to_block="latest"
    ) -> list[ForwardedRecord]:
        """Every record the EVM oracle forwarded, from any source, as `source ++ data`."""
        forwarded = self.oracle(oracle_address).events.DataForwarded()
        return [
            ForwardedRecord(
                record=bytes.fromhex(log.args.source.removeprefix("0x"))
                + bytes(log.args.data),
                tx_hash=log.transactionHash.hex(),
                block_number=int(log.blockNumber),
                log_index=int(log.logIndex),
            )
            for log in forwarded.get_logs(from_block=from_block, to_block=to_block)
        ]

    def burn_events(self, bridge_address: str) -> list:
        return self.bridge(bridge_address).events.TokensBurned().get_logs(from_block=0)


class RelayerProbe:
    def __init__(self, url: str = stack.RELAYER_URL):
        self.url = url

    def root(self) -> dict | None:
        resp = requests.get(f"{self.url}/root", timeout=5)
        resp.raise_for_status()
        return resp.json()

    def proof(self, tx_hash: str) -> dict:
        resp = requests.get(f"{self.url}/proof/{tx_hash}", timeout=10)
        resp.raise_for_status()
        return resp.json()

    def relay_status(self) -> dict:
        resp = requests.get(f"{self.url}/relay-status", timeout=5)
        resp.raise_for_status()
        return resp.json()

    def info(self) -> dict:
        resp = requests.get(f"{self.url}/info", timeout=5)
        resp.raise_for_status()
        return resp.json()


def load_artifact(name: str) -> dict:
    """Load a hardhat artifact (with bytecode) for deployment; `python tests/e2e/run.py
    build` compiles them."""
    return tool_deploy.load_artifact(stack.REPO_ROOT, name)
