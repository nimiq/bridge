"""What the page compares before a wallet signs: the bytes of a burn, and the call of a mint, as the
bridge tool makes them.

`js/burn-vector.json` is written by this file and read by the page's own tests, so a change of the
call or of the record in the tool is noticed on both sides. To write it anew:
`python -m tests.test_burn_vector`
"""

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace

from bridge_tool.abi import load_abi
from bridge_tool.address import bytes_to_nimiq_address, nimiq_address_to_bytes
from bridge_tool.burn_tree import RECORD_SIZE, Burn
from bridge_tool.evm_mint import MintCall
from bridge_tool.lock_proof import HistoryProof
from bridge_tool.wallet_flow import WalletFlow
from web3 import Web3

VECTOR = Path(__file__).parent / "js" / "burn-vector.json"
# Made by core-rs and checked by the tool's tests and the relayer's.
RECORDS = (
    Path(__file__).parents[2] / "python-bridge-tool" / "tests" / "vectors" / "burn-vectors.json"
)


# The proof of a lock, as a Nimiq node gave it. Checked by the tests of the contract and of the tool.
PROOF = (
    Path(__file__).parents[2] / "evm" / "bridge" / "tests" / "vectors" / "rpc-history-proof.json"
)


def answer_with(value):
    async def answer(*_args):
        return value

    return answer


class PreparesBurns(WalletFlow):
    """The tool, between chains where the burn of the vector can be made."""

    def __init__(self, burn: Burn):
        self._burn = burn
        self._load_abi = load_abi
        self.evm_client = SimpleNamespace(
            chain_id=burn.chain_id,
            get_token_balance=answer_with(burn.amount_luna),
            _bridge=lambda address: Web3().eth.contract(
                address=address, abi=load_abi("EvmBridge.json")
            ),
        )
        self.nimiq_client = SimpleNamespace(get_bridge_nonce=answer_with(burn.nonce - 1))

    async def _require_basic_target(self, _address):
        pass

    async def _burn_target(self):
        return Web3.to_checksum_address(self._burn.source)


class PreparesMints(WalletFlow):
    """The tool, with a lock that can be minted, and its proof."""

    def __init__(self, proof: dict, lock: dict):
        self.evm_client = SimpleNamespace(
            chain_id=lock["evmChainId"],
            get_oracle_state=answer_with(None),
            get_lock_parser=answer_with(None),
            preflight_mint=answer_with(None),
            _bridge=lambda address: Web3().eth.contract(
                address=address, abi=load_abi("EvmBridge.json")
            ),
        )
        self.nimiq_client = SimpleNamespace(connect=answer_with(None))
        self.lock_state = answer_with({"phase": "mintable"})
        bridge = Web3.to_checksum_address(lock["evmBridge"])
        self._lock_target = answer_with(SimpleNamespace(evm_bridge=bridge, evm_oracle=None))
        header = SimpleNamespace(version=3, block_number=proof["macroBlockNumber"])
        proven = SimpleNamespace(lock=SimpleNamespace(nonce=lock["nonce"]), parsed=header)
        self._prove_lock = answer_with(proven)
        self._mint_destination = answer_with(Web3.to_checksum_address(lock["destination"]))
        self._mint_call = answer_with(
            MintCall(
                proof=HistoryProof.from_rpc(proof["response"], proof["macroBlockNumber"]),
                header=bytes.fromhex(proof["rawMacroHeader"].removeprefix("0x")),
                index=0,
                ring=[bytes(32)],
            )
        )


def mint() -> dict:
    stored = json.loads(PROOF.read_text())
    lock = stored["lock"]["expected"]
    tool = PreparesMints(stored["proofs"][0], lock)
    sender = Web3.to_checksum_address(lock["destination"])
    return asyncio.run(tool.prepare_mint(stored["lock"]["transactionHash"], sender))


def vector() -> dict:
    stored = json.loads(RECORDS.read_text())["records"][0]
    record = bytes.fromhex(stored["record"].removeprefix("0x"))
    burn = Burn.parse(record)
    target = bytes_to_nimiq_address(burn.target)
    burner = Web3.to_checksum_address("0x" + "7c" * 20)
    call = asyncio.run(PreparesBurns(burn).prepare_burn(burner, target, burn.amount_luna))
    return {
        "burn": {
            "evm_bridge": Web3.to_checksum_address(burn.source),
            "target": target,
            "nonce": burn.nonce,
            "amount_luna": burn.amount_luna,
            "chain_id": burn.chain_id,
            "nimiq_bridge": bytes_to_nimiq_address(burn.nimiq_bridge),
        },
        "record": record.hex(),
        "call": call,
        "mint": mint(),
    }


def test_the_page_is_tested_with_the_bytes_of_the_tool():
    assert json.loads(VECTOR.read_text()) == vector()


def test_every_byte_of_the_record_belongs_to_one_field():
    """Each field has a value of its own here: in the vector some bytes are alike."""
    record = bytes(range(RECORD_SIZE))
    burn = Burn.parse(record)
    numbers = (burn.nonce, burn.amount_luna, burn.chain_id)
    words = b"".join(number.to_bytes(32, "big") for number in numbers)
    assert burn.source + burn.target + words + burn.nimiq_bridge == record


def test_both_ways_to_write_an_address_are_the_same():
    burn = vector()["burn"]
    assert nimiq_address_to_bytes(burn["target"]) == bytes.fromhex(vector()["record"])[20:40]


if __name__ == "__main__":
    VECTOR.write_text(json.dumps(vector(), indent=2) + "\n")
