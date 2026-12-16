#!/usr/bin/env python3
"""E2E harness entry point.

python tests/e2e/run.py build   build docker images, compile contracts, install deps
python tests/e2e/run.py test    run the happy-path suite (compose lifecycle is pytest's)
python tests/e2e/run.py down    tear down the stack and wipe runtime state
"""

import argparse
import shutil
import subprocess
import sys
from pathlib import Path

E2E_DIR = Path(__file__).resolve().parent
REPO_ROOT = E2E_DIR.parent.parent
VENV_BIN = REPO_ROOT / "venv" / "bin"
COMPOSE = ["docker", "compose", "-f", str(E2E_DIR / "docker" / "compose.yaml")]


def run(cmd: list[str], cwd: Path = REPO_ROOT) -> None:
    print(f"$ {' '.join(str(c) for c in cmd)}")
    subprocess.run(cmd, cwd=cwd, check=True)


def build() -> None:
    pin = (E2E_DIR / "docker" / "nimiq-node" / "PIN").read_text().strip()
    run(
        [
            "docker",
            "build",
            "--build-arg",
            f"CORE_RS_REF={pin}",
            "-t",
            "interop-e2e/nimiq-node:dev",
            str(E2E_DIR / "docker" / "nimiq-node"),
        ]
    )
    run(
        [
            "docker",
            "build",
            "--target",
            "e2e",
            "-t",
            "interop-e2e/relayer:dev",
            str(REPO_ROOT / "evm-relayer"),
        ]
    )
    for component in ("evm/bridge", "evm/oracle"):
        run(["npm", "install"], cwd=REPO_ROOT / component)
        run(["npx", "hardhat", "compile"], cwd=REPO_ROOT / component)
    pip = VENV_BIN / "pip"
    # The tool's old distribution claims the same files, bridge-tool included: uninstalled after
    # the new one is installed, it would take them along. pip only warns when it is absent.
    run([str(pip), "uninstall", "-y", "polygon-nimiq-bridge-tool"])
    run([str(pip), "install", "-e", str(REPO_ROOT / "python-bridge-tool")])
    run([str(pip), "install", "-r", str(E2E_DIR / "requirements.txt")])


def test(extra: list[str]) -> None:
    run([str(VENV_BIN / "pytest"), str(E2E_DIR), "-m", "happy_path", "-v", *extra])


def down() -> None:
    subprocess.run(
        [*COMPOSE, "--profile", "relayer", "--profile", "relayer2", "down", "-v"],
        check=False,
    )
    runtime = E2E_DIR / "docker" / "runtime"
    for entry in runtime.iterdir():
        if entry.name != ".gitkeep":
            shutil.rmtree(entry) if entry.is_dir() else entry.unlink()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["build", "test", "down"])
    args, extra = parser.parse_known_args()
    if args.command == "build":
        build()
    elif args.command == "test":
        test(extra)
    else:
        down()
    return 0


if __name__ == "__main__":
    sys.exit(main())
