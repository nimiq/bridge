"""What the bridge-tool will not do: the attacker's side of the burn direction.

The CLI signs only a release it has checked against the Nimiq oracle, only with the
target's own key, and burns only with the target's next nonce. The scenarios need the
rest: a hostile relayer between the CLI and the proof API (Y-06, Y-15), records
forwarded and burns sent straight to the contracts (K1, Y-05, Y-10, Y-16), and
releases built by hand with any record, proof, signer or bridge (K1-K3, Y-14).

`sendRawTransaction` publishes without checking, and the mempool drops a release that
would fail without answering, so a refused release is asserted by waiting it out
(`assert_dropped`) and by checking that nothing moved. `refusal` asks the node which
check fails, so a forgery cannot pass by failing some other check by mistake.
"""

import asyncio
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

import requests
from eth_account import Account
from web3 import Web3

from bridge_tool import bridge_tx_builder
from bridge_tool.address import bytes_to_nimiq_address, nimiq_address_to_bytes
from bridge_tool.bridge_tx_builder import (
    Release,
    SignedRelease,
    release_value,
    serialize_path,
)
from bridge_tool.burn_tree import Burn, PathNode, record_leaf
from bridge_tool.chain_config import chain_config
from bridge_tool.config import BridgeConfig
from bridge_tool.conversion import LUNA_PER_NIM, parse_nim_amount
from bridge_tool.nimiq_rpc_wallet_ws import NimiqWalletRPC, NimiqWalletRPCError
from bridge_tool.orchestrator import BridgeOrchestrator

from . import deploy, probes, stack, waits
from .configgen import NIMIQ_NETWORK_ID

# A release that would land does so in the next micro block (1 s on this devnet).
DROP_WINDOW_BLOCKS = 10

# The failing check, as `refusal` names it (core-rs `verify_bridge_release`).
WRONG_PATH = "does not end in the current value of the oracle slot"
WRONG_NONCE = "but the last nonce released to"
WRONG_BRIDGE = "may be released only by bridge"
UNFUNDED = "the bridge only holds"


# --- A hostile relayer -----------------------------------------------------------


def _flip(hash_hex: str) -> str:
    flipped = bytearray(bytes.fromhex(hash_hex.removeprefix("0x")))
    flipped[0] ^= 0xFF
    return flipped.hex()


def flip_first_sibling(payload: list) -> list:
    """Corrupt each proof's first path node, leaving record, root and index honest.

    Every path has at least the slot's previous value, so even a one-record tree has a
    sibling to corrupt. The lie survives everything but folding the path (R-01).
    """
    tampered = []
    for proof in payload:
        proof = dict(proof)
        proof["merkle_path"] = [dict(node) for node in proof["merkle_path"]]
        proof["merkle_path"][0]["hash"] = _flip(proof["merkle_path"][0]["hash"])
        tampered.append(proof)
    return tampered


def fabricate_absent_burn(payload: list) -> list:
    """Serve a burn that never happened, with a flawless proof of its own (R-02).

    The served burn is the real one with a bumped amount, in a one-record tree whose
    root is its leaf, written at the real index over the real slot value (the served
    path's last node). Every served field agrees with every other; only the oracle
    never held that root.
    """
    tampered = []
    for proof in payload:
        record = bytearray(bytes.fromhex(proof["record"]["record"].removeprefix("0x")))
        amount = int.from_bytes(record[72:104], "big")
        record[72:104] = (amount + LUNA_PER_NIM).to_bytes(32, "big")  # a burn nobody made
        leaf = record_leaf(bytes(record)).hex()
        tampered.append(
            {
                **proof,
                "record": {**proof["record"], "record": record.hex(), "leaf": leaf},
                "merkle_path": proof["merkle_path"][-1:],
                "merkle_root": leaf,
            }
        )
    return tampered


