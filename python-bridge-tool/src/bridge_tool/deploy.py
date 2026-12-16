"""`deploy`: a whole bridge instance, on the EVM chain and on Nimiq, in the order the contracts
require.

The EvmOracle is anchored on the latest Nimiq election block and owned by the key that will
submit headers, the relayer's. It stores every macro block, or on Ethereum and Sepolia only the
election blocks, unless told otherwise. The EvmBridge and its lock parser are owned by the
deployer.
`init` then creates the Nimiq oracle and bridge, which names the EvmBridge as its source and
needs the EvmOracle's anchor, and last the EvmBridge is wired to the Nimiq bridge.

The contracts come from a checkout's compiled Hardhat artifacts, and the oracle's header format
from core-rs's macro header layout, as `evm/oracle/tests/vectors/macro-headers.json` records it.
"""

import asyncio
import functools
import json
import logging
import os
import signal
import sys
import time
from collections.abc import Callable
from contextvars import ContextVar
from dataclasses import dataclass
from pathlib import Path
from typing import TypeVar

import click
from web3 import Web3
from web3.utils.address import get_create_address

from .address import nimiq_address_to_bytes
from .chain_config import CHAIN_CONFIGS
from .errors import BridgeOrchestratorError
from .evm_client import require_rpc_chain
from .lock_proof import header_version
from .network import ELECTION_BLOCK_CHAIN_IDS, get_nimiq_network_id
from .nimiq_release import ORACLE_MAX_HASH_COUNT, ORACLE_SLOT_DEPOSIT

logger = logging.getLogger(__name__)

T = TypeVar("T")

ARTIFACTS = {
    "EvmOracle": "evm/oracle/artifacts/contracts/2_EvmOracle.sol/EvmOracle.json",
    "EvmBridge": "evm/bridge/artifacts/contracts/1_EvmBridge.sol/EvmBridge.json",
    "LockParser": "evm/bridge/artifacts/contracts/5_LockParser.sol/LockParser.json",
}
HEADER_LAYOUT = "evm/oracle/tests/vectors/macro-headers.json"
# How long a deployment transaction may take to be included.
RECEIPT_TIMEOUT_SECS = 180
# How often, and how far apart, a read at a just-mined block is tried.
READ_ATTEMPTS = 5
READ_RETRY_SECS = 2.0
# The gas the funds check allows each owner-only setter (`setOracle`, `setNimiqBridgeAddress`,
# `setNimiqNetworkId`, `setLockParser`); each costs well under it.
SETTER_GAS = 100_000


def _read_json(path: Path, missing: str) -> dict:
    if not path.exists():
        raise BridgeOrchestratorError(f"{path} does not exist: {missing}")
    return json.loads(path.read_text())


def load_artifact(repo: Path, name: str) -> dict:
    """The compiled Hardhat artifact of contract `name`, with its ABI and bytecode."""
    return _read_json(
        repo / ARTIFACTS[name],
        "compile the contracts first (`npx hardhat compile` in evm/bridge and evm/oracle)",
    )


def header_format(repo: Path) -> tuple:
    """The oracle's `HeaderFormat` for core-rs's macro header layout, in ABI field order."""
    layout = _read_json(repo / HEADER_LAYOUT, "is `repo` a checkout?")["layout"]
    return (
        layout["length"],
        layout["blockNumber"][0],
        layout["timestamp"][0],
        layout["parentElectionHash"][0],
        layout["stateRoot"][0],
        layout["historyRoot"][0],
    )


def read_at_mined_block(read: Callable[[], T]) -> T:
    """`read`, at a block just mined, retried a few times: an RPC node behind the one that mined
    the block answers with an error, such as "header not found", until it has it."""
    for attempt in range(1, READ_ATTEMPTS + 1):
        try:
            return read()
        except Exception:
            if attempt == READ_ATTEMPTS:
                raise
            time.sleep(READ_RETRY_SECS)
    raise AssertionError("unreachable")


