"""The ABI copies in `abis/`, which the tool and the e2e harness load, against the contracts.

The contracts must be compiled (`npm run compile` in `evm/bridge` and `evm/oracle`). Without
their artifacts the test skips, unless `BRIDGE_TOOL_REQUIRE_ARTIFACTS` is set, as CI sets it.
"""

import json
import os
from pathlib import Path

import pytest

from bridge_tool.abi import load_abi

EVM = Path(__file__).resolve().parents[2] / "evm"
COPIES = {"EvmBridge.json": EVM / "bridge", "EvmOracle.json": EVM / "oracle"}


@pytest.mark.parametrize("copy", COPIES)
def test_the_copy_matches_the_compiled_contract(copy):
    project = COPIES[copy]
    artifacts = list((project / "artifacts" / "contracts").glob(f"*/{copy}"))
    if not artifacts:
        message = f"{copy} has no artifact; run `npm run compile` in {project}"
        if os.environ.get("BRIDGE_TOOL_REQUIRE_ARTIFACTS") == "1":
            pytest.fail(message)
        pytest.skip(message)
    [artifact] = artifacts
    expected = json.loads(artifact.read_text())["abi"]
    assert load_abi(copy) == expected, f"regenerate abis/{copy} from {artifact}"