class TamperingProxy:
    """Forwards to the real relayer, mutating proof responses in flight."""

    def __init__(self, upstream: str = stack.RELAYER_URL, tamper=flip_first_sibling):
        self.upstream = upstream.rstrip("/")
        self.tamper = tamper
        self.tampered_requests: list[str] = []
        self._server: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None

    @property
    def url(self) -> str:
        if self._server is None:
            raise RuntimeError("proxy is not started")
        return f"http://127.0.0.1:{self._server.server_address[1]}"

    def __enter__(self) -> "TamperingProxy":
        proxy = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):  # noqa: N802 - BaseHTTPRequestHandler's interface
                try:
                    upstream = requests.get(f"{proxy.upstream}{self.path}", timeout=10)
                except requests.RequestException as e:
                    self.send_error(502, f"upstream unreachable: {e}")
                    return

                body = upstream.content
                if upstream.status_code == 200 and self.path.startswith("/proof/"):
                    body = json.dumps(proxy.tamper(json.loads(body))).encode()
                    proxy.tampered_requests.append(self.path)

                self.send_response(upstream.status_code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass  # keep pytest output readable

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()
        return self

    def __exit__(self, *exc):
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
        if self._thread is not None:
            self._thread.join(timeout=5)


def served_proof(proof: dict):
    """A `/proof` entry as (record, path, oracle index)."""
    path = tuple(
        PathNode(bytes.fromhex(n["hash"].removeprefix("0x")), bool(n["left"]))
        for n in proof["merkle_path"]
    )
    record = bytes.fromhex(proof["record"]["record"].removeprefix("0x"))
    return record, path, int(proof["oracle_index"])


# --- Straight to the EVM contracts ---------------------------------------------------


def _funded_account(w3: Web3):
    account = Account.create()
    w3.provider.make_request("anvil_setBalance", [account.address, hex(10**19)])
    return account


def forward(w3: Web3, oracle_address: str, data: bytes) -> tuple[str, str]:
    """Forward `data` through the EVM oracle from a fresh EOA; (tx hash, source)."""
    account = _funded_account(w3)
    oracle = w3.eth.contract(
        address=Web3.to_checksum_address(oracle_address),
        abi=probes.load_artifact("EvmOracle")["abi"],
    )
    tx = oracle.functions.forward(data).build_transaction({"from": account.address})
    receipt = deploy._send(w3, account.key.hex(), tx)
    return receipt.transactionHash.hex(), account.address


def burn(
    w3: Web3, user, bridge_address: str, target: str, nonce: int, nim: float
) -> str:
    """Burn the user's wNIM with an explicit nonce, as a wallet that counts the target's
    burns in flight does; the CLI only takes the next unreleased one."""
    bridge = w3.eth.contract(
        address=Web3.to_checksum_address(bridge_address),
        abi=probes.load_artifact("EvmBridge")["abi"],
    )
    amount = parse_nim_amount(str(nim))
    tx = bridge.functions.burn(nimiq_address_to_bytes(target), nonce, amount)
    receipt = deploy._send(
        w3, user.evm_key, tx.build_transaction({"from": user.evm_address})
    )
    return receipt.transactionHash.hex()


# --- Nimiq contracts nobody honest would create --------------------------------------


def attest_root(instance_dir: Path, root: bytes) -> None:
    """Write `root` to the Nimiq oracle as its owner, through the `oracle-attest`
    fixture: the compromised owner of Y-14. Returns once the update is confirmed."""
    _oracle_attest(instance_dir, "--root", root.hex())


def hand_over_nimiq_oracle(instance_dir: Path, new_owner: str) -> None:
    """Hand the Nimiq oracle to `new_owner`, signed with the oracle key of the
    instance's relayer config, through the `oracle-attest` fixture (Y-28). Returns
    once the change is confirmed."""
    _oracle_attest(instance_dir, "--new-owner", new_owner)


def _oracle_attest(instance_dir: Path, *args: str) -> None:
    config = f"/data/instances/{instance_dir.name}/config.toml"
    result = stack.run_fixture("oracle-attest", "--config", config, *args)
    assert (
        result.returncode == 0
    ), f"oracle-attest failed:\n{result.stdout}{result.stderr}"


def second_bridge(instance_dir: Path, addresses) -> str:
    """A second Nimiq bridge on the same oracle and source contract, as a redeployment
    makes; its nonce counters start empty (K3)."""
    config = BridgeConfig.from_file(str(instance_dir / "bridge-tool-operator.toml"))

    async def _deploy() -> str:
        async with BridgeOrchestrator(config) as orch:
            chain_id = orch.evm_client.chain_id
            return await orch.nimiq_client.deploy_bridge_contract(
                addresses.nimiq_oracle,
                chain_config(chain_id, addresses.evm_bridge),
                chain_id,
            )

    return asyncio.run(_deploy())


# --- Hand-built releases -------------------------------------------------------------


def burn_record(addresses, target: str, nonce: int, luna: int) -> bytes:
    """A record in the EvmBridge's burn layout (§ 6.2) that no burn produced."""
    return (
        bytes.fromhex(addresses.evm_bridge.removeprefix("0x"))
        + nimiq_address_to_bytes(target)
        + nonce.to_bytes(32, "big")
        + luna.to_bytes(32, "big")
        + stack.EVM_CHAIN_ID.to_bytes(32, "big")
        + nimiq_address_to_bytes(addresses.nimiq_bridge)
    )


def release(
    nimiq,
    bridge: str,
    record: bytes,
    path,
    oracle_index: int,
    signer_key: str,
    *,
    fee: int = 0,
    recipient: str | None = None,
) -> SignedRelease:
    """Sign and broadcast a release of `record` from `bridge`.

    Pays the record's target unless `recipient` says otherwise, and is signed with
    `signer_key` whoever that is: the tool's refusal to sign for another address is
    bypassed. Signed now, so the 64-block validity window never decides the outcome.
    """
    key = bytes.fromhex(signer_key.removeprefix("0x"))
    parsed = Burn.parse(record)
    payee = nimiq_address_to_bytes(recipient) if recipient else parsed.target
    unsigned = Release(
        bridge=nimiq_address_to_bytes(bridge),
        target=payee,
        record=record,
        path=tuple(path),
        oracle_index=oracle_index,
        value=release_value(parsed.amount_luna, fee),
        fee=fee,
        validity_start_height=nimiq.block_number(),
        network_id=NIMIQ_NETWORK_ID,
    )
    with mock.patch.object(bridge_tx_builder, "address_of", lambda _: payee):
        signed = unsigned.sign(key)
    rpc = NimiqWalletRPC(stack.NIMIQ_WS)
    asyncio.run(rpc.send_raw_transaction(signed.transaction.hex()))
    return signed


def refusal(bridge: str, record: bytes, path, oracle_index: int, fee: int = 0) -> str:
    """Why the node refuses to send this release, signed by the record's target.

    `sendBridgeReleaseTransaction` runs a mirror of the consensus check before it
    broadcasts and names the failing one; a raw broadcast is dropped without a word.
    The target's key must be in the node's wallet.
    """
    parsed = Burn.parse(record)
    params = [
        bytes_to_nimiq_address(parsed.target),
        bridge,
        record.hex(),
        serialize_path(list(path)).hex(),
        oracle_index,
        release_value(parsed.amount_luna, fee),
        fee,
        "+0",
    ]
    rpc = NimiqWalletRPC(stack.NIMIQ_WS)
    try:
        sent = asyncio.run(rpc._call("sendBridgeReleaseTransaction", params))
    except NimiqWalletRPCError as e:
        return str(e)
    raise AssertionError(f"the node found nothing wrong and sent the release: {sent}")


def included(nimiq, signed: SignedRelease) -> bool:
    try:
        return bool(nimiq.transaction(signed.hash.hex()).get("blockNumber"))
    except AssertionError:
        return False


def wait_included(nimiq, signed: SignedRelease, timeout: float = 60) -> None:
    waits.poll_until(
        lambda: included(nimiq, signed),
        timeout,
        desc=f"release {signed.hash.hex()} to land",
    )


def assert_dropped(nimiq, *signed: SignedRelease) -> None:
    """Wait out the blocks a valid release would have landed in; none of these did."""
    start = nimiq.block_number()
    waits.poll_until(
        lambda: nimiq.block_number() >= start + DROP_WINDOW_BLOCKS,
        timeout=DROP_WINDOW_BLOCKS * 5,
        desc=f"{DROP_WINDOW_BLOCKS} blocks past the release",
    )
    landed = [s.hash.hex() for s in signed if included(nimiq, s)]
    assert not landed, f"releases that must be refused landed: {landed}"