# The next nonce of each sender, by chain, as the deployment under way has used them: an RPC node
# behind the one that took the previous transaction may not count it yet, even as pending. None
# outside a deployment, where `send` takes the node's count alone.
_next_nonce: ContextVar[dict[tuple[int, str], int] | None] = ContextVar("_next_nonce", default=None)


def counting_nonces(deployment):
    """`deployment`, with `send` counting the nonces it uses for that call alone. A count kept
    longer would outlive a transaction that never lands, or that a test chain rolls back, and
    every later send from the key would wait on a nonce the chain never reaches."""

    @functools.wraps(deployment)
    async def counted(*args, **kwargs):
        token = _next_nonce.set({})
        try:
            return await deployment(*args, **kwargs)
        finally:
            _next_nonce.reset(token)

    return counted


def send(w3: Web3, key: str, tx: dict, on_sent: Callable[[str, int], None] | None = None) -> dict:
    """Sign `tx`, as `build_transaction` filled it in, with `key`, send it and wait for its
    receipt; a reverted transaction raises. `on_sent` is given the transaction's hash and nonce
    before the wait, so that a transaction that lands after an interrupted or timed-out wait can
    still be found. A nonce `tx` names is kept. During a deployment (`counting_nonces`), a nonce it
    has used is not used again, even before the node counts it."""
    account = w3.eth.account.from_key(key)
    tx.setdefault("from", account.address)
    sender = (int(tx.get("chainId") or w3.eth.chain_id), account.address)
    counted = _next_nonce.get()
    if "nonce" not in tx:
        tx["nonce"] = w3.eth.get_transaction_count(account.address, "pending")
        if counted is not None:
            tx["nonce"] = max(tx["nonce"], counted.get(sender, 0))
    signed = account.sign_transaction(tx)
    tx_hash = "0x" + bytes(w3.eth.send_raw_transaction(signed.raw_transaction)).hex()
    if counted is not None:
        counted[sender] = max(counted.get(sender, 0), tx["nonce"] + 1)
    if on_sent is not None:
        on_sent(tx_hash, tx["nonce"])
    receipt = w3.eth.wait_for_transaction_receipt(tx_hash, timeout=RECEIPT_TIMEOUT_SECS)
    if receipt.status != 1:
        raise BridgeOrchestratorError(f"transaction {tx_hash} reverted: {receipt}")
    return receipt


def deploy_contract(
    w3: Web3, key: str, artifact: dict, name: str, *args, deployed: dict[str, str] | None = None
) -> str:
    """Deploy `artifact` from `key` with constructor `args`; its address, once it has code."""
    return create_contract(w3, key, artifact, name, *args, deployed=deployed)[0]


def create_contract(
    w3: Web3, key: str, artifact: dict, name: str, *args, deployed: dict[str, str] | None = None
) -> tuple[str, int]:
    """Deploy `artifact` from `key` with constructor `args`; its address, once it has code, and
    the block that created it. The contract is added to `deployed` as soon as its transaction is
    sent, with the address it creates and the transaction, and with its address alone once the
    receipt names it."""
    contract = w3.eth.contract(abi=artifact["abi"], bytecode=artifact["bytecode"])
    sender = w3.eth.account.from_key(key).address

    def sent(tx_hash: str, nonce: int) -> None:
        if deployed is not None:
            deployed[name] = (
                f"{get_create_address(sender, nonce)}, not yet mined: transaction {tx_hash}"
            )

    tx = contract.constructor(*args).build_transaction({"from": sender})
    receipt = send(w3, key, tx, on_sent=sent)
    address = receipt.contractAddress
    if deployed is not None:
        deployed[name] = address
    code = read_at_mined_block(
        lambda: w3.eth.get_code(address, block_identifier=receipt.blockNumber)
    )
    if not code:
        raise BridgeOrchestratorError(f"{name}: no code at {address}")
    return address, receipt.blockNumber


