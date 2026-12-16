"""Y-24: `init` refuses to create the Nimiq contracts before the EVM oracle's anchor.

No lock from the epoch the anchor closes can be proven, so the Nimiq bridge,
and every lock to it, must come after the anchor. The oracle here is anchored
on an election block the Nimiq node has not reached, as it is for a node that
lags behind the anchor, and a new EVM bridge mints against it. `init` must
refuse before creating anything.
"""

import pytest

from harness import actors, deploy
from harness.configgen import Addresses

pytestmark = pytest.mark.adversarial


class TestLockDeployment:
    def test_y24_init_refuses_to_deploy_before_the_anchor(self, e2e_stack, tmp_path):
        evm = e2e_stack["evm"]
        nimiq = e2e_stack["nimiq"]

        policy = nimiq.policy_constants()
        header = bytearray(nimiq.raw_macro_header(nimiq.last_election_block()))
        anchor = nimiq.block_number() + 10 * policy["blocksPerEpoch"]
        anchor -= (anchor - policy["genesisBlockNumber"]) % policy["blocksPerEpoch"]
        offset = deploy.header_format()[1]
        header[offset : offset + 4] = anchor.to_bytes(4, "big")
        oracle = deploy.deploy_evm_oracle(evm.w3, bytes(header), policy)
        assert evm.oracle(oracle).functions.anchorHeight().call() == anchor
        bridge = deploy.deploy_evm_bridge(evm.w3, oracle)
        assert evm.bridge(bridge).functions.oracle().call() == oracle

        operator = actors.create_user(
            tmp_path,
            Addresses(
                nimiq_oracle="", nimiq_bridge="", evm_oracle=oracle, evm_bridge=bridge
            ),
            index=0,
            nimiq_luna=deploy.OPERATOR_FUNDING_LUNA,
        )
        balance_before = nimiq.balance(operator.nimiq_address)

        refused = operator.expect_failure("init")

        assert (
            f"before the EVM oracle's anchor election block {anchor}" in refused.stderr
        ), refused.stderr
        assert nimiq.balance(operator.nimiq_address) == balance_before
