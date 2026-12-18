"""Tests for step metadata and the log/stdout bridges."""

import io
import logging

from bridge_tool import BURN_STEPS, LOCK_STEPS, MINT_STEPS, RELEASE_STEPS

from bridge_web.events import EventBus
from bridge_web.progress import (
    BRIDGE_TOOL_LOGGER,
    MINT_PLAN,
    PLANS,
    StdoutTee,
    StepTracker,
    capture_bridge_tool_output,
    job_plan,
)


def test_plans_match_what_the_flows_emit():
    # The import-time assertion covers this too; stated here so the intent is
    # visible when either side is edited.
    emitted = {"lock": LOCK_STEPS, "mint": MINT_STEPS, "burn": BURN_STEPS, "release": RELEASE_STEPS}
    assert {kind: tuple(s.key for s in plan) for kind, plan in PLANS.items()} == emitted


def test_a_transfer_that_redeems_shows_both_halves():
    assert job_plan("lock", {"redeem": True}) == PLANS["lock"] + PLANS["mint"]
    assert job_plan("lock", {"redeem": False}) == PLANS["lock"]
    assert job_plan("burn", {"redeem": True}) == PLANS["burn"] + PLANS["release"]
    assert job_plan("release", {"tx_hash": "ab"}) == PLANS["release"]


def test_labels_name_the_evm_chain():
    assert MINT_PLAN[-1].to_json("Ethereum Sepolia")["label"] == "Mint wNIM on Ethereum Sepolia"


def test_every_step_is_labelled_and_attributed_to_a_chain():
    for plan in PLANS.values():
        for spec in plan:
            assert spec.label
            assert spec.chain in {"local", "nimiq", "evm", "relay"}


def test_the_long_waits_declare_a_budget():
    budgets = {s.key: s.budget_seconds for plan in PLANS.values() for s in plan}
    assert budgets["lock_final"] == 600
    assert budgets["release_proof"] == 1500
    assert budgets["lock_check"] is None


def test_step_tracker_follows_the_open_step():
    tracker = StepTracker()
    assert tracker.current is None

    tracker.record("lock_final", "start")
    assert tracker.current == "lock_final"

    tracker.record("lock_final", "done")
    assert tracker.current is None


def test_step_tracker_ignores_a_done_for_a_different_step():
    tracker = StepTracker()
    tracker.record("lock_final", "start")

    tracker.record("lock_check", "done")

    assert tracker.current == "lock_final"


def test_stdout_tee_publishes_whole_lines_only():
    bus = EventBus()
    tee = StdoutTee(bus, StepTracker(), echo=None)

    tee.write("partial")
    assert len(bus.snapshot()) == 0

    tee.write(" line\n")
    assert [e.data["message"] for e in bus.snapshot()] == ["partial line"]


def test_stdout_tee_flushes_a_trailing_partial_line_on_close():
    bus = EventBus()
    tee = StdoutTee(bus, StepTracker(), echo=None)
    tee.write("no newline")

    tee.close()

    assert [e.data["message"] for e in bus.snapshot()] == ["no newline"]


def test_stdout_tee_skips_blank_lines():
    bus = EventBus()
    tee = StdoutTee(bus, StepTracker(), echo=None)

    tee.write("\n   \n\n")

    assert bus.snapshot() == []


def test_stdout_tee_still_echoes_to_the_console():
    console = io.StringIO()
    tee = StdoutTee(EventBus(), StepTracker(), echo=console)

    tee.write("visible\n")

    assert console.getvalue() == "visible\n"


def test_capture_restores_logging_state():
    tool_logger = logging.getLogger(BRIDGE_TOOL_LOGGER)
    before_level = tool_logger.level
    before_handlers = list(tool_logger.handlers)

    with capture_bridge_tool_output(EventBus(), StepTracker(), echo=io.StringIO()):
        assert len(tool_logger.handlers) == len(before_handlers) + 1

    assert tool_logger.level == before_level
    assert tool_logger.handlers == before_handlers


def test_capture_forwards_info_even_when_the_root_is_quiet():
    # Heartbeats are the only signal during a 25-minute wait, so they must reach
    # the browser regardless of the server's --log-level.
    root = logging.getLogger()
    previous = root.level
    root.setLevel(logging.WARNING)
    bus = EventBus()

    try:
        with capture_bridge_tool_output(bus, StepTracker(), echo=io.StringIO()):
            logging.getLogger(f"{BRIDGE_TOOL_LOGGER}.evm_client").info("attempt 3/30")
    finally:
        root.setLevel(previous)

    assert any("attempt 3/30" in e.data["message"] for e in bus.snapshot())


def test_capture_does_not_forward_unrelated_loggers():
    bus = EventBus()

    with capture_bridge_tool_output(bus, StepTracker(), echo=io.StringIO()):
        logging.getLogger("aiohttp.access").info("GET / 200")

    assert bus.snapshot() == []