def creation_gas(w3: Web3, key: str, artifact: dict, *args) -> int:
    """The gas deploying `artifact` from `key` with constructor `args` takes now."""
    contract = w3.eth.contract(abi=artifact["abi"], bytecode=artifact["bytecode"])
    sender = w3.eth.account.from_key(key).address
    return contract.constructor(*args).estimate_gas({"from": sender})


def max_fee_per_gas(w3: Web3) -> int:
    """The most a transaction built now may pay per gas, as `build_transaction` sets it: twice
    the base fee plus the priority fee."""
    return 2 * w3.eth.get_block("latest")["baseFeePerGas"] + w3.eth.max_priority_fee


def require_evm_funds(w3: Web3, gas: dict[str, int]) -> None:
    """Refuse to deploy unless each sender holds what its transactions, `gas` by address, may
    cost at the current fees: a deployment that runs dry part way leaves contracts behind."""
    fee = max_fee_per_gas(w3)
    short = []
    for address, needed in gas.items():
        cost, balance = needed * fee, w3.eth.get_balance(address)
        if balance < cost:
            short.append(
                f"{address} holds {Web3.from_wei(balance, 'ether')}, "
                f"needs about {Web3.from_wei(cost, 'ether')}"
            )
    if short:
        raise BridgeOrchestratorError(
            "Not enough of the chain's native token, in ether units, to pay for the deployment: "
            + "; ".join(short)
        )


