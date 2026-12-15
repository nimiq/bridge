"""EVM side of the burn direction: burning wNIM and reading the records the oracle forwarded."""

import logging

from eth_account.signers.local import LocalAccount
from web3 import Web3

from .burn_tree import ForwardedRecord
from .config import BridgeConfig
from .errors import EvmClientError

logger = logging.getLogger(__name__)

# Blocks per `eth_getLogs` call; matches the relayer's MAX_BLOCK_RANGE.
FORWARD_SCAN_CHUNK = 1_000
BURN_GAS = 200_000

# EvmOracle's forwarder event, alone so the scan does not depend on the oracle ABI file's version.
_DATA_FORWARDED_ABI = [
    {
        "type": "event",
        "name": "DataForwarded",
        "anonymous": False,
        "inputs": [
            {"name": "source", "type": "address", "indexed": True},
            {"name": "data", "type": "bytes", "indexed": False},
        ],
    }
]


def _hex(value) -> str:
    return (value.hex() if isinstance(value, bytes | bytearray) else str(value)).removeprefix("0x")


class EvmBurnMixin:
    """Burn-direction methods of `EvmClient`."""

    config: BridgeConfig
    web3: Web3 | None
    account: LocalAccount | None
    chain_id: int

    def _require_web3(self) -> Web3:
        if self.web3 is None:
            raise EvmClientError("Web3 instance is not initialized")
        return self.web3

    async def send_burn(
        self,
        bridge_contract_address: str,
        bridge_contract_abi: list,
        target: bytes,
        nonce: int,
        amount: int,
    ) -> str:
        """Send `burn(target, nonce, amount)` and return its 0x-prefixed hash, without waiting.

        `amount` is in luna. `nonce` is the target's next release nonce on Nimiq; the contract checks
        only that it is a positive u64.
        """
        try:
            web3 = self._require_web3()
            if self.account is None:
                raise EvmClientError("Account is not loaded")
            if len(target) != 20:
                raise EvmClientError(f"Target address must be 20 bytes, got {len(target)}")
            balance = await self.get_token_balance(bridge_contract_address, bridge_contract_abi)
            if balance < amount:
                raise EvmClientError(f"Insufficient wNIM: have {balance} luna, need {amount}")
            contract = web3.eth.contract(
                address=web3.to_checksum_address(bridge_contract_address), abi=bridge_contract_abi
            )
            tx = contract.functions.burn(target, nonce, amount).build_transaction(
                {
                    "from": self.account.address,
                    "nonce": web3.eth.get_transaction_count(self.account.address, "pending"),
                    "gas": BURN_GAS,
                    "gasPrice": web3.eth.gas_price,
                    "chainId": self.chain_id,
                }
            )
            signed = self.account.sign_transaction(tx)
            web3.eth.send_raw_transaction(signed.raw_transaction)
            return "0x" + _hex(signed.hash)
        except EvmClientError:
            raise
        except Exception as e:
            raise EvmClientError(f"Failed to send the burn: {e}") from e

    def wait_for_burn(self, tx_hash: str, timeout: float = 180):
        try:
            return self._require_web3().eth.wait_for_transaction_receipt(
                "0x" + _hex(tx_hash), timeout=timeout
            )
        except Exception as e:
            raise EvmClientError(f"not mined within {timeout}s: {e}") from e

    async def fetch_forwarded_records(
        self,
        oracle_address: str,
        from_block: int | None = None,
        chunk_size: int = FORWARD_SCAN_CHUNK,
    ) -> list[ForwardedRecord]:
        """Every `DataForwarded` log of the EVM oracle, from any source, as records.

        This is the relayer's input, read from public logs, so a self-relayed release needs no
        relayer. Scans in `chunk_size` windows, because providers range-limit `eth_getLogs`.
        """
        try:
            web3 = self._require_web3()
            contract = web3.eth.contract(
                address=web3.to_checksum_address(oracle_address), abi=_DATA_FORWARDED_ABI
            )
            if from_block is None:
                from_block = self.config.evm_bridge_start_block
            head = web3.eth.block_number
            event = contract.events.DataForwarded()
            logs = []
            for start in range(from_block, head + 1, chunk_size):
                end = min(start + chunk_size - 1, head)
                logs.extend(event.get_logs(from_block=start, to_block=end))
            records = [
                ForwardedRecord(
                    record=bytes.fromhex(log.args.source.removeprefix("0x")) + bytes(log.args.data),
                    tx_hash=_hex(log.transactionHash),
                    block_number=int(log.blockNumber),
                    log_index=int(log.logIndex),
                )
                for log in logs
            ]
            logger.info(f"Fetched {len(records)} DataForwarded records from {oracle_address}")
            return records
        except EvmClientError:
            raise
        except Exception as e:
            raise EvmClientError(f"Failed to fetch forwarded records: {e}") from e

    async def get_token_balance(
        self, bridge_contract_address: str, bridge_contract_abi: list, address: str | None = None
    ) -> int:
        """The wNIM balance of `address`, the loaded account by default, in luna."""
        try:
            web3 = self._require_web3()
            if address is None:
                if self.account is None:
                    raise EvmClientError("Account is not loaded")
                address = self.account.address
            address = web3.to_checksum_address(address)
            contract = web3.eth.contract(
                address=web3.to_checksum_address(bridge_contract_address), abi=bridge_contract_abi
            )
            return contract.functions.balanceOf(address).call()
        except Exception as e:
            raise EvmClientError(f"Failed to get token balance: {e}") from e
