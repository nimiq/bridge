"""Layer 2 actors: drive the system through the interfaces a real user has.

The bridge-tool CLI is itself under test, so mint/burn go through a subprocess
of the installed `bridge-tool` entry point — never through library calls.
"""

import re
import subprocess
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path

from eth_account import Account
from web3 import Web3

from . import configgen, faucet, stack

BRIDGE_TOOL = stack.REPO_ROOT / "venv" / "bin" / "bridge-tool"
CLI_TIMEOUT = (
    600  # the CLI blocks until on-chain success; its own release wait is up to 300s
)

LOCK_SUCCESS = "✓ Lock final"
MINT_SUCCESS = "✓ Minted"
MINT_AUTHORIZED = "✓ Mint authorized"
BURN_SUCCESS = "✓ Burned and released"
BURN_ONLY_SUCCESS = "✓ Burned (not released)"
RELEASE_SUCCESS = "✓ Released"


class ActorError(AssertionError):
    def __init__(self, action: str, result: subprocess.CompletedProcess):
        super().__init__(
            f"bridge-tool {action} failed (rc={result.returncode})\n"
            f"--- stdout ---\n{result.stdout}\n--- stderr ---\n{result.stderr}"
        )


def _text(output) -> str:
    """A subprocess's output, which a timeout leaves as bytes or None."""
    if isinstance(output, bytes):
        return output.decode(errors="replace")
    return output or ""


def parse_field(output: str, label: str) -> str:
    """Pull one `  Label:  value` line out of the CLI's detail block."""
    for line in output.splitlines():
        stripped = line.strip()
        if stripped.startswith(label):
            return stripped[len(label) :].strip()
    raise AssertionError(f"no {label!r} line in CLI output:\n{output}")