@dataclass(frozen=True)
class OracleHeaders:
    """The Nimiq macro blocks an EvmOracle stores: one every `interval` blocks, a whole number of
    batches that divides the epoch, so that every election block is among them."""

    interval: int
    blocks_per_batch: int
    blocks_per_epoch: int

    @classmethod
    def of(cls, policy: dict, headers: str | int) -> "OracleHeaders":
        """The headers `headers` names on the chain of the Nimiq node's `policy`: `macro`, every
        macro block; `election`, only the election blocks; or a number of batches, one macro
        block in that many."""
        batch, epoch = policy["blocksPerBatch"], policy["blocksPerEpoch"]
        batches = {"macro": 1, "election": epoch // batch}.get(headers, headers)
        if not isinstance(batches, int) or batches < 1 or epoch % (batches * batch):
            raise BridgeOrchestratorError(
                "An EvmOracle stores every macro block, only the election blocks, or one macro "
                f"block in a number of batches that divides the epoch's {epoch // batch}, "
                f"not {headers}"
            )
        return cls(batches * batch, batch, epoch)

    @property
    def batches(self) -> int:
        """Batches from one stored header to the next."""
        return self.interval // self.blocks_per_batch

    @property
    def name(self) -> str:
        """What `deploy --headers` takes for these headers."""
        if self.batches == 1:
            return "macro"
        if self.interval == self.blocks_per_epoch:
            return "election"
        return str(self.batches)

    def __str__(self) -> str:
        return {"macro": "every macro block", "election": "only the election blocks"}.get(
            self.name, f"one macro block in {self.batches}"
        )


def evm_oracle_args(
    repo: Path,
    anchor_header: bytes,
    policy: dict,
    nimiq_network_id: int,
    headers: str | int = "macro",
):
    """The EvmOracle's constructor arguments, for the chain the Nimiq node's `policy` and
    `nimiq_network_id` describe: the relayer checks both against its node. The oracle refuses an
    anchor that is not an election block of that chain. It stores the macro blocks `headers`
    names (`OracleHeaders.of`)."""
    return (
        anchor_header,
        header_format(repo),
        policy["genesisBlockNumber"],
        policy["blocksPerEpoch"],
        OracleHeaders.of(policy, headers).interval,
        nimiq_network_id,
    )


def deploy_evm_oracle(
    w3: Web3,
    key: str,
    repo: Path,
    anchor_header: bytes,
    policy: dict,
    nimiq_network_id: int,
    deployed: dict[str, str] | None = None,
    headers: str | int = "macro",
) -> str:
    """An EvmOracle anchored on `anchor_header` and owned by `key`, which stores the macro
    blocks `headers` names."""
    return deploy_contract(
        w3,
        key,
        load_artifact(repo, "EvmOracle"),
        "EvmOracle",
        *evm_oracle_args(repo, anchor_header, policy, nimiq_network_id, headers),
        deployed=deployed,
    )


def deploy_evm_bridge(
    w3: Web3, key: str, repo: Path, oracle: str, deployed: dict[str, str] | None = None
) -> str:
    """An EvmBridge owned by `key` that mints against `oracle`. It is in `deployed` before
    `setOracle` is sent, so a failed `setOracle` still names it."""
    artifact = load_artifact(repo, "EvmBridge")
    address, block = create_contract(w3, key, artifact, "EvmBridge", deployed=deployed)
    bridge = w3.eth.contract(address=address, abi=artifact["abi"])
    owner = {"from": w3.eth.account.from_key(key).address}
    set_oracle = bridge.functions.setOracle(oracle)
    # Estimated at the bridge's block: at its latest block, a node behind the one that mined it
    # would estimate a call to an empty account, far too little gas.
    gas = read_at_mined_block(lambda: set_oracle.estimate_gas(owner, block_identifier=block))
    send(w3, key, set_oracle.build_transaction({**owner, "gas": gas}))
    return address


def nimiq_address_to_evm(nq_address: str) -> str:
    """Pack the 20 raw bytes of a Nimiq address into an EVM address."""
    return Web3.to_checksum_address("0x" + nimiq_address_to_bytes(nq_address).hex())


def wire_evm_bridge(
    w3: Web3,
    key: str,
    repo: Path,
    evm_bridge: str,
    oracle: str,
    nimiq_bridge: str,
    nimiq_network_id: int,
    lock_parsers: dict[int, str],
) -> None:
    """Name the Nimiq bridge and network the EvmBridge mints for, and its lock parsers by
    header version, from its owner `key`, and read each back, with the oracle it mints against,
    at the block of the last write."""
    bridge = w3.eth.contract(address=evm_bridge, abi=load_artifact(repo, "EvmBridge")["abi"])
    owner = {"from": w3.eth.account.from_key(key).address}
    calls = [
        bridge.functions.setNimiqBridgeAddress(nimiq_address_to_evm(nimiq_bridge)),
        bridge.functions.setNimiqNetworkId(nimiq_network_id),
        *(bridge.functions.setLockParser(v, parser) for v, parser in lock_parsers.items()),
    ]
    for call in calls:
        receipt = send(w3, key, call.build_transaction(dict(owner)))
    at = {"block_identifier": receipt.blockNumber}
    wired = read_at_mined_block(
        lambda: {
            "nimiqBridgeAddress": bridge.functions.nimiqBridgeAddress().call(**at)
            == nimiq_address_to_evm(nimiq_bridge),
            "nimiqNetworkId": bridge.functions.nimiqNetworkId().call(**at) == nimiq_network_id,
            "lockParsers": all(
                bridge.functions.lockParsers(v).call(**at) == parser
                for v, parser in lock_parsers.items()
            ),
            "oracle": bridge.functions.oracle().call(**at) == oracle,
        }
    )
    if not all(wired.values()):
        wrong = [name for name, ok in wired.items() if not ok]
        raise BridgeOrchestratorError(f"the EvmBridge at {evm_bridge} reads back wrong {wrong}")


@dataclass
class Instance:
    """The addresses of a deployed bridge instance."""

    evm_oracle: str
    # The EvmOracle's owner: the relayer must submit headers with its key.
    evm_oracle_owner: str
    evm_bridge: str
    lock_parser: str
    nimiq_oracle: str
    nimiq_bridge: str
    # No EVM contract of the instance has events before this block.
    evm_start_block: int
    # The Nimiq election block the EvmOracle is anchored on.
    anchor: int
    # The Nimiq macro blocks the EvmOracle stores.
    headers: OracleHeaders


@counting_nonces
async def deploy_instance(
    orchestrator,
    repo: Path,
    oracle_owner_key: str,
    deployer_key: str,
    hash_count: int = ORACLE_MAX_HASH_COUNT,
    deployed: dict[str, str] | None = None,
    headers: str | int | None = None,
) -> Instance:
    """Deploy a bridge instance with `orchestrator`'s nodes and Nimiq key.

    `oracle_owner_key` deploys and owns the EvmOracle, so it must be the relayer's EVM key;
    `deployer_key` deploys, owns and wires the EvmBridge and its lock parser. The EvmOracle
    stores the macro blocks `headers` names (`OracleHeaders.of`): by default only the election
    blocks on the chains of `ELECTION_BLOCK_CHAIN_IDS`, and every macro block elsewhere. Each
    contract is added to `deployed` once it exists, so that a deployment that fails part way
    names what it left behind. Every check that needs no contract is made before any is
    deployed: those `init` makes, and that each key can pay for its part.
    """
    deployed = {} if deployed is None else deployed
    config = orchestrator.config
    w3 = orchestrator.evm_client.web3
    chain_id = orchestrator.evm_client.chain_id
    require_rpc_chain(orchestrator.evm_client, config)
    if chain_id not in CHAIN_CONFIGS:
        raise BridgeOrchestratorError(
            f"no Nimiq chain config for EVM chain {chain_id}: bridge-tool has one for "
            f"{sorted(CHAIN_CONFIGS)}"
        )
    if config.nimiq_oracle_address or config.nimiq_bridge_address:
        raise BridgeOrchestratorError(
            "deploy creates new Nimiq contracts: unset nimiq_oracle_address and "
            "nimiq_bridge_address"
        )
    nimiq = orchestrator.nimiq_client
    nimiq_network_id = get_nimiq_network_id(config.network_id)
    if headers is None:
        headers = "election" if chain_id in ELECTION_BLOCK_CHAIN_IDS else "macro"
    evm_start_block = w3.eth.block_number

    # The EvmOracle's anchor: the latest election block.
    policy = await nimiq.get_policy_constants()
    oracle_headers = OracleHeaders.of(policy, headers)
    anchor = await nimiq.get_last_election_block(await nimiq.rpc_wallet.get_block_number())
    anchor_header = await nimiq.get_raw_macro_header(anchor)

    # Each key can pay for its part. The deployer sends four setters: setOracle and the wiring.
    oracle_owner = w3.eth.account.from_key(oracle_owner_key).address
    deployer = w3.eth.account.from_key(deployer_key).address
    oracle_args = evm_oracle_args(repo, anchor_header, policy, nimiq_network_id, headers)
    gas = {
        oracle_owner: creation_gas(
            w3, oracle_owner_key, load_artifact(repo, "EvmOracle"), *oracle_args
        )
    }
    gas[deployer] = (
        gas.get(deployer, 0)
        + creation_gas(w3, deployer_key, load_artifact(repo, "EvmBridge"))
        + creation_gas(w3, deployer_key, load_artifact(repo, "LockParser"))
        + 4 * SETTER_GAS
    )
    require_evm_funds(w3, gas)
    await orchestrator.require_creation_funds(hash_count)

    # 1. EvmOracle, anchored on the latest election block.
    evm_oracle = deploy_evm_oracle(
        w3,
        oracle_owner_key,
        repo,
        anchor_header,
        policy,
        nimiq_network_id,
        deployed,
        headers,
    )
    logger.info(
        "EvmOracle deployed",
        extra={"address": evm_oracle, "anchor": anchor, "headers": str(oracle_headers)},
    )

    # 2. The EvmBridge, minting against that oracle, and the lock parser for the anchor's
    #    header version.
    evm_bridge = deploy_evm_bridge(w3, deployer_key, repo, evm_oracle, deployed)
    logger.info("EvmBridge deployed", extra={"address": evm_bridge})
    lock_parser = deploy_contract(
        w3, deployer_key, load_artifact(repo, "LockParser"), "LockParser", deployed=deployed
    )
    logger.info("LockParser deployed", extra={"address": lock_parser})

    # 3. The Nimiq oracle and bridge, the bridge releasing the EvmBridge's burns.
    config.evm_oracle_address = evm_oracle
    config.evm_bridge_address = evm_bridge
    nimiq_addresses = await orchestrator.initialize_bridge(
        oracle_hash_count=hash_count, deployed=deployed
    )

    # 4. The EvmBridge minting the Nimiq bridge's locks.
    instance = Instance(
        evm_oracle=evm_oracle,
        evm_oracle_owner=oracle_owner,
        evm_bridge=evm_bridge,
        lock_parser=lock_parser,
        nimiq_oracle=nimiq_addresses["oracle_address"],
        nimiq_bridge=nimiq_addresses["bridge_address"],
        evm_start_block=evm_start_block,
        anchor=anchor,
        headers=oracle_headers,
    )
    wire_evm_bridge(
        w3,
        deployer_key,
        repo,
        evm_bridge,
        evm_oracle,
        instance.nimiq_bridge,
        nimiq_network_id,
        {header_version(anchor_header): lock_parser},
    )
    return instance


def run_interruptibly(coroutine) -> None:
    """`asyncio.run`, but Ctrl-C interrupts at once. asyncio's own handler only cancels the task,
    which takes effect at its next await, and deploying blocks between awaits: the EVM steps would
    go on sending transactions, and a finished deployment could end as a cancelled one."""

    def interrupt(signum, frame):
        raise KeyboardInterrupt

    previous = signal.signal(signal.SIGINT, interrupt)
    try:
        asyncio.run(coroutine)
    finally:
        signal.signal(signal.SIGINT, previous)


class _HeadersType(click.ParamType):
    """`macro`, `election`, or a positive number of batches."""

    name = "macro|election|BATCHES"

    def convert(self, value, param, ctx):
        if value in ("macro", "election") or isinstance(value, int):
            return value
        if not value.isdigit() or int(value) < 1:
            self.fail(f"{value!r} is not macro, election or a number of batches", param, ctx)
        return int(value)


_HEADERS = _HeadersType()


@click.command()
@click.option(
    "--repo",
    type=click.Path(exists=True, file_okay=False, path_type=Path),
    default=".",
    show_default=True,
    help="The checkout whose compiled contracts are deployed",
)
@click.option(
    "--oracle-owner-key-env",
    default=None,
    help="An environment variable holding the EVM key that deploys and owns the EvmOracle: the "
    "relayer's, which submits its headers. Defaults to keys.evm_private_key, which the "
    "relayer must then submit with.",
)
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
    "--headers",
    type=_HEADERS,
    default=None,
    help="The Nimiq headers the EvmOracle stores: `macro`, every macro block, one a minute; "
    "`election`, only the election blocks, two a day, whose locks mint once their epoch closes, "
    "up to 12 hours later; or a number of batches that divides the epoch's 720, one macro block "
    "in that many. Default: election on Ethereum and Sepolia, macro elsewhere. Fixed once "
    "deployed.",
)
@click.pass_context
def deploy(
    ctx: click.Context,
    repo: Path,
    oracle_owner_key_env: str | None,
    hash_count: int,
    headers: str | int | None,
):
    """Deploy a bridge instance on the EVM chain and on Nimiq.

    Deploys the EvmOracle, anchored on the latest Nimiq election block and storing the headers
    --headers names, the EvmBridge and its lock parser on the configured EVM chain; then, as
    `init` does, the Nimiq oracle and bridge, with the chain config of that chain; and last wires
    the EvmBridge to the Nimiq bridge.
    keys.evm_private_key deploys and owns the EvmBridge, and keys.nimiq_private_key the
    Nimiq contracts: the relayer must sign oracle updates with that key.

    \b
    Example:
      export ORACLE_OWNER_KEY=0x...
      bridge-tool --config sepolia.toml deploy --oracle-owner-key-env ORACLE_OWNER_KEY
    """
    if not (repo / "evm").is_dir():
        raise click.BadParameter(
            f"{repo.resolve()} has no evm/ directory: is --repo the checkout's root?",
            param_hint="--repo",
        )
    deployed: dict[str, str] = {}

    async def _deploy() -> Instance:
        async with ctx.obj.orchestrator() as orchestrator:
            deployer_key = orchestrator.config.evm_private_key
            oracle_owner_key = deployer_key
            if oracle_owner_key_env:
                oracle_owner_key = os.environ.get(oracle_owner_key_env, "")
                if not oracle_owner_key:
                    raise BridgeOrchestratorError(f"{oracle_owner_key_env} is not set")
            return await deploy_instance(
                orchestrator,
                repo.resolve(),
                oracle_owner_key,
                deployer_key,
                hash_count,
                deployed,
                headers=headers,
            )

    finished: list[Instance] = []

    async def _deploy_and_keep() -> None:
        finished.append(await _deploy())

    try:
        run_interruptibly(_deploy_and_keep())
    except (Exception, KeyboardInterrupt) as e:
        # Interrupted once the instance was finished, it is deployed all the same.
        if not finished:
            logger.debug("Deployment failed", exc_info=True)
            if isinstance(e, KeyboardInterrupt):
                click.echo("✗ Deployment interrupted", err=True)
            else:
                click.echo(f"✗ Deployment failed: {e}", err=True)
            # Printed, not logged: the log filter redacts every 64-hex string, hashes included.
            if deployed:
                click.echo("Contracts deployed before it stopped:", err=True)
                for name, address in deployed.items():
                    click.echo(f"  {name}: {address}", err=True)
            sys.exit(1)
    instance = finished[0]

    click.echo("✓ Bridge instance deployed")
    stored = instance.headers
    if stored.name == "macro":
        click.echo("  The EvmOracle stores every macro block.")
    elif stored.name == "election":
        click.echo(
            "  The EvmOracle stores only the election blocks: a lock mints once the election "
            "block that closes its epoch is stored."
        )
    else:
        click.echo(
            f"  The EvmOracle stores {stored}: a lock mints once the next one is stored, up to "
            f"{stored.batches} batches later."
        )
    click.echo()
    click.echo("bridge-tool [contracts]:")
    click.echo(f'  nimiq_oracle_address = "{instance.nimiq_oracle}"')
    click.echo(f'  nimiq_bridge_address = "{instance.nimiq_bridge}"')
    click.echo(f'  evm_oracle_address = "{instance.evm_oracle}"')
    click.echo(f'  evm_bridge_address = "{instance.evm_bridge}"')
    click.echo(f"  evm_bridge_start_block = {instance.evm_start_block}")
    click.echo(f"  evm_oracle_start_block = {instance.evm_start_block}")
    click.echo()
    click.echo("Relayer:")
    click.echo(
        f"  [nimiq_to_evm] evm_private_key: the key of {instance.evm_oracle_owner}, "
        "the EvmOracle's owner"
    )
    click.echo(f'  evm_bridge_address = "{instance.evm_bridge}"')
    click.echo(f'  nimiq_oracle_address = "{instance.nimiq_oracle}"')
    click.echo(f'  [evm_to_nimiq] evm_oracle_address = "{instance.evm_oracle}"')
    click.echo(f"  [evm_to_nimiq] start_block = {instance.evm_start_block}")
    click.echo(f'  [nimiq_to_evm] evm_oracle_address = "{instance.evm_oracle}"')
    click.echo(f'  [oracle_verifier] nimiq_bridge_address = "{instance.nimiq_bridge}"')
    click.echo(f"  The EvmOracle is anchored on Nimiq election block {instance.anchor}.")
