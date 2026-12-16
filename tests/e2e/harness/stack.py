"""Layer 0: docker compose control and endpoint constants."""

import json
import os
import subprocess
from pathlib import Path

from bridge_tool.network import ELECTION_BLOCK_CHAIN_IDS, EVM_CHAINS

E2E_DIR = Path(__file__).resolve().parent.parent
REPO_ROOT = E2E_DIR.parent.parent
COMPOSE_FILE = E2E_DIR / "docker" / "compose.yaml"
RUNTIME_DIR = E2E_DIR / "docker" / "runtime"

# The EVM chain anvil stands in for. E2E_EVM_CHAIN=ethereum-sepolia runs the suite on
# Sepolia's chain id, with its Nimiq chain config.
EVM_CHAIN = os.environ.get("E2E_EVM_CHAIN", "polygon-amoy")
if EVM_CHAIN not in ("polygon-amoy", "ethereum-sepolia"):
    raise ValueError(
        f"E2E_EVM_CHAIN must be polygon-amoy or ethereum-sepolia, not {EVM_CHAIN}"
    )
EVM_CHAIN_ID = EVM_CHAINS[EVM_CHAIN]

# The Nimiq headers the EVM oracle stores: `macro`, every macro block, or `election`, only
# the election blocks. By default what `bridge-tool deploy` picks for the chain: election blocks
# on Sepolia, every macro block on Amoy.
ORACLE_HEADERS = os.environ.get("E2E_ORACLE_HEADERS") or (
    "election" if EVM_CHAIN_ID in ELECTION_BLOCK_CHAIN_IDS else "macro"
)
if ORACLE_HEADERS not in ("macro", "election"):
    raise ValueError(
        f"E2E_ORACLE_HEADERS must be macro or election, not {ORACLE_HEADERS}"
    )
ELECTION_BLOCKS_ONLY = ORACLE_HEADERS == "election"

# Host-side endpoints (pytest, bridge-tool CLI, probes).
NIMIQ_WS = "ws://localhost:8648/ws"
EVM_HTTP = "http://localhost:8545"
RELAYER_URL = "http://localhost:8080"
RELAYER2_URL = "http://localhost:8081"

# Container-side endpoints (relayer config only).
NIMIQ_WS_INTERNAL = "ws://nimiq:8648/ws"
EVM_HTTP_INTERNAL = "http://anvil:8545"


def _compose(*args: str, check: bool = True) -> subprocess.CompletedProcess:
    cmd = ["docker", "compose", "-f", str(COMPOSE_FILE), *args]
    env = {**os.environ, "E2E_EVM_CHAIN_ID": str(EVM_CHAIN_ID)}
    return subprocess.run(cmd, check=check, capture_output=True, text=True, env=env)


def up_base() -> None:
    """Start chain nodes only. The relayer is a bridge-instance concern."""
    _compose("up", "-d", "nimiq-validator", "nimiq", "anvil")


def start_relayer() -> None:
    _compose("--profile", "relayer", "up", "-d", "--force-recreate", "relayer")


def stop_relayer() -> None:
    _compose("--profile", "relayer", "rm", "-sf", "relayer")


def kill_relayer() -> None:
    """SIGKILL the relayer container — a crash, unlike stop_relayer's SIGTERM."""
    _compose("--profile", "relayer", "kill", "-s", "SIGKILL", "relayer")


def relayer_exit_code() -> int | None:
    """The relayer process's exit code, or None while it runs."""
    result = _compose("--profile", "relayer", "ps", "-a", "--format", "json", "relayer")
    return service_exit_code(result.stdout)


def service_exit_code(listed: str) -> int | None:
    """The exit code of the one container `docker compose ps -a --format json` lists
    for a service, or None while it runs. Containers that `docker compose run`
    started for the service are left out."""
    output = listed.strip()
    if output.startswith("["):  # older Compose: one JSON array
        containers = json.loads(output)
    else:  # newer Compose: one JSON object per line
        containers = [json.loads(line) for line in output.splitlines() if line.strip()]
    containers = [c for c in containers if not _one_off(c)]
    if len(containers) != 1:
        raise RuntimeError(
            f"compose lists {len(containers)} containers of the service: {listed!r}"
        )
    [container] = containers
    return int(container["ExitCode"]) if container["State"] == "exited" else None


def _one_off(container: dict) -> bool:
    labels = container.get("Labels") or ""
    if isinstance(labels, dict):
        return labels.get("com.docker.compose.oneoff") == "True"
    return "com.docker.compose.oneoff=True" in labels.split(",")


def start_relayer2() -> None:
    """The duplicate relayer deployment Y-13 races against the first one."""
    _compose("--profile", "relayer2", "up", "-d", "--force-recreate", "relayer2")


def stop_relayer2() -> None:
    _compose("--profile", "relayer2", "rm", "-sf", "relayer2")


def run_fixture(binary: str, *args: str) -> subprocess.CompletedProcess:
    """Run a one-off fixture binary from the relayer image on the compose network.

    The image also ships `oracle-verifier` and `oracle-attest` (Y-14); this runs
    one against the live stack — same network, same `/data` mount, container-side
    RPC URLs — without disturbing the long-running relayer container.
    """
    return _compose(
        "--profile",
        "relayer",
        "run",
        "--rm",
        "--no-deps",
        "--entrypoint",
        binary,
        "relayer",
        *args,
        check=False,
    )


def run_verifier(instance_dir: Path) -> subprocess.CompletedProcess:
    """Run the oracle-verifier once against the instance's relayer config. It exits
    1 when a check found something, 2 when one could not complete."""
    container_config = f"/data/instances/{instance_dir.name}/config.toml"
    return run_fixture("oracle-verifier", "--config", container_config)


def down(volumes: bool = True) -> None:
    args = ["--profile", "relayer", "--profile", "relayer2", "down"]
    if volumes:
        args.append("-v")
    _compose(*args)


def logs(service: str, tail: int = 200) -> str:
    result = _compose("logs", "--no-color", "--tail", str(tail), service, check=False)
    return result.stdout + result.stderr


def all_logs(tail: int = 200) -> str:
    services = ("nimiq-validator", "nimiq", "anvil", "relayer", "relayer2")
    return "\n".join(f"===== {s} =====\n{logs(s, tail)}" for s in services)