@dataclass
class BridgeUser:
    """One end user: a funded Nimiq account, an EVM account, and their own CLI config."""

    nimiq_address: str
    nimiq_key: str
    evm_address: str
    evm_key: str
    config_path: Path

    def _run(
        self, *args: str, config_path: Path | None = None
    ) -> subprocess.CompletedProcess:
        try:
            return subprocess.run(
                [
                    str(BRIDGE_TOOL),
                    "--config",
                    str(config_path or self.config_path),
                    *args,
                ],
                capture_output=True,
                text=True,
                timeout=CLI_TIMEOUT,
            )
        except subprocess.TimeoutExpired as e:
            # What the CLI printed before it was stopped shows where it waited.
            raise AssertionError(
                f"bridge-tool {' '.join(args)} timed out after {CLI_TIMEOUT}s\n"
                f"--- stdout ---\n{_text(e.stdout)}\n--- stderr ---\n{_text(e.stderr)}"
            ) from e

    def _cli(self, *args: str, expect: str, config_path: Path | None = None) -> str:
        result = self._run(*args, config_path=config_path)
        if result.returncode != 0 or expect not in result.stdout:
            raise ActorError(" ".join(args), result)
        return result.stdout

    def expect_failure(
        self, *args: str, config_path: Path | None = None
    ) -> subprocess.CompletedProcess:
        """Run a command that must fail, returning the completed process."""
        result = self._run(*args, config_path=config_path)
        if result.returncode == 0:
            raise AssertionError(
                f"bridge-tool {' '.join(args)} unexpectedly succeeded\n"
                f"--- stdout ---\n{result.stdout}"
            )
        return result

    def lock(self, amount_nim: float) -> str:
        """Lock NIM for this user's EVM address; returns the lock's Nimiq tx hash
        once a macro block makes it provable."""
        output = self._cli("lock", self.evm_address, str(amount_nim), expect=LOCK_SUCCESS)
        return parse_field(output, "nimiq_tx_hash")

    def mint(self, amount_nim: float) -> str:
        """Lock NIM, then mint the wNIM to this user's EVM address once the EVM
        oracle holds the header."""
        return self.mint_lock(self.lock(amount_nim))

    def mint_lock(self, nimiq_tx_hash: str) -> str:
        """Mint the lock `nimiq_tx_hash` from this user's EVM account, its
        destination."""
        return self._cli("mint", nimiq_tx_hash, expect=MINT_SUCCESS)

    def authorize_mint(self, nimiq_tx_hash: str) -> str:
        """Sign, as the lock's destination, the authorization a sponsor mints with;
        returns the signature."""
        output = self._cli(
            "mint", nimiq_tx_hash, "--authorize", expect=MINT_AUTHORIZED
        )
        match = re.search(r"--signature (0x[0-9a-fA-F]+)", output)
        if match is None:
            raise AssertionError(f"no signature in CLI output:\n{output}")
        return match.group(1)

    def mint_with_signature(self, nimiq_tx_hash: str, signature: str) -> str:
        """Submit, as a sponsor paying the gas, the destination's authorized mint."""
        return self._cli(
            "mint", nimiq_tx_hash, "--signature", signature, expect=MINT_SUCCESS
        )

    def burn(self, amount_nim: float, fee_luna: int = 0) -> str:
        """Burn this user's wNIM, relay, release NIM to their Nimiq address."""
        return self.burn_to(self.nimiq_address, amount_nim, fee_luna)

    def burn_to(self, nimiq_address: str, amount_nim: float, fee_luna: int = 0) -> str:
        """Burn this user's wNIM, relay, release NIM to an arbitrary address."""
        return self._cli(
            "burn",
            nimiq_address,
            str(amount_nim),
            "--fee",
            str(fee_luna),
            expect=BURN_SUCCESS,
        )

    def burn_without_release(self, amount_nim: float, to: str | None = None) -> str:
        """Burn on the EVM chain only, to this user's Nimiq address unless `to` says otherwise;
        returns the burn tx hash for a later release."""
        output = self._cli(
            "burn",
            to or self.nimiq_address,
            str(amount_nim),
            "--no-release",
            expect=BURN_ONLY_SUCCESS,
        )
        return parse_field(output, "EVM Burn TX:")

    def release(
        self,
        evm_tx_hash: str,
        self_relay: bool = False,
        config_path: Path | None = None,
        fee_luna: int = 0,
    ) -> str:
        """Release a previously burned transfer on Nimiq."""
        args = ["release", evm_tx_hash, "--fee", str(fee_luna)]
        args += ["--self-relay"] if self_relay else []
        return self._cli(*args, expect=RELEASE_SUCCESS, config_path=config_path)

    def config_using_monitor(self, bridge_monitor_url: str, addresses) -> Path:
        """A second config for this same user, pointed at another proof API."""
        path = self.config_path.with_name(f"{self.config_path.stem}-proxy.toml")
        return configgen.render_bridge_tool_config(
            path,
            self.nimiq_key,
            self.evm_key,
            addresses,
            bridge_monitor_url=bridge_monitor_url,
        )


def create_user(
    instance_dir: Path, addresses, index: int, nimiq_luna: int
) -> BridgeUser:
    """Fresh accounts on both chains, funded, with a rendered CLI config."""
    nimiq_address, nimiq_key = faucet.create_account()
    faucet.fund(nimiq_address, nimiq_luna, wait=True)

    evm_account = Account.create()
    w3 = Web3(Web3.HTTPProvider(stack.EVM_HTTP))
    w3.provider.make_request(
        "anvil_setBalance", [evm_account.address, hex(10**19)]
    )  # 10 ETH gas money

    config_path = instance_dir / f"bridge-tool-user{index}.toml"
    configgen.render_bridge_tool_config(
        config_path, nimiq_key, evm_account.key.hex(), addresses
    )
    return BridgeUser(
        nimiq_address=nimiq_address,
        nimiq_key=nimiq_key,
        evm_address=evm_account.address,
        evm_key=evm_account.key.hex(),
        config_path=config_path,
    )


def run_concurrently(tasks):
    """Run `tasks`, functions of no arguments, all at once; returns their results
    in order, or raises the first task's error."""
    with ThreadPoolExecutor(max_workers=len(tasks)) as pool:
        return [f.result() for f in [pool.submit(t) for t in tasks]]
