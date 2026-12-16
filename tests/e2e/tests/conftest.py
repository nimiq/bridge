"""Fixture scopes: session = chain nodes, module = bridge instance, function = user.

The Y-12 invariant sweep runs as an autouse teardown after every test; a
violation there surfaces as a pytest error on the test that just ran — that is
intended (the scenario corrupted an invariant even if its own asserts passed).
"""

import re
import uuid

import pytest

from harness import actors, configgen, deploy, invariants, stack, waits
from harness.probes import EvmProbe, NimiqProbe, RelayerProbe

USER_FUNDING_LUNA = 100_000_00000  # 100,000 NIM per test user


def pytest_addoption(parser):
    parser.addoption(
        "--keep-stack",
        action="store_true",
        default=False,
        help="leave the docker compose stack running after the session (debugging)",
    )


def pytest_collection_modifyitems(items):
    """Run the scenarios marked `evm_clock_jump` last. They mine EVM blocks faster
    than real time, which leaves anvil's clock ahead of the Nimiq chain's for the
    rest of the session, and the oracle-verifier refuses to read the EVM side past
    a Nimiq node whose head looks older."""
    items.sort(key=lambda item: item.get_closest_marker("evm_clock_jump") is not None)


def pytest_itemcollected(item):
    """Tag a scenario with its test-plan id, so that `-k Y-03` selects test_y03_*."""
    match = re.match(r"test_y(\d+)_", item.name)
    if match:
        item.extra_keyword_matches.add(f"Y-{match.group(1)}")


@pytest.fixture(scope="session")
def e2e_stack(request):
    stack.up_base()
    nimiq = NimiqProbe()
    evm = EvmProbe()
    try:
        waits.wait_for_evm_chain(evm.w3)
        waits.check_finalized_depth(evm.w3, configgen.FINALIZED_DEPTH)
        waits.wait_for_consensus(nimiq)
    except Exception:
        print(stack.all_logs())
        stack.down()
        raise
    yield {"nimiq": nimiq, "evm": evm}
    if not request.config.getoption("--keep-stack"):
        stack.down()


@pytest.fixture(scope="module")
def bridge_instance(e2e_stack, request):
    instance_dir = stack.RUNTIME_DIR / "instances" / uuid.uuid4().hex[:12]
    instance_dir.mkdir(parents=True)
    # A module may pin the oracle's ring-buffer size (Y-10 forces rotation), and
    # the headers the EVM oracle stores (Y-29 stores only election blocks).
    hash_count = getattr(request.module, "ORACLE_HASH_COUNT", deploy.ORACLE_HASH_COUNT)
    headers = getattr(request.module, "ORACLE_HEADERS", stack.ORACLE_HEADERS)
    try:
        addresses = deploy.deploy_bridge_instance(
            instance_dir,
            oracle_hash_count=hash_count,
            headers=headers,
        )
        stack.start_relayer()
        relayer = RelayerProbe()
        waits.wait_for_relayer_root(relayer)
        root = relayer.root()
        assert root["record_count"] == 0, f"relayer started with stale state: {root}"
        waits.wait_for_oracle_header(e2e_stack["evm"], addresses.evm_oracle)
    except Exception:
        print(stack.all_logs())
        raise
    yield {"addresses": addresses, "instance_dir": instance_dir, "relayer": relayer}
    stack.stop_relayer()


@pytest.fixture
def make_user(bridge_instance):
    def _make():
        return actors.create_user(
            bridge_instance["instance_dir"],
            bridge_instance["addresses"],
            index=uuid.uuid4().int % 10**6,
            nimiq_luna=USER_FUNDING_LUNA,
        )

    return _make


@pytest.fixture
def user(make_user):
    return make_user()


@pytest.fixture
def start_rival(bridge_instance):
    """Starts the duplicate relayer when the test says: same keys and contracts, its
    own database. It backfills from block 0 (Y-13, Y-27)."""
    started = []

    def _start() -> RelayerProbe:
        configgen.render_relayer_config(
            bridge_instance["instance_dir"], bridge_instance["addresses"], suffix="2"
        )
        stack.start_relayer2()
        started.append(RelayerProbe(stack.RELAYER2_URL))
        waits.wait_for_relayer_root(started[0])
        return started[0]

    yield _start
    if started:
        print(stack.logs("relayer2", tail=400))  # shown only if the test failed
        stack.stop_relayer2()


@pytest.fixture(autouse=True)
def invariant_sweep(request):
    """Y-12: recompute I1-I4 from chain state after every scenario.

    Violations are absolute — they must never hold, in flight or not. Quiescence
    is judged per transfer instead: a test may not leave in flight a transfer that
    was not in flight before it, but it is not blamed for what an earlier failure
    stranded, which would otherwise re-fail every test after it and point at
    healthy code. Comparing transfers rather than total value keeps a new strand
    from hiding behind an old one that lands. Tests that deliberately end
    mid-flight carry `@pytest.mark.leaves_pending`. A transfer that can never
    redeem, as one whose nonce went to another, is lost, not in flight: an
    honest user's funds, so a test may not lose one either, unless it carries
    `@pytest.mark.loses_transfers`.

    Resolving the stack lazily keeps pure-logic tests in this directory from
    booting docker at all.
    """
    if "bridge_instance" not in request.fixturenames:
        yield
        return

    e2e_stack = request.getfixturevalue("e2e_stack")
    addresses = request.getfixturevalue("bridge_instance")["addresses"]

    def run():
        return invariants.sweep(e2e_stack["nimiq"], e2e_stack["evm"], addresses)

    before = run()
    yield
    result = run()

    # The oracle-compromise scenarios deliberately break an invariant: on Nimiq
    # a root no record prefix produces (Y-14, R-04) and a release with no burn
    # behind it (Y-14), both I2; on the EVM side (Y-26) a mint with no lock
    # behind it (I1). The marker names the invariants, I2 if none. The sweep is
    # the supply monitor C-06 pairs with the oracle verifier, so here its
    # catching the compromise *is* the pass condition: assert each expected
    # invariant fired and that nothing else broke.
    marker = request.node.get_closest_marker("oracle_compromise")
    if marker:
        expected = set(marker.args) or {"I2"}
        missed = expected - {v.invariant for v in result.violations}
        assert not missed, (
            f"the invariant sweep did not detect the deliberate oracle "
            f"compromise: no {sorted(missed)} violation"
        )
        unexpected = [v for v in result.violations if v.invariant not in expected]
        assert not unexpected, (
            f"unexpected invariant violations beyond the oracle compromise: "
            f"{[str(v) for v in unexpected]}"
        )
        problems = []
    else:
        problems = [str(v) for v in result.violations]

    if not request.node.get_closest_marker("leaves_pending"):
        added = result.pending - before.pending
        if added:
            problems.append(
                f"left in flight: {added} "
                "(mark the test @pytest.mark.leaves_pending if that is intended)"
            )
    if not request.node.get_closest_marker("loses_transfers"):
        lost = result.lost - before.lost
        if lost:
            problems.append(
                f"lost for good: {lost} "
                "(mark the test @pytest.mark.loses_transfers if that is intended)"
            )

    if problems:
        print(stack.all_logs())
        raise AssertionError("invariant sweep failed:\n" + "\n".join(problems))


@pytest.fixture(autouse=True)
def dump_logs_on_failure(request):
    yield
    report = getattr(request.node, "rep_call", None)
    if report is not None and report.failed:
        print(stack.all_logs())


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_makereport(item, call):
    outcome = yield
    setattr(item, f"rep_{call.when}", outcome.get_result())
