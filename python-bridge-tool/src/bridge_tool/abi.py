"""The contract ABIs the tool ships in `abis/`, copies of the compiled contracts' ABIs."""

import json
from functools import cache
from pathlib import Path

from .errors import BridgeOrchestratorError

ABI_DIR = Path(__file__).resolve().parents[2] / "abis"


@cache
def load_abi(filename: str) -> list:
    """The ABI in `abis/<filename>`."""
    path = ABI_DIR / filename
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        raise BridgeOrchestratorError(
            f"ABI file not found at {path}; expected `{filename}` under abis/"
        ) from None
    except json.JSONDecodeError as e:
        raise BridgeOrchestratorError(f"Failed to parse ABI {filename}: {e}") from e
