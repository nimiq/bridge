"""A bridge whose two chains are lists, behind the interface of ``BridgeOrchestrator``."""

from types import SimpleNamespace

from bridge_tool.wallet_flow import SentBurn, SentLock

from .conftest import OTHER_EVM, USER_EVM, USER_NIMIQ


def lock(nonce=1, sender=USER_NIMIQ, to=USER_EVM, block=100, name="a1", ok=True) -> SentLock:
    return SentLock(name * 32, sender, to, nonce, 100_000, block, ok)


def burn(nonce=1, target=USER_NIMIQ, block=50, name="b1") -> SentBurn:
    return SentBurn(name * 32, target, nonce, 200_000, block)


class FakeBridge:
    """What ``index`` and ``service`` use of an orchestrator, for every request the same one."""

    def __init__(self, config, head=500):
        self.config = config
        self.locks: list[SentLock] = []  # oldest first
        self.burns: list[SentBurn] = []
        self.burners: dict[str, str] = {}
        self.minted = 0
        self.released = 0
        self.log_calls: list[tuple[int, int]] = []
        self.lock_pages = 0
        self.prepared: list[tuple] = []
        self.signed: dict[bytes, SentLock] = {b"\x01": lock(), b"\x02": lock(name="a2")}
        self.sent: list[bytes] = []
        self.send_error: Exception | None = None
        self.error: Exception | None = None
        self.evm_client = SimpleNamespace(
            web3=SimpleNamespace(
                eth=SimpleNamespace(block_number=head, get_balance=lambda address: 10**18)
            ),
            get_mint_nonce=self._mint_nonce,
            get_token_balance=self._token_balance,
        )
        self.nimiq_client = SimpleNamespace(
            get_bridge_nonce=self._bridge_nonce,
            rpc_wallet=SimpleNamespace(get_account=self._account),
        )
        self._load_abi = lambda name: []

    async def cleanup(self):
        pass

    async def _mint_nonce(self, bridge, destination):
        return self.minted

    async def _bridge_nonce(self, target):
        return self.released

    async def _token_balance(self, bridge, abi, address):
        return 12_345

    async def _account(self, address):
        if self.error:
            raise self.error
        return {"type": "basic", "balance": 500_000}

    async def list_locks(self, count, start_at=None):
        self.lock_pages += 1
        newest = [{"hash": k.tx_hash, "lock": k} for k in reversed(self.locks)]
        start = 0
        if start_at is not None:
            start = next(i for i, tx in enumerate(newest) if tx["hash"] == start_at) + 1
        return newest[start : start + count]

    def parse_lock(self, tx):
        return tx["lock"]

    def list_burns(self, from_block, to_block):
        if self.error:
            raise self.error
        self.log_calls.append((from_block, to_block))
        return [b for b in self.burns if from_block <= b.block_number <= to_block]

    def burner_of(self, sent):
        return self.burners.get(sent.tx_hash, USER_EVM)

    async def lock_state(self, tx_hash):
        self.prepared.append(("state", tx_hash))
        if self.error:
            raise self.error
        return {"phase": "unknown", "head": 1}

    async def prepare_lock(self, nimiq, evm, amount):
        self.prepared.append(("lock", nimiq, evm, amount))
        return {"nonce": self.minted + 1}

    async def prepare_burn(self, evm, nimiq, amount):
        self.prepared.append(("burn", evm, nimiq, amount))
        return {"nonce": self.released + 1}

    async def burn_state(self, tx_hash, target):
        burn = next(b for b in self.burns if b.tx_hash == tx_hash)
        phase = "redeemed" if burn.nonce <= self.released else "releasable"
        return {"phase": phase, "nonce": burn.nonce, "target": burn.target}

    def read_lock(self, raw):
        """``raw`` is the name of one of `signed`."""
        return self.signed[raw]

    async def send_lock(self, raw):
        if self.send_error:
            raise self.send_error
        self.sent.append(raw)
        return self.signed[raw].tx_hash

    async def send_release(self, raw):
        self.sent.append(raw)
        return "c1" * 32


FOREIGN_BURNER = OTHER_EVM
